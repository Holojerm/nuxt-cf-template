// The social outbox: the app enqueues, the `social:post` task drains.
//
// The one promise this file keeps is "never post twice". Enqueueing is
// idempotent on (service, kind, ref), and a row is marked `sending` BEFORE the
// request, so a send whose outcome is unknown can never be retried into a
// duplicate — it waits for a human instead. A missed post costs little; a
// doubled one is public.
//
// Media is uploaded while the row is still `queued`: an unattached asset posts
// nothing, so that half can fail and repeat freely. Its id is kept in the row's
// body, so a later drain attaches the same upload instead of making another.
//
// Every function takes the Drizzle client explicitly so the workerd suite can
// drive it against a real D1 binding.

import { and, asc, eq, lte } from 'drizzle-orm'
import type { drizzle } from 'drizzle-orm/d1'

import * as tables from '../db/schema'
import {
  mediaFilename,
  type SocialMedia,
  type SocialPublisher,
  type SocialSend,
  type SocialUploader,
} from './buffer'
import { fitsSocial, SOCIAL_SERVICES, type SocialService } from './social-text'

/** The Drizzle client shape — matches the `db` NuxtHub auto-imports. */
export type SocialDb = ReturnType<typeof drizzle<typeof tables>>

export const SOCIAL_STATUSES = [
  'queued',
  'sending',
  'sent',
  'dry-run',
  'suppressed',
  'failed',
  'unknown',
] as const
export type SocialStatus = (typeof SOCIAL_STATUSES)[number]

/** Sends attempted per row before it is marked `failed`. */
export const SOCIAL_MAX_ATTEMPTS = 3

/** Rows one drain sends. A backlog drains over several ticks, not in a burst. */
export const SOCIAL_DRAIN_LIMIT = 3

export interface SocialBody {
  /** One entry is a single post; more is a thread, in order. */
  posts: string[]
  /** On the first post when it is a thread. */
  media?: SocialMedia
}

/** What the row's `body` holds: the app's body, plus the upload the drain made for it. */
interface StoredBody extends SocialBody {
  asset?: { id: string; uploadedAt: number }
}

/** How long Buffer may take to fetch a file before the row is handed to a person. */
export const SOCIAL_ASSET_WAIT_MS = 60 * 60 * 1000

/** Buffer deletes an unattached asset after 7 days; a day early leaves room to attach it. */
export const SOCIAL_ASSET_TTL_MS = 6 * 24 * 60 * 60 * 1000

/** The formats Buffer takes, by file extension: https://developers.buffer.com/guides/hosting-media.html */
const MEDIA_EXTENSIONS: Record<SocialMedia['type'], RegExp> = {
  image: /\.(jpe?g|jfif|png|webp|hei[cf]|hif|avif|gif)$/i,
  video: /\.(mp4|mov|m4v|avi|webm)$/i,
}

/**
 * Why `media` cannot be uploaded, or null. The origin rule is what keeps a
 * composed or edited row from making the app publish someone else's file.
 */
export function socialMediaProblem(media: SocialMedia, siteOrigin?: string): string | null {
  if (!MEDIA_EXTENSIONS[media.type]) return `unknown media type ${String(media.type)}`
  const site = siteOrigin ? URL.parse(siteOrigin) : null
  if (!site) return 'media needs the site origin, and none is configured'
  const url = URL.parse(media.url)
  if (url?.protocol !== 'https:' || url.origin !== site.origin || url.username || url.password) {
    return `media url is not https on ${site.origin}`
  }
  if (!MEDIA_EXTENSIONS[media.type].test(mediaFilename(media.url))) {
    return `media url does not end in a supported ${media.type} extension`
  }
  if (media.type === 'image' && !media.alt?.trim()) return 'image has no alt text'
  return null
}

/** The Buffer channel per service; a service with no channel is skipped. */
export type SocialChannels = Partial<Record<SocialService, string>>

