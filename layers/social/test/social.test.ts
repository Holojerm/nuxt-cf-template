// The social outbox, run against a real D1 inside workerd.
//
// The guarantee worth pinning down is "never post twice": enqueueing is
// idempotent, and a send whose outcome is unknown is never retried.

import { env } from 'cloudflare:test'
import { drizzle } from 'drizzle-orm/d1'
import { beforeEach, describe, expect, it } from 'vitest'

import * as schema from '~~/server/db/schema'
import {
  type AssetState,
  BUFFER_UPLOAD_URL,
  createBufferPublisher,
  createBufferUploader,
  type PublishResult,
  type SocialMedia,
  type SocialSend,
} from '../server/utils/buffer'
import {
  drainSocialPosts,
  enqueueSocialPost,
  readSocialConfig,
  SOCIAL_ASSET_TTL_MS,
  SOCIAL_ASSET_WAIT_MS,
  SOCIAL_MAX_ATTEMPTS,
  type SocialConfig,
  socialMediaProblem,
} from '../server/utils/social'
import { fitSocialText, socialLength } from '../server/utils/social-text'

const db = drizzle(env.DB, { schema })

const NOW = new Date('2026-11-02T12:00:00.000Z')
const CHANNELS = { x: 'chan-x', bluesky: 'chan-bsky' }
const SITE = 'https://app.example.com'
const LIVE: SocialConfig = { apiKey: 'k', channels: CHANNELS, siteOrigin: SITE }
const IMAGE: SocialMedia = { type: 'image', url: `${SITE}/media/shot.png`, alt: 'A chart' }
const VIDEO: SocialMedia = { type: 'video', url: `${SITE}/media/clip.mp4` }

function post(ref: string, notBefore = new Date(NOW.getTime() - 1000)) {
  return { kind: 'alert', ref, notBefore, compose: () => ({ posts: [`post ${ref}`] }) }
}

/** A publisher that answers from a script and records every send. */
function scripted(...answers: PublishResult[]) {
  const sends: SocialSend[] = []
  const publisher = async (send: SocialSend) => {
    sends.push(send)
    return answers.shift() ?? { status: 'sent' as const, remoteId: `r${sends.length}` }
  }
  return { sends, publisher }
}

async function statuses() {
  const rows = await db.select().from(schema.socialPosts)
  return rows.map((r) => `${r.service}:${r.status}`).sort()
}

beforeEach(async () => {
  await db.delete(schema.socialPosts)
})

describe('readSocialConfig', () => {
  it('is null without a key, and a key is enough to send', () => {
    expect(readSocialConfig({ channelX: 'c' })).toBeNull()
    expect(readSocialConfig({ bufferApiKey: 'k', channelX: 'c' })).toEqual({
      apiKey: 'k',
      channels: { x: 'c' },
    })
  })

  it('carries the site origin media must come from', () => {
    expect(readSocialConfig({ bufferApiKey: 'k' }, SITE)).toMatchObject({ siteOrigin: SITE })
  })
})

describe('enqueueSocialPost', () => {
  it('queues one row per configured service, once', async () => {
    expect(await enqueueSocialPost(db, CHANNELS, post('a'))).toBe(2)
    expect(await enqueueSocialPost(db, CHANNELS, post('a'))).toBe(0)
    expect(await enqueueSocialPost(db, { x: 'chan-x' }, post('b'))).toBe(1)
    expect(await statuses()).toEqual(['bluesky:queued', 'x:queued', 'x:queued'])
  })

  it('does nothing with no channels', async () => {
    expect(await enqueueSocialPost(db, {}, post('a'))).toBe(0)
  })
})

