// The media gate's rules, on files built byte by byte: only the headers the gate reads.

import { describe, expect, it } from 'vitest'

import { checkMedia } from '../scripts/lib/media-check'
import { readMediaFile } from '../scripts/lib/media-files'
import { MEDIA_IMAGE_MAX_BYTES, MediaManifestSchema } from '../shared/utils/media-manifest'

const u16 = (n: number) => [n >> 8, n & 0xff]
const u32 = (n: number) => [...u16(n >>> 16), ...u16(n & 0xffff)]
const le16 = (n: number) => u16(n).reverse()
const le32 = (n: number) => u32(n).reverse()
const chars = (s: string) => [...s].map((c) => c.charCodeAt(0))
const bytes = (...parts: number[][]) => Uint8Array.from(parts.flat())

/** Big-endian TIFF: an orientation entry and, when asked, a GPS table with `gps` entries. */
const tiff = ({ orientation = 1, gps }: { orientation?: number; gps?: number } = {}) => [
  ...chars('MM'),
  ...u16(42),
  ...u32(8),
  ...u16(gps === undefined ? 1 : 2),
  ...[...u16(0x0112), ...u16(3), ...u32(1), ...u16(orientation), ...u16(0)],
  ...(gps === undefined ? [] : [...u16(0x8825), ...u16(4), ...u32(1), ...u32(38)]),
  ...u32(0),
  ...(gps === undefined ? [] : u16(gps)),
]

const jpeg = (width: number, height: number, app1?: number[]) =>
  bytes(
    [0xff, 0xd8],
    app1 ? [0xff, 0xe1, ...u16(app1.length + 2), ...app1] : [],
    [0xff, 0xc0, ...u16(11), 8, ...u16(height), ...u16(width), 1, 1, 0x11, 0],
    [0xff, 0xd9],
  )
const exif = (options?: Parameters<typeof tiff>[0]) => [...chars('Exif'), 0, 0, ...tiff(options)]

const webp = (width: number, height: number, exifBlock?: number[]) => {
  const size = (n: number) => le32(n - 1).slice(0, 3)
  const body = [
    ...chars('WEBPVP8X'),
    ...le32(10),
    ...[0, 0, 0, 0],
    ...size(width),
    ...size(height),
    ...(exifBlock ? [...chars('EXIF'), ...le32(exifBlock.length), ...exifBlock] : []),
  ]
  return bytes(chars('RIFF'), le32(body.length), body)
}

const png = (width: number, height: number) =>
  bytes(
    [0x89, ...chars('PNG'), 13, 10, 26, 10],
    [...u32(13), ...chars('IHDR'), ...u32(width), ...u32(height), 8, 6, 0, 0, 0, ...u32(0)],
  )

const box = (type: string, body: number[]) => [...u32(body.length + 8), ...chars(type), ...body]
const mp4 = (width: number, height: number, { turned = false, location = '' } = {}) => {
  const zeros = (n: number) => Array<number>(n).fill(0)
  const one = u32(65536)
  const none = u32(0)
  const matrix = turned
    ? [none, one, none, u32(0xffff0000), none, none, none, none, u32(0x40000000)]
    : [one, none, none, none, one, none, none, none, u32(0x40000000)]
  const tkhd = [...zeros(40), ...matrix.flat(), ...u32(width * 65536), ...u32(height * 65536)]
  const place = location ? box('udta', box(location, chars('+40.7-074.0/'))) : []
  return bytes(
    box('ftyp', chars('isom')),
    box('moov', [...box('trak', box('tkhd', tkhd)), ...place]),
  )
}

const vtt = new TextEncoder().encode('WEBVTT\n')