export interface SocialConfig {
  apiKey: string
  channels: SocialChannels
  /** The app's own origin, the only place media may come from. Unset refuses media. */
  siteOrigin?: string
}

/**
 * From `runtimeConfig.social` (layers/social/nuxt.config.ts); null when no key
 * is set. `siteOrigin` is `runtimeConfig.public.appUrl`.
 */
export function readSocialConfig(
  config: { bufferApiKey?: string; channelX?: string; channelBluesky?: string },
  siteOrigin?: string,
): SocialConfig | null {
  if (!config.bufferApiKey) return null
  const channels: SocialChannels = {}
  if (config.channelX) channels.x = config.channelX
  if (config.channelBluesky) channels.bluesky = config.channelBluesky
  return { apiKey: config.bufferApiKey, channels, ...(siteOrigin && { siteOrigin }) }
}

export interface SocialEnqueue {
  kind: string
  ref: string
  /** Earliest send time; defaults to now. */
  notBefore?: Date
  /** The body for one service — composed per service because the limits differ. */
  compose: (service: SocialService) => SocialBody
}

/**
 * Queue one post on every service that has a channel. Re-enqueueing the same
 * (kind, ref) is a no-op, so a caller can offer everything on every tick.
 * Returns how many rows were new.
 */
export async function enqueueSocialPost(
  db: SocialDb,
  channels: SocialChannels,
  post: SocialEnqueue,
): Promise<number> {
  const services = SOCIAL_SERVICES.filter((s) => channels[s])
  if (!services.length) return 0
  const rows = services.map((service) => ({
    service,
    kind: post.kind,
    ref: post.ref,
    body: JSON.stringify(post.compose(service)),
    notBefore: post.notBefore ?? new Date(),
  }))
  const inserted = await db
    .insert(tables.socialPosts)
    .values(rows)
    .onConflictDoNothing()
    .returning({ id: tables.socialPosts.id })
  return inserted.length
}

export interface SocialDrainProblem {
  id: string
  service: string
  kind: string
  ref: string
  status: 'failed' | 'unknown'
  error: string
}

export interface SocialDrainResult {
  sent: number
  retried: number
  /** Rows that need a human: give up after retries, or might have posted. */
  problems: SocialDrainProblem[]
}

export interface SocialDrainOptions {
  config: SocialConfig
  publisher: SocialPublisher
  /** Only needed for posts with media; without one those rows fail. */
  uploader?: SocialUploader
  now?: Date
  limit?: number
}

