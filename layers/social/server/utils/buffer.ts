// Buffer's GraphQL API, one mutation: createPost with mode shareNow. Buffer
// holds the connection to each network, so the app needs one Bearer key and
// no per-network OAuth. The outbox owns timing, so Buffer's queue is never
// used — the free plan caps it at 10 posts a channel.
//
// Media goes up first, through Buffer's separate upload service, and is
// attached by asset id (https://developers.buffer.com/guides/hosting-media.html;
// attaching by URL ends 2027-04-14). An asset attached to nothing posts
// nothing, so everything in createBufferUploader() is safe to repeat.

import type { SocialService } from './social-text'

export const BUFFER_API_URL = 'https://api.buffer.com'
export const BUFFER_UPLOAD_URL = 'https://uploads.buffer.com/uploads/url'

/** Seconds Buffer may hold an upload open; a slower file is polled for on a later drain. */
const UPLOAD_WAIT_SECONDS = 30

/** The `metadata` key Buffer files each service's thread under. */
const BUFFER_METADATA_KEY: Record<SocialService, string> = {
  x: 'twitter',
  bluesky: 'bluesky',
}

const CREATE_POST = `mutation CreatePost($input: CreatePostInput!) {
  createPost(input: $input) {
    __typename
    ... on PostActionSuccess { post { id } }
    ... on MutationError { message }
  }
}`

const GET_CHANNEL_ORGANIZATION = `query GetChannelOrganization($input: ChannelInput!) {
  channel(input: $input) { organizationId }
}`

const GET_ASSETS = `query GetAssets($input: AssetsInput!) {
  assets(input: $input) { edges { node { id status } } }
}`

/** One image or video for a post. */
export interface SocialMedia {
  type: 'image' | 'video'
  /** An https file on the app's own origin, its path ending in a file extension. */
  url: string
  /** Required for an image. Buffer has no alt text field for video, so there it is not sent. */
  alt?: string
  /** Sets X's AI-generated label. Buffer has no such field for Bluesky: say it in the text. */
  aiGenerated?: boolean
}

export interface SocialSend {
  service: SocialService
  channelId: string
  /** One entry is a single post; more is a thread, in order. */
  posts: string[]
  /** Uploaded and ready; goes on the first post of a thread. */
  media?: SocialMedia & { assetId: string }
}

/**
 * What a send means for the outbox:
 *   sent    — Buffer created the post.
 *   retry   — Buffer definitely created nothing (an answered error), so
 *             sending again cannot double-post.
 *   unknown — the request may or may not have landed (network error, 5xx,
 *             unreadable body). Never retried automatically.
 */
export type PublishResult =
  | { status: 'sent'; remoteId: string }
  | { status: 'retry'; error: string; rateLimited: boolean }
  | { status: 'unknown'; error: string }

export type SocialPublisher = (send: SocialSend) => Promise<PublishResult>

interface CreatePostResponse {
  data?: {
    createPost?: { __typename?: string; post?: { id?: string }; message?: string } | null
  } | null
  errors?: { message?: string; extensions?: { code?: string } }[]
}