describe('drainSocialPosts', () => {
  it('sends due rows and records the remote id', async () => {
    await enqueueSocialPost(db, { x: 'chan-x' }, post('a'))
    const { sends, publisher } = scripted({ status: 'sent', remoteId: 'buf-1' })
    const out = await drainSocialPosts(db, { config: LIVE, publisher, now: NOW })
    expect(out).toMatchObject({ sent: 1, problems: [] })
    expect(sends).toEqual([{ service: 'x', channelId: 'chan-x', posts: ['post a'] }])
    const [row] = await db.select().from(schema.socialPosts)
    expect(row).toMatchObject({ status: 'sent', remoteId: 'buf-1', attempts: 1 })
  })

  it('holds rows until not_before', async () => {
    await enqueueSocialPost(db, { x: 'chan-x' }, post('later', new Date(NOW.getTime() + 60_000)))
    const { sends, publisher } = scripted()
    await drainSocialPosts(db, { config: LIVE, publisher, now: NOW })
    expect(sends).toHaveLength(0)
    expect(await statuses()).toEqual(['x:queued'])
  })

  it('never retries an unknown outcome', async () => {
    await enqueueSocialPost(db, { x: 'chan-x' }, post('a'))
    const { sends, publisher } = scripted({ status: 'unknown', error: 'network: reset' })
    const out = await drainSocialPosts(db, { config: LIVE, publisher, now: NOW })
    expect(out.problems).toMatchObject([{ status: 'unknown', ref: 'a' }])
    await drainSocialPosts(db, { config: LIVE, publisher, now: NOW })
    expect(sends).toHaveLength(1)
    expect(await statuses()).toEqual(['x:unknown'])
  })

  it('retries an answered error, then gives up', async () => {
    await enqueueSocialPost(db, { x: 'chan-x' }, post('a'))
    const refused = { status: 'retry' as const, error: 'buffer: nope', rateLimited: false }
    const { sends, publisher } = scripted(refused, refused, refused)
    let out
    for (let i = 0; i < SOCIAL_MAX_ATTEMPTS; i++) {
      out = await drainSocialPosts(db, { config: LIVE, publisher, now: NOW })
    }
    expect(sends).toHaveLength(SOCIAL_MAX_ATTEMPTS)
    expect(out?.problems).toMatchObject([{ status: 'failed', error: 'buffer: nope' }])
    expect(await statuses()).toEqual(['x:failed'])
  })

  it('stops the drain on a rate limit', async () => {
    await enqueueSocialPost(db, { x: 'chan-x' }, post('a', new Date(NOW.getTime() - 2000)))
    await enqueueSocialPost(db, { x: 'chan-x' }, post('b'))
    const { sends, publisher } = scripted({ status: 'retry', error: '429', rateLimited: true })
    const out = await drainSocialPosts(db, { config: LIVE, publisher, now: NOW })
    expect(sends).toHaveLength(1)
    expect(out.retried).toBe(1)
    expect(await statuses()).toEqual(['x:queued', 'x:queued'])
  })

  it('refuses a body over the limit without sending', async () => {
    await enqueueSocialPost(
      db,
      { x: 'chan-x' },
      { ...post('a'), compose: () => ({ posts: ['x'.repeat(281)] }) },
    )
    const { sends, publisher } = scripted()
    const out = await drainSocialPosts(db, { config: LIVE, publisher, now: NOW })
    expect(sends).toHaveLength(0)
    expect(out.problems).toMatchObject([{ status: 'failed' }])
  })

  it('leaves a suppressed row alone', async () => {
    await enqueueSocialPost(db, { x: 'chan-x' }, post('a'))
    await db.update(schema.socialPosts).set({ status: 'suppressed' })
    const { sends, publisher } = scripted()
    await drainSocialPosts(db, { config: LIVE, publisher, now: NOW })
    expect(sends).toHaveLength(0)
  })
})