/** Send what is due, oldest first. */
export async function drainSocialPosts(
  db: SocialDb,
  { config, publisher, uploader, now = new Date(), limit = SOCIAL_DRAIN_LIMIT }: SocialDrainOptions,
): Promise<SocialDrainResult> {
  const result: SocialDrainResult = { sent: 0, retried: 0, problems: [] }

  const due = await db
    .select()
    .from(tables.socialPosts)
    .where(and(eq(tables.socialPosts.status, 'queued'), lte(tables.socialPosts.notBefore, now)))
    .orderBy(asc(tables.socialPosts.notBefore))
    .limit(limit)

  for (const row of due) {
    const service = row.service as SocialService
    // Until this drain claims the row, an overlapping one may claim and send it
    // (an upload can take half a minute). Every write before the claim is
    // guarded, or it could put a sent row back in the queue.
    const stillQueued = and(
      eq(tables.socialPosts.id, row.id),
      eq(tables.socialPosts.status, 'queued'),
    )
    const updateQueued = async (values: Partial<tables.NewSocialPost>) => {
      const updated = await db
        .update(tables.socialPosts)
        .set(values)
        .where(stillQueued)
        .returning({ id: tables.socialPosts.id })
      return updated.length > 0
    }
    const report = (status: 'failed' | 'unknown', error: string) => {
      result.problems.push({
        id: row.id,
        service: row.service,
        kind: row.kind,
        ref: row.ref,
        status,
        error,
      })
    }
    /** Give up before the claim. */
    const refuse = async (error: string, values: Partial<tables.NewSocialPost> = {}) => {
      if (await updateQueued({ ...values, status: 'failed', error })) report('failed', error)
    }
    /** Give up on a row this drain has claimed. */
    const fail = async (status: 'failed' | 'unknown', error: string) => {
      await db
        .update(tables.socialPosts)
        .set({ status, error })
        .where(eq(tables.socialPosts.id, row.id))
      report(status, error)
    }

    const channelId = config.channels[service]
    const body = JSON.parse(row.body) as StoredBody
    if (!channelId) {
      await refuse(`no channel configured for ${row.service}`)
      continue
    }
    const tooLong = body.posts.find((text) => !fitsSocial(service, text))
    if (!body.posts.length || tooLong !== undefined) {
      await refuse(body.posts.length ? `over the ${row.service} length limit` : 'empty body')
      continue
    }

    const send: SocialSend = { service, channelId, posts: body.posts }
    if (body.media) {
      if (!uploader) {
        await refuse('the drain was given no uploader for media')
        continue
      }
      const problem = socialMediaProblem(body.media, config.siteOrigin)
      if (problem) {
        await refuse(problem)
        continue
      }

      const { asset: stored, ...bare } = body
      const current =
        stored && now.getTime() - stored.uploadedAt < SOCIAL_ASSET_TTL_MS ? stored : undefined
      const state = current
        ? await uploader.check(current.id, channelId)
        : await uploader.upload(body.media, channelId)

      if (state.status === 'lost' || state.status === 'error') {
        const attempts = row.attempts + 1
        const values = {
          attempts,
          ...(state.status === 'lost' && { body: JSON.stringify(bare) }),
        }
        const permanent = state.status === 'error' && state.permanent
        if (permanent || attempts >= SOCIAL_MAX_ATTEMPTS) {
          await refuse(state.error, values)
        } else if (await updateQueued({ ...values, error: state.error })) {
          result.retried++
        }
        if (state.status === 'error' && state.rateLimited) break
        continue
      }

      const asset = current ?? { id: state.assetId, uploadedAt: now.getTime() }
      if (
        state.status === 'processing' &&
        now.getTime() - asset.uploadedAt >= SOCIAL_ASSET_WAIT_MS
      ) {
        const minutes = SOCIAL_ASSET_WAIT_MS / 60_000
        await refuse(`buffer: asset ${asset.id} still processing after ${minutes} minutes`)
        continue
      }
      if (!current && !(await updateQueued({ body: JSON.stringify({ ...bare, asset }) }))) continue
      // Not an attempt: nothing was sent, and the wait above is the bound.
      if (state.status === 'processing') continue
      send.media = { ...body.media, assetId: asset.id }
    }

    // Claim the row. The status guard makes an overlapping drain skip it.
    const claimed = await db
      .update(tables.socialPosts)
      .set({ status: 'sending', attempts: row.attempts + 1 })
      .where(stillQueued)
      .returning({ id: tables.socialPosts.id })
    if (!claimed.length) continue

    const outcome = await publisher(send)
    if (outcome.status === 'sent') {
      await db
        .update(tables.socialPosts)
        .set({ status: 'sent', remoteId: outcome.remoteId, sentAt: now, error: null })
        .where(eq(tables.socialPosts.id, row.id))
      result.sent++
    } else if (outcome.status === 'unknown') {
      await fail('unknown', outcome.error)
    } else if (row.attempts + 1 >= SOCIAL_MAX_ATTEMPTS) {
      await fail('failed', outcome.error)
    } else {
      await db
        .update(tables.socialPosts)
        .set({ status: 'queued', error: outcome.error })
        .where(eq(tables.socialPosts.id, row.id))
      result.retried++
      // The quota is account-wide; pressing on would only spend more of it.
      if (outcome.rateLimited) break
    }
  }
  return result
}
