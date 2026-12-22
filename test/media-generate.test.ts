// `bun run media:generate` without the money: every refusal, the prices, and the answer parsing,
// with fetch mocked. No test here may reach the network.

import { describe, expect, it, vi } from 'vitest'

import IMAGE_SOURCE from '../app/components/Media/Image.vue?raw'
import LABEL_SOURCE from '../app/components/Media/AiLabel.vue?raw'
import VIDEO_SOURCE from '../app/components/Media/Video.vue?raw'
import {
  acceptDraft,
  checkBudget,
  type Draft,
  type GenerateOptions,
  parseRunResponse,
  planGeneration,
  PRICES_CHECKED,
  readCredentials,
  runModel,
  silentCaptions,
  stalePrices,
} from '../scripts/lib/media-generate'
import { mediaTable } from '../scripts/lib/media-table'
import type { MediaManifest } from '../shared/utils/media-manifest'

const svg = (body = '') =>
  new TextEncoder().encode(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 800">${body}</svg>`,
  )
const u32 = (n: number) => [n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]
const png = (width: number, height: number) =>
  Uint8Array.from([
    ...[0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10],
    ...[
      ...u32(13),
      0x49,
      0x48,
      0x44,
      0x52,
      ...u32(width),
      ...u32(height),
      8,
      6,
      0,
      0,
      0,
      ...u32(0),
    ],
  ])

const manifest = (
  generated: MediaManifest['generated'] = 'b-roll',
  assets: MediaManifest['assets'] = {},
): MediaManifest => ({ generated, assets })

const ask = (options: GenerateOptions = {}, app = manifest(), pending: string[] = []) =>
  planGeneration(
    { use: 'illustration', name: 'harbour', prompt: 'a quiet harbour at dawn', ...options },
    app,
    new Set(pending),
  )
const broll = (options: GenerateOptions = {}) => ask({ use: 'b-roll', ...options })

const credentials = { accountId: 'acc', gatewayId: 'media', token: 'sekrit' }

const illustration: Draft = {
  use: 'illustration',
  model: 'recraft/recraftv4-1-vector',
  prompt: 'a quiet harbour',
  createdAt: '2026-12-21',
  file: 'harbour.svg',
  alt: 'A harbour, drawn in flat colour.',
}

describe('what it refuses before any call', () => {
  it('a use above the app’s policy', () => {
    expect(() => ask({}, manifest('none'))).toThrow('app policy')
    expect(() => ask({ use: 'b-roll' }, manifest('illustration'))).toThrow('app policy')
    expect(() => ask({ use: 'hero' })).toThrow('--use takes')
    expect(ask({}, manifest('illustration')).use).toBe('illustration')
  })

  it('a name that is taken, waiting for review, or badly formed', () => {
    const { files: _files, manifest: taken } = accept()
    expect(() => ask({}, taken)).toThrow('already has "harbour"')
    expect(() => ask({}, manifest(), ['harbour'])).toThrow('waiting for review')
    expect(() => ask({ name: '../x' })).toThrow('kebab-case')
  })

  it.each([
    ['no people', 'a woman reading by a window'],
    ['no people', 'an athlete on a track'],
    ['no people', 'two hands holding a cup'],
    ['no people', 'a smiling face in the clouds'],
    ['no named persons', 'Taylor Swift on a hill'],
    ['no named persons', 'a statue in the style of @someartist'],
    ['no app or product screens', 'our dashboard on a desk'],
    ['no app or product screens', 'a screenshot of a calendar'],
    ['no app or product screens', 'the product on a table'],
    ['no charts, data or results', 'a chart climbing upwards'],
    ['no charts, data or results', 'a garden before and after'],
    ['no numbers', 'a door marked 42'],
    ['no logos', 'a neon logo on brick'],
    ['no testimonials', 'a glowing testimonial on paper'],
  ])('%s: "%s"', (rule, prompt) => {
    expect(() => ask({ prompt })).toThrow(`refused (${rule})`)
    expect(() => broll({ prompt })).toThrow(`refused (${rule})`)
  })

  it('lets ordinary scenes through', () => {
    for (const prompt of [
      'a hand-drawn harbour with a brand-new boat',
      'a couple of screen-printed hills, rust and cream',
      'three apples on a wooden table by a lake',
    ])
      expect(ask({ prompt }).prompt).toContain(prompt)
  })

  it('an illustration that could pass for a photograph', () => {
    expect(() => ask({ prompt: 'a photorealistic harbour' })).toThrow('illustration is a drawing')
    expect(broll({ prompt: 'a photorealistic harbour' }).use).toBe('b-roll')
  })

  it('an empty prompt, a wrong length, and flags that do not apply', () => {
    expect(() => ask({ prompt: ' ' })).toThrow('must not be empty')
    expect(() => broll({ seconds: '15' })).toThrow('4, 6, 8')
    expect(() => ask({ seconds: '6' })).toThrow('for b-roll')
    expect(() => broll({ raster: true })).toThrow('for illustration')
  })

  it('a reference that is not a picture', () => {
    expect(() => ask({ ref: svg() })).toThrow('JPEG, PNG or WebP')
    expect(() => ask({ ref: new TextEncoder().encode('hello') })).toThrow('JPEG, PNG or WebP')
  })

  it('missing credentials, by name and never by value', () => {
    expect(() => readCredentials({ AI_GATEWAY_TOKEN: 'sekrit' })).toThrow(
      /set AI_GATEWAY_ACCOUNT_ID, AI_GATEWAY_ID in/,
    )
  })

  it('a budget below the most the call can cost', () => {
    expect(() => checkBudget(ask(), '0.07')).toThrow('up to $0.08')
    expect(() => checkBudget(ask({ raster: true }), '0.04')).toThrow('up to $0.53')
    for (const bad of ['0', '-1', 'yes', '', 'Infinity', '1e9'])
      expect(() => checkBudget(ask(), bad), bad).toThrow('budget')
    expect(() => checkBudget(ask(), '0.08')).not.toThrow()
  })
})