describe('drainSocialPosts with media', () => {
  const after = (ms: number) => new Date(NOW.getTime() + ms)

  /** An uploader that answers from two scripts and records every call. */
  function assets({ upload = [], check = [] }: { upload?: AssetState[]; check?: AssetState[] }) {
    const calls: string[] = []
    const uploader = {
      upload: async (media: SocialMedia) => {
        calls.push(`upload ${media.url}`)
        return upload.shift() ?? { status: 'ready' as const, assetId: 'a1' }
      },
      check: async (assetId: string) => {
        calls.push(`check ${assetId}`)
        return check.shift() ?? { status: 'ready' as const, assetId }
      },
    }
    return { calls, uploader }
  }

  async function enqueueMedia(media: SocialMedia) {
    await enqueueSocialPost(
      db,
      { x: 'chan-x' },
      { ...post('m'), compose: () => ({ posts: ['look'], media }) },
    )
  }

  const row = async () => (await db.select().from(schema.socialPosts))[0]!
  const assetOf = async () => JSON.parse((await row()).body).asset

  it.each([IMAGE, VIDEO])('uploads a $type, then sends it attached', async (media) => {
    await enqueueMedia(media)
    const { calls, uploader } = assets({})
    const { sends, publisher } = scripted()
    const out = await drainSocialPosts(db, { config: LIVE, publisher, uploader, now: NOW })
    expect(out).toMatchObject({ sent: 1, problems: [] })
    expect(calls).toEqual([`upload ${media.url}`])
    expect(sends[0]!.media).toEqual({ ...media, assetId: 'a1' })
  })

  it('retries a failed upload without sending, then gives up', async () => {
    await enqueueMedia(IMAGE)
    const error = { status: 'error', error: '502', rateLimited: false, permanent: false } as const
    const { calls, uploader } = assets({ upload: [error, error, error] })
    const { sends, publisher } = scripted()
    let out
    for (let i = 0; i < SOCIAL_MAX_ATTEMPTS; i++) {
      out = await drainSocialPosts(db, { config: LIVE, publisher, uploader, now: NOW })
    }
    expect(calls).toHaveLength(SOCIAL_MAX_ATTEMPTS)
    expect(sends).toHaveLength(0)
    expect(out?.problems).toMatchObject([{ status: 'failed', error: '502' }])
  })

  it('fails at once on an error a repeat cannot fix', async () => {
    await enqueueMedia(IMAGE)
    const { uploader } = assets({
      upload: [{ status: 'error', error: 'no scope', rateLimited: false, permanent: true }],
    })
    const { publisher } = scripted()
    const out = await drainSocialPosts(db, { config: LIVE, publisher, uploader, now: NOW })
    expect(out.problems).toMatchObject([{ status: 'failed', error: 'no scope' }])
  })

  it('waits for a processing asset without spending an attempt or uploading again', async () => {
    await enqueueMedia(VIDEO)
    const { calls, uploader } = assets({
      upload: [{ status: 'processing', assetId: 'a1' }],
      check: [{ status: 'processing', assetId: 'a1' }],
    })
    const { sends, publisher } = scripted()
    for (const ms of [0, 60_000]) {
      await drainSocialPosts(db, { config: LIVE, publisher, uploader, now: after(ms) })
      expect(await row()).toMatchObject({ status: 'queued', attempts: 0 })
    }
    await drainSocialPosts(db, { config: LIVE, publisher, uploader, now: after(120_000) })
    expect(calls).toEqual([`upload ${VIDEO.url}`, 'check a1', 'check a1'])
    expect(sends).toHaveLength(1)
    expect(await row()).toMatchObject({ status: 'sent', attempts: 1 })
  })

  it('hands a file that never finishes processing to a person', async () => {
    await enqueueMedia(VIDEO)
    const processing = { status: 'processing', assetId: 'a1' } as const
    const { uploader } = assets({ upload: [processing], check: [processing] })
    const { sends, publisher } = scripted()
    await drainSocialPosts(db, { config: LIVE, publisher, uploader, now: NOW })
    const out = await drainSocialPosts(db, {
      config: LIVE,
      publisher,
      uploader,
      now: after(SOCIAL_ASSET_WAIT_MS),
    })
    expect(sends).toHaveLength(0)
    expect(out.problems).toMatchObject([{ status: 'failed' }])
    expect(out.problems[0]!.error).toContain('still processing')
  })

  it('reuses the asset after a refused send, and uploads again once it has expired', async () => {
    await enqueueMedia(IMAGE)
    const refused = { status: 'retry' as const, error: 'nope', rateLimited: false }
    const { calls, uploader } = assets({ upload: [{ status: 'ready', assetId: 'old' }] })
    const { sends, publisher } = scripted(refused, refused)
    await drainSocialPosts(db, { config: LIVE, publisher, uploader, now: NOW })
    await drainSocialPosts(db, { config: LIVE, publisher, uploader, now: after(60_000) })
    await drainSocialPosts(db, {
      config: LIVE,
      publisher,
      uploader,
      now: after(SOCIAL_ASSET_TTL_MS),
    })
    expect(calls).toEqual([`upload ${IMAGE.url}`, 'check old', `upload ${IMAGE.url}`])
    expect(sends.map((s) => s.media?.assetId)).toEqual(['old', 'old', 'a1'])
    expect(await statuses()).toEqual(['x:sent'])
  })

  it('drops an asset Buffer lost, and uploads again on the next drain', async () => {
    await enqueueMedia(IMAGE)
    const { calls, uploader } = assets({
      upload: [{ status: 'processing', assetId: 'bad' }],
      check: [{ status: 'lost', error: 'failed' }],
    })
    const { sends, publisher } = scripted()
    await drainSocialPosts(db, { config: LIVE, publisher, uploader, now: NOW })
    await drainSocialPosts(db, { config: LIVE, publisher, uploader, now: NOW })
    expect(await assetOf()).toBeUndefined()
    expect(await row()).toMatchObject({ status: 'queued', attempts: 1 })
    await drainSocialPosts(db, { config: LIVE, publisher, uploader, now: NOW })
    expect(calls).toEqual([`upload ${IMAGE.url}`, 'check bad', `upload ${IMAGE.url}`])
    expect(sends).toHaveLength(1)
  })

  it('never resends media after an unknown outcome', async () => {
    await enqueueMedia(IMAGE)
    const { calls, uploader } = assets({})
    const { sends, publisher } = scripted({ status: 'unknown', error: 'network: reset' })
    await drainSocialPosts(db, { config: LIVE, publisher, uploader, now: NOW })
    await drainSocialPosts(db, { config: LIVE, publisher, uploader, now: NOW })
    expect([calls.length, sends.length]).toEqual([1, 1])
    expect(await statuses()).toEqual(['x:unknown'])
  })

  // The upload is slow enough for another drain to send the row meanwhile.
  it.each<AssetState>([
    { status: 'ready', assetId: 'a1' },
    { status: 'processing', assetId: 'a1' },
    { status: 'error', error: 'reset', rateLimited: false, permanent: false },
    { status: 'error', error: 'no scope', rateLimited: false, permanent: true },
  ])('leaves a row sent during its upload alone ($status, $permanent)', async (state) => {
    await enqueueMedia(IMAGE)
    const { sends, publisher } = scripted()
    const uploader = {
      upload: async () => {
        await db.update(schema.socialPosts).set({ status: 'sent' })
        return state
      },
      check: async () => state,
    }
    const out = await drainSocialPosts(db, { config: LIVE, publisher, uploader, now: NOW })
    expect(sends).toHaveLength(0)
    expect(out).toEqual({ sent: 0, retried: 0, problems: [] })
    expect(await statuses()).toEqual(['x:sent'])
  })

  it.each([
    ['a foreign URL', { ...IMAGE, url: 'https://evil.example/shot.png' }, 'not https on'],
    ['a missing alt', { ...IMAGE, alt: ' ' }, 'no alt text'],
  ])('refuses %s without uploading', async (_name, media, error) => {
    await enqueueMedia(media)
    const { calls, uploader } = assets({})
    const { sends, publisher } = scripted()
    const out = await drainSocialPosts(db, { config: LIVE, publisher, uploader, now: NOW })
    expect([calls.length, sends.length]).toEqual([0, 0])
    expect(out.problems).toMatchObject([{ status: 'failed' }])
    expect(out.problems[0]!.error).toContain(error)
  })

  it('accepts only https files on the configured origin', () => {
    expect(socialMediaProblem(IMAGE, `${SITE}/`)).toBeNull()
    expect(socialMediaProblem(VIDEO, SITE)).toBeNull()
    expect(socialMediaProblem(IMAGE, undefined)).toContain('none is configured')
    for (const url of [
      'http://app.example.com/a.png',
      'https://app.example.com.evil.example/a.png',
      'https://app.example.com@evil.example/a.png',
      'https://user:pw@app.example.com/a.png',
      'https://app.example.com:8443/a.png',
      '//app.example.com/a.png',
      '/media/a.png',
      'https://app.example.com/go?to=/a.png',
      'https://app.example.com/a.mp4',
    ]) {
      expect(socialMediaProblem({ ...IMAGE, url }, SITE), url).not.toBeNull()
    }
  })
})