describe('readMediaFile', () => {
  const size = (file: Uint8Array) => {
    const { width, height } = readMediaFile(file)
    return [width, height]
  }

  it('reads the size out of each format', () => {
    expect(size(jpeg(640, 480))).toEqual([640, 480])
    expect(size(png(1600, 900))).toEqual([1600, 900])
    expect(size(webp(70000, 3))).toEqual([70000, 3])
    expect(size(mp4(1920, 1080))).toEqual([1920, 1080])
    expect(size(new TextEncoder().encode('<svg viewBox="0 0 32 16">'))).toEqual([32, 16])
  })

  it('reports the size people see when the camera was held sideways', () => {
    expect(size(jpeg(640, 480, exif({ orientation: 6 })))).toEqual([480, 640])
    expect(size(mp4(1920, 1080, { turned: true }))).toEqual([1080, 1920])
  })

  it('finds a location however it is stored', () => {
    expect(readMediaFile(jpeg(1, 1, exif({ gps: 4 }))).hasLocation).toBe(true)
    expect(readMediaFile(webp(1, 1, tiff({ gps: 4 }))).hasLocation).toBe(true)
    expect(readMediaFile(jpeg(1, 1, chars('<x exif:GPSLatitude="40,42N"/>'))).hasLocation).toBe(
      true,
    )
    for (const location of ['\u00a9xyz', 'loci', 'com.apple.quicktime.location.ISO6709'])
      expect(readMediaFile(mp4(1, 1, { location })).hasLocation).toBe(true)
  })

  it('does not mistake ordinary metadata for one', () => {
    expect(readMediaFile(jpeg(1, 1, exif())).hasLocation).toBe(false)
    expect(readMediaFile(jpeg(1, 1, exif({ gps: 0 }))).hasLocation).toBe(false)
    expect(readMediaFile(mp4(1, 1)).hasLocation).toBe(false)
  })

  it('throws rather than pass metadata it cannot read', () => {
    expect(() =>
      readMediaFile(jpeg(1, 1, [...chars('Exif'), 0, 0, 1, 2, 3, 4, 5, 6, 7, 8])),
    ).toThrow()
    expect(() => readMediaFile(new Uint8Array([1, 2, 3]))).toThrow()
  })
})

const still = {
  kind: 'capture',
  type: 'image',
  src: '/media/plan.webp',
  width: 1600,
  height: 900,
  alt: 'A training week.',
  source: { spec: 'demos/plan.json', recordedAt: '2026-12-21' },
}
const clip = {
  ...still,
  type: 'video',
  src: '/media/plan.mp4',
  poster: '/media/plan.poster.webp',
  captions: '/media/plan.vtt',
}
const illustration = {
  ...still,
  kind: 'generated',
  source: {
    use: 'illustration',
    model: 'some-model',
    prompt: 'a barbell',
    createdAt: '2026-12-21',
    reviewedBy: 'owner',
  },
}

const files = (entries: Record<string, Uint8Array>) => new Map(Object.entries(entries))
const stillFiles = files({ '/media/plan.webp': webp(1600, 900) })
const clipFiles = {
  '/media/plan.mp4': mp4(1600, 900),
  '/media/plan.poster.webp': webp(800, 450),
  '/media/plan.vtt': vtt,
}
const manifest = (asset: object, generated = 'none') => ({ generated, assets: { plan: asset } })
const details = (raw: unknown, on = stillFiles) =>
  checkMedia(raw, on).map((problem) => `${problem.where}: ${problem.detail}`)