describe('the plan', () => {
  it('prices each model', () => {
    expect(ask().maxUsd).toBe(0.08)
    expect(broll().maxUsd).toBe(0.48)
    expect(broll({ seconds: '8' }).maxUsd).toBe(0.64)
  })

  it('always asks for no people, text, logos or screens', () => {
    for (const plan of [ask(), ask({ raster: true }), broll()]) {
      expect(plan.input.prompt).toBe(plan.prompt)
      for (const word of ['people', 'words', 'logos', 'interfaces'])
        expect(plan.prompt).toContain(word)
    }
  })

  it('sends a clip without sound, and a reference only to a model that takes one', () => {
    expect(broll({ seconds: '4' }).input).toMatchObject({ duration: '4s', generate_audio: false })
    const withRef = ask({ ref: png(10, 10) })
    expect(withRef.model.id).toBe('google/nano-banana-3')
    expect(withRef.input.image_input).toEqual([expect.stringMatching(/^data:image\/png;base64,/)])
    expect(broll({ ref: png(10, 10) }).input.image_input).toMatch(/^iVBOR/)
  })

  it('warns once the price table is over 90 days old', () => {
    const after = (days: number) => new Date(Date.parse(PRICES_CHECKED) + days * 86_400_000)
    expect(stalePrices(after(90))).toBeNull()
    expect(stalePrices(after(91))).toContain('91 days ago')
  })
})

describe('the call', () => {
  const url = 'https://files.example/out.svg'
  const done = { state: 'Completed', result: { image: url } }

  it('reads the documented answer, wrapped or not, and data URIs', () => {
    expect(parseRunResponse(200, JSON.stringify(done), 'image')).toBe(url)
    expect(parseRunResponse(200, JSON.stringify({ success: true, result: done }), 'image')).toBe(
      url,
    )
    const inline = { state: 'Completed', result: { video: 'data:video/mp4;base64,AAAA' } }
    expect(parseRunResponse(200, JSON.stringify(inline), 'video')).toMatch(/^data:/)
  })

  it('explains failures', () => {
    const errors = { success: false, errors: [{ code: 2052, message: 'Insufficient balance' }] }
    expect(() => parseRunResponse(402, JSON.stringify(errors), 'image')).toThrow(/2052.*credits/)
    expect(() => parseRunResponse(401, '{}', 'image')).toThrow('AI Gateway Run')
    expect(() => parseRunResponse(502, '<html>', 'image')).toThrow('502')
    expect(() => parseRunResponse(200, '{"state":"Failed"}', 'image')).toThrow('ended as "Failed"')
    expect(() => parseRunResponse(200, JSON.stringify(done), 'video')).toThrow('no video')
    const local = { state: 'Completed', result: { image: 'file:///etc/passwd' } }
    expect(() => parseRunResponse(200, JSON.stringify(local), 'image')).toThrow('no image')
  })

  it('makes one paid request, and downloads without the token', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(done))
      .mockResolvedValueOnce(new Response(svg()))
    expect(await runModel(ask(), credentials, fetcher)).toEqual(svg())
    const [[endpoint, init], download] = fetcher.mock.calls as [
      [string, RequestInit],
      [string, RequestInit?],
    ]
    expect(endpoint).toBe('https://api.cloudflare.com/client/v4/accounts/acc/ai/run')
    expect(init.headers).toMatchObject({
      authorization: 'Bearer sekrit',
      'cf-aig-gateway-id': 'media',
      'cf-aig-max-attempts': '1',
    })
    expect(JSON.parse(init.body as string).model).toBe('recraft/recraftv4-1-vector')
    expect(download).toEqual([url])
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('never retries, never prints the token, and never loses a paid file', async () => {
    const broken = vi.fn<typeof fetch>().mockRejectedValue(new Error('bad header Bearer sekrit'))
    const error = await runModel(ask(), credentials, broken).catch((e: Error) => e.message)
    expect(error).toContain('[token]')
    expect(error).not.toContain('sekrit')
    expect(broken).toHaveBeenCalledTimes(1)

    const gone = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(done))
      .mockResolvedValueOnce(new Response('', { status: 404 }))
    await expect(runModel(ask(), credentials, gone)).rejects.toThrow(url)
  })
})