export function createBufferPublisher(
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): SocialPublisher {
  return async ({ service, channelId, posts, media }) => {
    const [text = '', ...rest] = posts
    const input: Record<string, unknown> = {
      channelId,
      text,
      schedulingType: 'automatic',
      mode: 'shareNow',
    }
    const assets = media ? [assetInput(media)] : undefined
    const metadata: Record<string, unknown> = {}
    // Buffer publishes a thread from this array alone, so the media goes on
    // its first item rather than on the top-level input.
    if (rest.length) {
      metadata.thread = posts.map((t, i) => (assets && i === 0 ? { text: t, assets } : { text: t }))
    } else if (assets) {
      input.assets = assets
    }
    if (service === 'x' && media?.aiGenerated) metadata.isAiGenerated = true
    if (Object.keys(metadata).length) {
      input.metadata = { [BUFFER_METADATA_KEY[service]]: metadata }
    }

    let response: Response
    try {
      response = await fetchImpl(BUFFER_API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ query: CREATE_POST, variables: { input } }),
      })
    } catch (err) {
      return { status: 'unknown', error: `network: ${String(err)}` }
    }

    if (response.status === 429) {
      return { status: 'retry', error: 'buffer: rate limited (429)', rateLimited: true }
    }
    // A 5xx may have been raised after the post was created.
    if (response.status >= 500)
      return { status: 'unknown', error: `buffer: HTTP ${response.status}` }

    let json: CreatePostResponse
    try {
      json = (await response.json()) as CreatePostResponse
    } catch {
      return response.ok
        ? { status: 'unknown', error: `buffer: unreadable body (HTTP ${response.status})` }
        : { status: 'retry', error: `buffer: HTTP ${response.status}`, rateLimited: false }
    }

    const result = json.data?.createPost
    if (result?.post?.id) return { status: 'sent', remoteId: result.post.id }
    if (result?.message)
      return { status: 'retry', error: `buffer: ${result.message}`, rateLimited: false }

    const error = json.errors?.[0]
    if (error) {
      const rateLimited = error.extensions?.code === 'RATE_LIMIT_EXCEEDED'
      return { status: 'retry', error: `buffer: ${error.message ?? 'GraphQL error'}`, rateLimited }
    }
    // A 4xx with no GraphQL error is a request Buffer refused outright.
    if (!response.ok)
      return { status: 'retry', error: `buffer: HTTP ${response.status}`, rateLimited: false }
    return { status: 'unknown', error: 'buffer: response carried neither a post nor an error' }
  }
}

function assetInput({ type, assetId, alt = '' }: SocialMedia & { assetId: string }) {
  return type === 'image'
    ? { image: { id: assetId, metadata: { altText: alt } } }
    : { video: { id: assetId } }
}

/**
 * Where an upload stands:
 *   ready      — can be attached.
 *   processing — Buffer is still fetching the file; check again later.
 *   lost       — failed or deleted at Buffer; the id is dead, upload again.
 *   error      — the request failed. `permanent` means a repeat cannot help.
 */
export type AssetState =
  | { status: 'ready' | 'processing'; assetId: string }
  | { status: 'lost'; error: string }
  | { status: 'error'; error: string; rateLimited: boolean; permanent: boolean }

type AssetError = Extract<AssetState, { status: 'error' }>

export interface SocialUploader {
  upload: (media: SocialMedia, channelId: string) => Promise<AssetState>
  check: (assetId: string, channelId: string) => Promise<AssetState>
}

const NEW_KEY_HINT =
  'media needs assets:write and assets:read; create a key with both in Buffer → Settings → API'

function assetError(
  error: string,
  { rateLimited = false, permanent = false }: { rateLimited?: boolean; permanent?: boolean } = {},
): AssetError {
  return { status: 'error', error: `buffer: ${error}`, rateLimited, permanent }
}

/** Statuses about the file or the key, which a repeat of the same request cannot change. */
const PERMANENT_UPLOAD_STATUSES = new Set([400, 403, 413, 415])

async function uploadError(response: Response): Promise<AssetError> {
  // Some bodies are JSON and some plain text; only the 403 fields are contract.
  const text = await response.text().catch(() => '')
  let body: { error?: string; requiredScopes?: string[] } | null = null
  try {
    body = JSON.parse(text)
  } catch {
    // Plain text, used as it is below.
  }
  if (response.status === 403 && body?.error === 'insufficient_scope') {
    const missing = body.requiredScopes?.join(', ') || 'assets:write'
    return assetError(`the API key lacks the ${missing} scope (${NEW_KEY_HINT})`, {
      permanent: true,
    })
  }
  const detail = (body?.error ?? text).slice(0, 200)
  return assetError(`upload HTTP ${response.status}${detail ? `: ${detail}` : ''}`, {
    rateLimited: response.status === 429,
    permanent: PERMANENT_UPLOAD_STATUSES.has(response.status),
  })
}

/**
 * Buffer's upload service. `organizationId` is looked up from the channel when
 * not given: an asset only attaches to a post in its own organization, and an
 * account can have several.
 */