describe('social text', () => {
  it('weighs an X link as 23 and wide characters as 2', () => {
    expect(socialLength('x', 'see https://example.com/a/very/long/path/that/goes/on')).toBe(4 + 23)
    expect(socialLength('x', '漢字')).toBe(4)
    expect(socialLength('bluesky', '👩‍👩‍👧')).toBe(1)
  })

  it('cuts the head at a word and never the tail', () => {
    const url = 'https://example.com/alerts/abc'
    const text = fitSocialText('x', 'word '.repeat(80).trim(), url)
    expect(socialLength('x', text)).toBeLessThanOrEqual(280)
    expect(text.endsWith(`word… ${url}`)).toBe(true)
    expect(fitSocialText('x', 'short', url)).toBe(`short ${url}`)
  })
})

describe('createBufferPublisher', () => {
  const send: SocialSend = { service: 'bluesky', channelId: 'c', posts: ['one', 'two'] }

  function answering(status: number, body: unknown) {
    const requests: { body: string; auth: string | null }[] = []
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      requests.push({
        body: String(init?.body),
        auth: new Headers(init?.headers).get('authorization'),
      })
      return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
    }) as unknown as typeof fetch
    return { requests, publisher: createBufferPublisher('key', fetchImpl) }
  }

  it('sends shareNow with the thread under the service key', async () => {
    const { requests, publisher } = answering(200, { data: { createPost: { post: { id: 'p1' } } } })
    expect(await publisher(send)).toEqual({ status: 'sent', remoteId: 'p1' })
    const { variables } = JSON.parse(requests[0]!.body)
    expect(requests[0]!.auth).toBe('Bearer key')
    expect(variables.input).toEqual({
      channelId: 'c',
      text: 'one',
      schedulingType: 'automatic',
      mode: 'shareNow',
      metadata: { bluesky: { thread: [{ text: 'one' }, { text: 'two' }] } },
    })
  })

  it('sends a text-only post exactly as before media existed', async () => {
    const { requests, publisher } = answering(200, { data: { createPost: { post: { id: 'p1' } } } })
    await publisher({ service: 'x', channelId: 'c', posts: ['one'] })
    expect(JSON.stringify(JSON.parse(requests[0]!.body).variables)).toBe(
      '{"input":{"channelId":"c","text":"one","schedulingType":"automatic","mode":"shareNow"}}',
    )
  })

  it('attaches media by asset id, on the first post of a thread', async () => {
    const ok = { data: { createPost: { post: { id: 'p1' } } } }
    const image = { image: { id: 'a1', metadata: { altText: 'A chart' } } }
    const cases: [SocialSend, Record<string, unknown>][] = [
      [
        { service: 'x', channelId: 'c', posts: ['one'], media: { ...IMAGE, assetId: 'a1' } },
        { assets: [image] },
      ],
      [
        {
          service: 'x',
          channelId: 'c',
          posts: ['one'],
          media: { ...VIDEO, aiGenerated: true, assetId: 'a1' },
        },
        { assets: [{ video: { id: 'a1' } }], metadata: { twitter: { isAiGenerated: true } } },
      ],
      [
        { ...send, media: { ...IMAGE, aiGenerated: true, assetId: 'a1' } },
        { metadata: { bluesky: { thread: [{ text: 'one', assets: [image] }, { text: 'two' }] } } },
      ],
    ]
    for (const [mediaSend, expected] of cases) {
      const { requests, publisher } = answering(200, ok)
      await publisher(mediaSend)
      expect(JSON.parse(requests[0]!.body).variables.input).toEqual({
        channelId: 'c',
        text: 'one',
        schedulingType: 'automatic',
        mode: 'shareNow',
        ...expected,
      })
    }
  })

  it('maps answers to retry and ambiguity to unknown', async () => {
    const cases: [number, unknown, string][] = [
      [200, { data: { createPost: { message: 'Channel not found' } } }, 'retry'],
      [
        200,
        { errors: [{ message: 'slow down', extensions: { code: 'RATE_LIMIT_EXCEEDED' } }] },
        'retry',
      ],
      [429, '', 'retry'],
      [401, { errors: [{ message: 'unauthorized' }] }, 'retry'],
      [502, '', 'unknown'],
      [200, 'not json', 'unknown'],
      [200, { data: { createPost: null } }, 'unknown'],
    ]
    for (const [status, body, expected] of cases) {
      const { publisher } = answering(status, body)
      expect((await publisher(send)).status, `${status} ${JSON.stringify(body)}`).toBe(expected)
    }
  })

  it('treats a thrown fetch as unknown', async () => {
    const publisher = createBufferPublisher('key', (async () => {
      throw new Error('reset')
    }) as unknown as typeof fetch)
    expect(await publisher(send)).toMatchObject({ status: 'unknown' })
  })
})