function accept(options: Partial<Parameters<typeof acceptDraft>[0]> = {}) {
  return acceptDraft({
    name: 'harbour',
    draft: illustration,
    reviewedBy: 'Ada',
    manifest: manifest(),
    review: new Map([['harbour.svg', svg()]]),
    published: new Map(),
    ...options,
  })
}

describe('accept', () => {
  it('publishes the reviewed bytes with full provenance', () => {
    const { manifest: next, files } = accept()
    expect(files).toEqual(new Map([['/media/harbour.svg', svg()]]))
    expect(next.assets.harbour).toEqual({
      kind: 'generated',
      type: 'image',
      src: '/media/harbour.svg',
      width: 800,
      height: 800,
      alt: illustration.alt,
      source: {
        use: 'illustration',
        model: 'recraft/recraftv4-1-vector',
        prompt: 'a quiet harbour',
        createdAt: '2026-12-21',
        reviewedBy: 'Ada',
      },
    })
  })

  it('needs a person’s name', () => {
    for (const reviewedBy of ['', '  ', 'Claude', 'Claude Code', 'an AI agent', 'review bot'])
      expect(() => accept({ reviewedBy }), reviewedBy).toThrow('human review')
    expect(() => accept({ reviewedBy: 'Claude Dubois' })).not.toThrow()
  })

  it('needs alt text, a policy that still allows it, and a free name', () => {
    expect(() => accept({ draft: { ...illustration, alt: undefined } })).toThrow('alt text')
    expect(() => accept({ manifest: manifest('none') })).toThrow('app policy')
    expect(() => accept({ manifest: accept().manifest })).toThrow('name taken')
    expect(() => accept({ published: new Map([['/media/harbour.svg', svg()]]) })).toThrow('exists')
    expect(() => accept({ review: new Map() })).toThrow('missing')
  })

  it('refuses an SVG that runs or fetches something', () => {
    for (const body of [
      '<script>1</script>',
      '<g onload="x()"/>',
      '<a href="https://evil.example"/>',
      '<image xlink:href="https://evil.example/x.png"/>',
    ])
      expect(() => accept({ review: new Map([['harbour.svg', svg(body)]]) }), body).toThrow(
        'safe SVG',
      )
    expect(() =>
      accept({ review: new Map([['harbour.svg', svg('<use href="#leaf"/>')]]) }),
    ).not.toThrow()
  })

  it('holds the result to media:check', () => {
    const heavy = svg(' '.repeat(600 * 1024))
    expect(() => accept({ review: new Map([['harbour.svg', heavy]]) })).toThrow('limit')
  })

  it('writes captions that say there is no sound', () => {
    expect(silentCaptions(6)).toBe('WEBVTT\n\n00:00.000 --> 00:06.000\n[No sound]\n')
  })
})

describe('the label', () => {
  const generated = (use: 'illustration' | 'b-roll', type: 'image' | 'video') => {
    const source = {
      ...accept().manifest.assets.harbour!.source,
      use,
      prompt: 'SECRET',
      reviewedBy: 'Ada',
    }
    const common = { kind: 'generated', width: 16, height: 9, alt: 'x', source } as const
    const asset =
      type === 'image'
        ? { ...common, type, src: '/media/x.jpg' }
        : { ...common, type, src: '/media/x.mp4', poster: '/media/x.jpg', captions: '/media/x.vtt' }
    return mediaTable(manifest('b-roll', { x: asset as MediaManifest['assets'][string] }))
  }

  it('marks generated b-roll, and only that', () => {
    expect(generated('b-roll', 'image')).toContain('"aiLabel": true')
    expect(generated('b-roll', 'video')).toContain('"aiLabel": true')
    expect(generated('illustration', 'image')).not.toContain('"aiLabel"')
  })

  it('keeps prompts and names out of the client bundle', () => {
    for (const table of [generated('b-roll', 'video'), generated('illustration', 'image')])
      expect(table).not.toMatch(/SECRET|Ada|recraft/)
  })

  it('is drawn by both components from the manifest alone', () => {
    for (const source of [IMAGE_SOURCE, VIDEO_SOURCE])
      expect(source).toContain('<MediaAiLabel :shown="asset.aiLabel">')
    expect(LABEL_SOURCE).toMatch(/<figcaption[^>]*>AI-generated<\/figcaption>/)
  })
})
