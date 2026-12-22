// The rules behind `bun run media:generate`: what may be asked for, what it costs, how to read
// the answer, and what media.json records. Pure, so test/media-generate.test.ts covers it with a
// mocked fetch; scripts/media-generate.ts does the disk and ffmpeg. Docs: .claude/docs/media.md.

import {
  generatedUseAllowed,
  type GeneratedPolicy,
  type MediaAsset,
  type MediaManifest,
  MediaManifestSchema,
} from '../../shared/utils/media-manifest'
import { checkMedia } from './media-check'
import { mediaFormat, readMediaFile } from './media-files'

export type GeneratedUse = Exclude<GeneratedPolicy, 'none'>

/** A refusal: nothing was sent and nothing was spent. */
export class Refusal extends Error {}

function refuse(rule: string, detail: string): never {
  throw new Refusal(`refused (${rule}): ${detail}`)
}

// ── Models and prices ───────────────────────────────────────────────────────

/** When the ids, prices and input shapes below were last read off Cloudflare's model pages. */
export const PRICES_CHECKED = '2026-12-21'
const STALE_AFTER_DAYS = 90

interface Request {
  prompt: string
  seconds: number
  ref?: { bytes: Uint8Array; format: string }
}

interface Model {
  id: string
  output: 'image' | 'video'
  price: string
  /** The most one call can cost, which is what `--confirm-usd` is held to. */
  maxUsd: (request: Request) => number
  input: (request: Request) => Record<string, unknown>
}