describe('checkMedia', () => {
  it('passes a described still, a complete clip, and a repo with no media', () => {
    expect(details(manifest(still))).toEqual([])
    expect(details(manifest(clip), files(clipFiles))).toEqual([])
    expect(details(undefined, files({}))).toEqual([])
  })

  it('fails a file nobody listed, with or without a manifest', () => {
    expect(details(undefined)).toEqual(['public/media/plan.webp: is not listed in media.json'])
    expect(details({ generated: 'none', assets: {} })).toHaveLength(1)
  })

  it('fails a listed file that is missing', () => {
    expect(details(manifest(still), files({}))[0]).toContain('does not exist')
    const { '/media/plan.vtt': _captions, ...uncaptioned } = clipFiles
    expect(details(manifest(clip), files(uncaptioned))[0]).toContain('plan.vtt does not exist')
  })

  it.each([
    ['an empty alt', { ...still, alt: ' ' }, 'assets.plan.alt'],
    ['a video with no poster', { ...clip, poster: undefined }, 'assets.plan.poster'],
    ['a video with no captions', { ...clip, captions: undefined }, 'assets.plan.captions'],
    ['a capture with no spec', { ...still, source: { recordedAt: '2026-12-21' } }, 'source.spec'],
    [
      'a photo with no photographer',
      { ...still, kind: 'photo', source: { takenAt: '1962' } },
      'source.by',
    ],
    ['a drawing with no origin', { ...still, kind: 'drawn', source: {} }, 'source.from'],
    [
      'generated media nobody reviewed',
      { ...illustration, source: { ...illustration.source, reviewedBy: undefined } },
      'source.reviewedBy',
    ],
    ['a path outside public/media', { ...still, src: '/media/../og.png' }, 'assets.plan.src'],
  ])('fails %s', (_what, asset, where) => {
    expect(details(manifest(asset, 'b-roll')).join('\n')).toContain(where)
  })

  it('fails a misspelled optional field instead of ignoring it', () => {
    const source = { by: 'A', takenAt: '1962-07', consnt: 'yes' }
    expect(details(manifest({ ...still, kind: 'photo', source }))[0]).toContain('consnt')
  })

  it('fails sizes that do not match the file', () => {
    expect(details(manifest({ ...still, height: 901 }))[0]).toContain('1600×900')
    expect(details(manifest({ ...clip, width: 1920 }), files(clipFiles))[0]).toContain('plan.mp4')
    const square = files({ ...clipFiles, '/media/plan.poster.webp': webp(450, 450) })
    expect(details(manifest(clip), square)[0]).toContain('different shape')
    const dark = { ...still, dark: '/media/dark.webp' }
    const both = files({ '/media/plan.webp': webp(1600, 900), '/media/dark.webp': webp(1600, 800) })
    expect(details(manifest(dark), both)[0]).toContain('dark.webp')
  })

  it('fails a heavy file, a mislabelled one, and one that says where it was taken', () => {
    const heavy = new Uint8Array(MEDIA_IMAGE_MAX_BYTES + 1)
    heavy.set(webp(1600, 900))
    expect(details(manifest(still), files({ '/media/plan.webp': heavy }))[0]).toContain('limit')
    expect(details(manifest(still), files({ '/media/plan.webp': png(1600, 900) }))[0]).toContain(
      'really a png',
    )
    const located = webp(1600, 900, tiff({ gps: 4 }))
    expect(details(manifest(still), files({ '/media/plan.webp': located }))[0]).toContain('GPS')
  })

  it('holds generated media to the app’s policy', () => {
    const broll = { ...illustration, source: { ...illustration.source, use: 'b-roll' } }
    expect(details(manifest(illustration, 'none'))[0]).toContain('policy is "none"')
    expect(details(manifest(broll, 'illustration'))[0]).toContain('policy is "illustration"')
    expect(details(manifest(illustration, 'illustration'))).toEqual([])
    expect(details(manifest(illustration, 'b-roll'))).toEqual([])
    expect(details(manifest(broll, 'b-roll'))).toEqual([])
  })
})

describe('MediaManifestSchema', () => {
  it('accepts the example in the plan', () => {
    const parsed = MediaManifestSchema.safeParse({
      generated: 'none',
      assets: {
        'plan-week': {
          kind: 'capture',
          type: 'video',
          src: '/media/plan-week.mp4',
          poster: '/media/plan-week.poster.webp',
          captions: '/media/plan-week.vtt',
          width: 1920,
          height: 1080,
          alt: 'A coach compares three candidate training weeks and picks one.',
          source: { spec: 'demos/plan-week.json', recordedAt: '2026-12-21' },
        },
      },
    })
    expect(parsed.error).toBeUndefined()
  })
})