describe('createBufferUploader', () => {
  const channel = { data: { channel: { organizationId: 'org' } } }

  function answering(...answers: [number, unknown][]) {
    const requests: { url: string; body: Record<string, unknown>; headers: Headers }[] = []
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      requests.push({
        url,
        body: JSON.parse(String(init?.body)),
        headers: new Headers(init?.headers),
      })
      const [status, body] = answers.shift()!
      return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
    }) as unknown as typeof fetch
    return { requests, fetchImpl }
  }

  it('uploads by URL into the channel’s organization, looked up once', async () => {
    const { requests, fetchImpl } = answering(
      [200, channel],
      [202, { id: 'a1', status: 'processing' }],
      [200, { data: { assets: { edges: [{ node: { id: 'a1', status: 'ready' } }] } } }],
    )
    const uploader = createBufferUploader('key', '', fetchImpl)
    expect(await uploader.upload(IMAGE, 'c')).toEqual({ status: 'processing', assetId: 'a1' })
    expect(await uploader.check('a1', 'c')).toEqual({ status: 'ready', assetId: 'a1' })
    expect(requests).toHaveLength(3)
    expect(requests[1]!.url).toBe(BUFFER_UPLOAD_URL)
    expect(requests[1]!.headers.get('authorization')).toBe('Bearer key')
    expect(requests[1]!.body).toEqual({
      url: IMAGE.url,
      metadata: { filename: 'shot.png', organizationId: 'org' },
    })
    expect(requests[2]!.body.variables).toEqual({ input: { organizationId: 'org', ids: ['a1'] } })
  })

  it('names the scopes a key is missing', async () => {
    const denied = answering([
      403,
      { error: 'insufficient_scope', requiredScopes: ['assets:write'], grantedScopes: [] },
    ])
    const upload = await createBufferUploader('key', 'org', denied.fetchImpl).upload(IMAGE, 'c')
    expect(upload).toMatchObject({ status: 'error', permanent: true })
    expect(upload).toHaveProperty('error', expect.stringContaining('lacks the assets:write scope'))

    const unread = answering([
      200,
      { errors: [{ message: 'Forbidden', extensions: { code: 'FORBIDDEN' } }] },
    ])
    const check = await createBufferUploader('key', 'org', unread.fetchImpl).check('a1', 'c')
    expect(check).toMatchObject({ status: 'error', permanent: true })
    expect(check).toHaveProperty('error', expect.stringContaining('assets:read'))
  })

  it('maps upload answers', async () => {
    const cases: [number, unknown, Record<string, unknown>][] = [
      [200, { id: 'a1', status: 'ready' }, { status: 'ready', assetId: 'a1' }],
      [200, 'not json', { status: 'error', permanent: false }],
      [415, 'Unsupported', { status: 'error', permanent: true }],
      [
        422,
        { error: 'This site refused' },
        { error: 'buffer: upload HTTP 422: This site refused' },
      ],
      [429, '', { status: 'error', rateLimited: true, permanent: false }],
      [504, '', { status: 'error', rateLimited: false, permanent: false }],
    ]
    for (const [status, body, expected] of cases) {
      const { fetchImpl } = answering([status, body])
      const state = await createBufferUploader('key', 'org', fetchImpl).upload(IMAGE, 'c')
      expect(state, String(status)).toMatchObject(expected)
    }
  })

  it('calls a failed or missing asset lost, and an unanswered check an error', async () => {
    const cases: [number, unknown, string][] = [
      [200, { data: { assets: { edges: [{ node: { id: 'a1', status: 'failed' } }] } } }, 'lost'],
      [200, { data: { assets: { edges: [] } } }, 'lost'],
      [200, { data: null }, 'error'],
      [502, '', 'error'],
    ]
    for (const [status, body, expected] of cases) {
      const { fetchImpl } = answering([status, body])
      const state = await createBufferUploader('key', 'org', fetchImpl).check('a1', 'c')
      expect(state.status, `${status} ${JSON.stringify(body)}`).toBe(expected)
    }
  })
})