const base64 = (bytes: Uint8Array) => {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

// Each at https://developers.cloudflare.com/ai/models/<id>/
export const MODELS = {
  vector: {
    id: 'recraft/recraftv4-1-vector',
    output: 'image',
    price: '$0.08 per image',
    maxUsd: () => 0.08,
    input: ({ prompt }) => ({ prompt, size: '1024x1024' }),
  },
  raster: {
    id: 'google/nano-banana-3',
    output: 'image',
    price: '$0.034 per 1K image, plus thinking at $7.50 per million tokens',
    // Thinking has no price cap, so this is the model's whole 65,536-token output limit with a
    // cent for the input. A usual call is nearer 4 cents.
    maxUsd: () => 0.53,
    input: ({ prompt, ref }) => ({
      prompt,
      aspect_ratio: '16:9',
      resolution: '1K',
      output_format: 'jpg',
      ...(ref && {
        image_input: [
          `data:image/${ref.format === 'jpg' ? 'jpeg' : ref.format};base64,${base64(ref.bytes)}`,
        ],
      }),
    }),
  },
  // Not google/gemini-omni-1.2-flash: through Cloudflare it takes no duration and cannot be told
  // to be silent, so neither the price nor the captions could be stated in advance.
  video: {
    id: 'google/veo-3.1-fast',
    output: 'video',
    price: '$0.08 per second at 720p without audio',
    maxUsd: ({ seconds }) => Math.round(seconds * 8) / 100,
    input: ({ prompt, seconds, ref }) => ({
      prompt,
      duration: `${seconds}s`,
      aspect_ratio: '16:9',
      resolution: '720p',
      generate_audio: false,
      ...(ref && { image_input: base64(ref.bytes) }),
    }),
  },
} satisfies Record<string, Model>

const VIDEO_SECONDS = [4, 6, 8]

export function stalePrices(now: Date): string | null {
  const days = Math.floor((now.getTime() - Date.parse(PRICES_CHECKED)) / 86_400_000)
  return days > STALE_AFTER_DAYS
    ? `warning: prices were last checked ${days} days ago (${PRICES_CHECKED}). Check the model pages and update MODELS in scripts/lib/media-generate.ts before spending.`
    : null
}

// ── Prompts ─────────────────────────────────────────────────────────────────

const words = (list: string) => new RegExp(`\\b(?:${list})\\b`, 'i')

// A guard rail, not proof: it catches the obvious request, and a model can still draw a face
// nobody asked for. The person who looks at the result is the control (`accept`).
const PROMPT_RULES: readonly { rule: string; pattern: RegExp }[] = [
  {
    rule: 'no people',
    pattern: words(
      [
        'persons?|people|humans?|m[ae]n|wom[ae]n|boys?|girls?|child|children|kids?|bab(?:y|ies)|toddlers?|teen(?:ager)?s?|adults?|guys?|lad(?:y|ies)|someone|somebody|crowds?|couple(?! of)|famil(?:y|ies)|teams?|friends?',
        'users?|customers?|clients?|workers?|athletes?|runners?|coach(?:es)?|doctors?|nurses?|teachers?|students?|founders?|engineers?|chefs?|baristas?|brides?|grooms?|celebrit(?:y|ies)|actors?|actress(?:es)?|influencers?|fashion models?',
        'portraits?|selfies?|faces?(?!-)|heads?(?!-)|hands?(?!-)|fingers?|arms?|legs?|foot|feet|eyes|lips|hair|skin|torsos?|bod(?:y|ies)|smil(?:e|es|ing)|figures?|likeness',
      ].join('|'),
    ),
  },
  {
    // Two capitalised words in a row. Places trip it too; the message says what to do.
    rule: 'no named persons',
    pattern: /\b\p{Lu}[\p{Ll}'’-]+\s+\p{Lu}[\p{Ll}'’-]+|(?<!\w)@\w+/u,
  },
  {
    rule: 'no app or product screens',
    pattern: words(
      'apps?|screen-?shots?|screens?(?!-|[ -]?print)|dashboards?|ui|ux|gui|interfaces?|web ?sites?|web ?pages?|landing pages?|browsers?|software|mock-?ups?|log-?in|(?:our|the|my) products?|product (?:shots?|photos?|images?|demos?)',
    ),
  },
  {
    rule: 'no charts, data or results',
    pattern: words(
      'charts?|graphs?|plots?|infographics?|diagrams?|statistics?|stats|metrics?|percent(?:age)?s?|numbers?|digits?|data|results?|scores?|before[ -]and[ -]after',
    ),
  },
  { rule: 'no numbers', pattern: /\d+/ },
  {
    rule: 'no logos',
    pattern: words('logos?|logotypes?|wordmarks?|brand(?!-new)(?:s|ed|ing)?|trademarks?|emblems?'),
  },
  {
    rule: 'no testimonials',
    pattern: words(
      'testimonials?|reviews?|quot(?:es?|ations?)|endorse(?:d|s|ments?)|ratings?|(?:five|star)[ -](?:stars?|ratings?)',
    ),
  },
]

const PHOTOGRAPHIC = words('photo(?:s|graphs?|graphic|graphy|real|realistic|realism)?|realistic')

const EXCLUSIONS =
  'Show no people, faces, hands or any other part of a body. Show no words, letters or numbers. Show no logos or brand marks. Show no screens, app interfaces or charts.'
const BY_USE: Record<GeneratedUse, string> = {
  illustration: 'Make it plainly a drawing that nobody could take for a photograph.',
  'b-roll': 'One continuous shot of an empty scene.',
}

export function finalPrompt(use: GeneratedUse, prompt: string): string {
  const text = prompt.trim()
  if (!text) refuse('prompt', '--prompt must not be empty')
  for (const { rule, pattern } of PROMPT_RULES) {
    const found = pattern.exec(text)?.[0]
    if (found)
      refuse(
        rule,
        `the prompt says "${found}". Generated media never shows people, product screens, data, results or logos. If you meant something else, reword it (a place in lower case, a count in words); there is no need to ask for "no people", every prompt already does.`,
      )
  }
  const photo = PHOTOGRAPHIC.exec(text)?.[0]
  if (use === 'illustration' && photo)
    refuse(
      'an illustration is a drawing',
      `the prompt says "${photo}". A picture that could pass for a photograph is b-roll, which is labelled on the page.`,
    )
  return `${text.replace(/[.!?]*$/, '.')} ${EXCLUSIONS} ${BY_USE[use]}`
}

// ── The plan: everything decided before a cent is spent ─────────────────────

export interface GenerateOptions {
  use?: string
  name?: string
  prompt?: string
  seconds?: string
  raster?: boolean
  ref?: Uint8Array
}

export interface Plan {
  name: string
  use: GeneratedUse
  seconds: number
  prompt: string
  model: Model
  input: Record<string, unknown>
  maxUsd: number
}

/** @param pending names already waiting in the review folder: overwriting one loses paid work */
export function planGeneration(
  options: GenerateOptions,
  manifest: MediaManifest,
  pending: ReadonlySet<string>,
): Plan {
  const { use, name = '', raster = false } = options
  if (use !== 'illustration' && use !== 'b-roll')
    refuse('use', '--use takes "illustration" or "b-roll"')
  if (!generatedUseAllowed(manifest.generated, use))
    refuse(
      'app policy',
      `media.json has "generated": "${manifest.generated}", which does not allow ${use}. Raising it is the owner's decision.`,
    )
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) refuse('name', '--name takes a kebab-case name')
  if (Object.hasOwn(manifest.assets, name)) refuse('name taken', `media.json already has "${name}"`)
  if (pending.has(name))
    refuse('name taken', `.media-review/${name} is waiting for review; accept it or delete it`)
  if (use === 'illustration' && options.seconds !== undefined)
    refuse('seconds', '--seconds is for b-roll')
  if (use === 'b-roll' && raster) refuse('raster', '--raster is for illustration')
  const seconds = use === 'b-roll' ? Number(options.seconds ?? 6) : 0
  if (use === 'b-roll' && !VIDEO_SECONDS.includes(seconds))
    refuse('seconds', `--seconds takes ${VIDEO_SECONDS.join(', ')}`)

  let ref: Request['ref']
  if (options.ref) {
    const format = mediaFormat(options.ref)
    if (format !== 'jpg' && format !== 'png' && format !== 'webp')
      refuse('reference', '--ref takes a JPEG, PNG or WebP')
    // It is about to be uploaded to someone else's server.
    if (readMediaFile(options.ref).hasLocation)
      refuse('reference', 'the --ref file says where it was taken; strip its GPS data first')
    ref = { bytes: options.ref, format }
  }

  const prompt = finalPrompt(use, options.prompt ?? '')
  // The vector model takes no reference image.
  const model: Model = MODELS[use === 'b-roll' ? 'video' : raster || ref ? 'raster' : 'vector']
  const request = { prompt, seconds, ref }
  return {
    name,
    use,
    seconds,
    prompt,
    model,
    input: model.input(request),
    maxUsd: model.maxUsd(request),
  }
}