export function createBufferUploader(
  apiKey: string,
  organizationId = '',
  fetchImpl: typeof fetch = fetch,
): SocialUploader {
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` }

  async function query<T>(
    text: string,
    input: Record<string, unknown>,
    scopeHint: string,
  ): Promise<{ data: T } | AssetError> {
    let response: Response
    try {
      response = await fetchImpl(BUFFER_API_URL, {
        method: 'POST',
        headers,
        body: JSON.stringify({ query: text, variables: { input } }),
      })
    } catch (err) {
      return assetError(`network: ${String(err)}`)
    }
    const json = (await response.json().catch(() => null)) as {
      data?: T | null
      errors?: { message?: string; extensions?: { code?: string } }[]
    } | null
    const error = json?.errors?.[0]
    const code = error?.extensions?.code
    if (response.status === 429 || code === 'RATE_LIMIT_EXCEEDED') {
      return assetError('rate limited', { rateLimited: true })
    }
    // Buffer does not document what a query answers when a scope is missing, so
    // any refusal names the scope the query needs next to Buffer's own words.
    if ([401, 403].includes(response.status) || code === 'FORBIDDEN' || code === 'UNAUTHORIZED') {
      const said = error?.message ?? `HTTP ${response.status}`
      return assetError(`${said} — ${scopeHint}`, { permanent: true })
    }
    if (error) return assetError(error.message ?? 'GraphQL error')
    if (!response.ok || !json?.data) return assetError(`HTTP ${response.status}, no data`)
    return { data: json.data }
  }

  const organizations = new Map<string, string>()
  async function organizationFor(channelId: string): Promise<string | AssetError> {
    const known = organizationId || organizations.get(channelId)
    if (known) return known
    const answer = await query<{ channel?: { organizationId?: string } | null }>(
      GET_CHANNEL_ORGANIZATION,
      { id: channelId },
      'the API key cannot read the channel; set NUXT_SOCIAL_ORGANIZATION_ID or use a key that can',
    )
    if (!('data' in answer)) return answer
    const found = answer.data.channel?.organizationId
    if (!found) return assetError('the channel has no organization id')
    organizations.set(channelId, found)
    return found
  }

  return {
    async upload(media, channelId) {
      const organization = await organizationFor(channelId)
      if (typeof organization !== 'string') return organization

      let response: Response
      try {
        response = await fetchImpl(BUFFER_UPLOAD_URL, {
          method: 'POST',
          headers: { ...headers, Prefer: `wait=${UPLOAD_WAIT_SECONDS}` },
          body: JSON.stringify({
            url: media.url,
            // Buffer reads the format from the extension of this name.
            metadata: { filename: mediaFilename(media.url), organizationId: organization },
          }),
        })
      } catch (err) {
        return assetError(`network: ${String(err)}`)
      }
      if (!response.ok) return uploadError(response)

      const asset = (await response.json().catch(() => null)) as {
        id?: string
        status?: string
      } | null
      if (asset?.id && (asset.status === 'ready' || asset.status === 'processing')) {
        return { status: asset.status, assetId: asset.id }
      }
      return assetError(`upload HTTP ${response.status} carried no usable asset`)
    },

    async check(assetId, channelId) {
      const organization = await organizationFor(channelId)
      if (typeof organization !== 'string') return organization

      const answer = await query<{
        assets?: { edges?: { node?: { id?: string; status?: string } }[] } | null
      }>(
        GET_ASSETS,
        { organizationId: organization, ids: [assetId] },
        `the API key may lack the assets:read scope (${NEW_KEY_HINT})`,
      )
      if (!('data' in answer)) return answer
      const edges = answer.data.assets?.edges
      if (!edges) return assetError('assets query carried no assets')
      const status = edges.find((edge) => edge.node?.id === assetId)?.node?.status
      if (status === 'ready' || status === 'processing') return { status, assetId }
      return { status: 'lost', error: `buffer: asset ${assetId} ${status ?? 'not found'}` }
    },
  }
}

/** The last path segment of a media URL. */
export function mediaFilename(url: string): string {
  return new URL(url).pathname.split('/').pop() ?? ''
}