export function checkBudget(plan: Plan, confirmUsd: string): void {
  const max = /^\d+(?:\.\d+)?$/.test(confirmUsd) ? Number(confirmUsd) : 0
  if (max <= 0) refuse('budget', '--confirm-usd takes an amount in dollars, e.g. 0.50')
  if (plan.maxUsd > max)
    refuse(
      'budget',
      `this can cost up to $${plan.maxUsd.toFixed(2)}, more than --confirm-usd ${confirmUsd}`,
    )
}

export interface Credentials {
  accountId: string
  gatewayId: string
  token: string
}

export function readCredentials(env: Record<string, string | undefined>): Credentials {
  const names = ['AI_GATEWAY_ACCOUNT_ID', 'AI_GATEWAY_ID', 'AI_GATEWAY_TOKEN'] as const
  const missing = names.filter((name) => !env[name]?.trim())
  if (missing.length) refuse('credentials', `set ${missing.join(', ')} in the environment`)
  const [accountId, gatewayId, token] = names.map((name) => env[name]!.trim()) as [
    string,
    string,
    string,
  ]
  return { accountId, gatewayId, token }
}

// ── The call ────────────────────────────────────────────────────────────────

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Where the generated file is: an https URL (short-lived) or a data: URI. */
export function parseRunResponse(status: number, body: string, output: 'image' | 'video'): string {
  let json: unknown
  try {
    json = JSON.parse(body)
  } catch {
    json = undefined
  }
  const root = isRecord(json) ? json : {}
  if (status < 200 || status >= 300 || root.success === false) {
    const errors = Array.isArray(root.errors) ? root.errors.filter(isRecord) : []
    const why = errors.map(({ code, message }) => `${String(message)} (${String(code)})`).join('; ')
    const hint =
      status === 402
        ? ' The account has too few AI Gateway credits.'
        : status === 401 || status === 403
          ? ' The token needs "AI Gateway Run" on the gateway in AI_GATEWAY_ID.'
          : ''
    throw new Error(`the gateway answered ${status}: ${why || body.slice(0, 300)}.${hint}`)
  }
  // The model pages show `{ state, result: { image } }`. Cloudflare's API usually wraps its
  // answers in one more `{ success, result }`, and no page says which this endpoint does.
  const inner = isRecord(root.result) && isRecord(root.result.result) ? root.result : root
  const file = isRecord(inner.result) ? inner.result[output] : undefined
  if (inner.state !== undefined && inner.state !== 'Completed')
    throw new Error(`the run ended as ${JSON.stringify(inner.state)}: ${body.slice(0, 300)}`)
  if (typeof file !== 'string' || !/^(?:https:\/\/|data:)/.test(file))
    throw new Error(`no ${output} in the answer, which may still be billed: ${body.slice(0, 300)}`)
  return file
}

export async function runModel(
  plan: Plan,
  { accountId, gatewayId, token }: Credentials,
  fetcher: typeof fetch,
): Promise<Uint8Array> {
  let file: string
  try {
    const response = await fetcher(
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'cf-aig-gateway-id': gatewayId,
          // A retry is a second generation, and a second charge.
          'cf-aig-max-attempts': '1',
        },
        body: JSON.stringify({ model: plan.model.id, input: plan.input }),
        signal: AbortSignal.timeout(10 * 60_000),
      },
    )
    file = parseRunResponse(response.status, await response.text(), plan.model.output)
  } catch (error) {
    // Runtimes quote an invalid header back, token and all.
    const message = String(error instanceof Error ? error.message : error)
    throw new Error(
      `${message.replaceAll(token, '[token]')}\nCheck the gateway's logs before trying again: a call that failed here can still have been billed.`,
    )
  }
  // No credentials on this one: the file sits on someone else's host.
  const failed = (why: string) =>
    new Error(`generated and paid for, but the download failed (${why}). Fetch it soon: ${file}`)
  let download: Response
  try {
    download = await fetcher(file)
  } catch (error) {
    throw failed(String(error))
  }
  if (!download.ok) throw failed(String(download.status))
  return new Uint8Array(await download.arrayBuffer())
}

// ── Review and accept ───────────────────────────────────────────────────────

/** `.media-review/<name>/draft.json`: what accept needs that the files do not say. */
export interface Draft {
  use: GeneratedUse
  model: string
  prompt: string
  createdAt: string
  /** File names in the review folder. */
  file: string
  poster?: string
  captions?: string
  alt?: string
}

export function silentCaptions(seconds: number): string {
  const end = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${(seconds % 60).toFixed(3).padStart(6, '0')}`
  return `WEBVTT\n\n00:00.000 --> ${end}\n[No sound]\n`
}

/** Anything in an SVG that runs or fetches. Opened by its own URL it is a page on our origin. */
const ACTIVE_SVG =
  /<(?:script|foreignObject|iframe)\b|\son[a-z]+\s*=|javascript:|@import|url\(\s*["']?https?:|href\s*=\s*["'](?!#|data:image\/(?:png|jpe?g|webp))/i

export function acceptDraft(options: {
  name: string
  draft: Draft
  reviewedBy: string
  alt?: string
  manifest: MediaManifest
  /** The review folder, by file name. */
  review: ReadonlyMap<string, Uint8Array>
  /** public/media, by URL path. */
  published: ReadonlyMap<string, Uint8Array>
}): { manifest: MediaManifest; files: Map<string, Uint8Array> } {
  const { name, draft, manifest, review, published } = options
  const reviewedBy = options.reviewedBy.trim()
  if (!reviewedBy) refuse('human review', '--reviewed-by takes the name of the person who looked')
  if (
    /^claude(?: code)?$|\b(?:agent|assistant|bot|ai|llm|gpt|chatgpt|codex|gemini)\b/i.test(
      reviewedBy,
    )
  )
    refuse('human review', `"${reviewedBy}" is not a person. Show it to one, and use their name.`)
  if (!generatedUseAllowed(manifest.generated, draft.use))
    refuse('app policy', `media.json has "generated": "${manifest.generated}"`)
  if (Object.hasOwn(manifest.assets, name)) refuse('name taken', `media.json already has "${name}"`)
  const alt = (options.alt ?? draft.alt ?? '').trim()
  if (!alt) refuse('alt text', 'pass --alt saying what the picture shows')

  const files = new Map<string, Uint8Array>()
  const publish = (file: string) => {
    const bytes = review.get(file)
    if (!bytes) refuse('review folder', `${file} is missing`)
    const path = `/media/${file}`
    if (published.has(path)) refuse('name taken', `public${path} already exists`)
    files.set(path, bytes)
    return { path, bytes }
  }

  const { path: src, bytes } = publish(draft.file)
  if (mediaFormat(bytes) === 'svg' && ACTIVE_SVG.test(new TextDecoder().decode(bytes)))
    refuse('safe SVG', `${draft.file} contains a script, an event handler or an outside link`)
  const info = readMediaFile(bytes)
  const source = {
    use: draft.use,
    model: draft.model,
    prompt: draft.prompt,
    createdAt: draft.createdAt,
    reviewedBy,
  }
  const common = {
    kind: 'generated' as const,
    src,
    width: Math.round(info.width),
    height: Math.round(info.height),
    alt,
    source,
  }
  const asset: MediaAsset =
    draft.poster && draft.captions
      ? {
          ...common,
          type: 'video',
          poster: publish(draft.poster).path,
          captions: publish(draft.captions).path,
        }
      : { ...common, type: 'image' }

  const next = MediaManifestSchema.parse({
    ...manifest,
    assets: { ...manifest.assets, [name]: asset },
  })
  const problems = checkMedia(next, new Map([...published, ...files])).filter(
    ({ where }) => where === name,
  )
  if (problems.length)
    refuse('media:check', problems.map(({ detail, remedy }) => `${detail}: ${remedy}`).join('\n'))
  return { manifest: next, files }
}
