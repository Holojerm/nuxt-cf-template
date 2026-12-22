// media.json: every still and clip the site shows, where it came from, and what it says to
// someone who cannot see it. Read by scripts/check-media.ts (the gate) and modules/media.ts,
// which hands <MediaImage> and <MediaVideo> the fields they render. Field names are a contract
// with the tools that write entries. Docs: .claude/docs/media.md.

import { z } from 'zod'

export const MEDIA_IMAGE_MAX_BYTES = 500 * 1024
export const MEDIA_VIDEO_MAX_BYTES = 8 * 1024 * 1024

const mediaPath = (extensions: string) =>
  z
    .string()
    .regex(
      new RegExp(`^/media/(?:[\\w-][\\w.-]*/)*[\\w-][\\w.-]*\\.(?:${extensions})$`),
      `must be a path under /media/ ending in ${extensions.replaceAll('|', ', ')}`,
    )

const text = z.string().trim().min(1, 'must not be empty')
const day = z.union([z.iso.date(), z.iso.datetime({ offset: true })])
const pixels = z.int().positive()

const image = {
  type: z.literal('image'),
  src: mediaPath('webp|png|jpg|jpeg|svg'),
  /** The same shot in dark mode, at the same size. */
  dark: mediaPath('webp|png|jpg|jpeg|svg').optional(),
  width: pixels,
  height: pixels,
  alt: text,
}

const video = {
  type: z.literal('video'),
  src: mediaPath('mp4'),
  poster: mediaPath('webp|png|jpg|jpeg'),
  captions: mediaPath('vtt'),
  width: pixels,
  height: pixels,
  alt: text,
}

const capture = {
  kind: z.literal('capture'),
  source: z.strictObject({ spec: text, recordedAt: day }),
}
const photo = {
  kind: z.literal('photo'),
  source: z.strictObject({
    by: text,
    // A family print may only be dated to its year or month.
    takenAt: z.union([day, z.string().regex(/^\d{4}(?:-(?:0[1-9]|1[0-2]))?$/, 'must be a date')]),
    /** Required when a person is recognisable, which no script can tell. */
    consent: text.optional(),
  }),
}
const drawn = {
  kind: z.literal('drawn'),
  source: z.strictObject({ from: text }),
}
const generated = {
  kind: z.literal('generated'),
  source: z.strictObject({
    use: z.enum(['illustration', 'b-roll']),
    model: text,
    prompt: text,
    createdAt: day,
    reviewedBy: text,
  }),
}

// Every type and kind pairing spelled out, so each is a strict object: a typo'd optional key
// (`consnt`) is refused rather than ignored.
const MediaAssetSchema = z.discriminatedUnion('type', [
  z.discriminatedUnion('kind', [
    z.strictObject({ ...image, ...capture }),
    z.strictObject({ ...image, ...photo }),
    z.strictObject({ ...image, ...drawn }),
    z.strictObject({ ...image, ...generated }),
  ]),
  z.discriminatedUnion('kind', [
    z.strictObject({ ...video, ...capture }),
    z.strictObject({ ...video, ...photo }),
    z.strictObject({ ...video, ...drawn }),
    z.strictObject({ ...video, ...generated }),
  ]),
])

export const MediaManifestSchema = z.strictObject({
  /** The most this app may publish of generated media; each level includes the one before. */
  generated: z.enum(['none', 'illustration', 'b-roll']),
  assets: z.record(
    z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'must be a kebab-case name'),
    MediaAssetSchema,
  ),
})

export type MediaManifest = z.infer<typeof MediaManifestSchema>
export type MediaAsset = MediaManifest['assets'][string]
export type GeneratedPolicy = MediaManifest['generated']

/** What a repo with no media.json means. */
export const EMPTY_MEDIA_MANIFEST: MediaManifest = { generated: 'none', assets: {} }

const POLICY_ORDER: readonly GeneratedPolicy[] = ['none', 'illustration', 'b-roll']

export function generatedUseAllowed(
  policy: GeneratedPolicy,
  use: Exclude<GeneratedPolicy, 'none'>,
): boolean {
  return POLICY_ORDER.indexOf(use) <= POLICY_ORDER.indexOf(policy)
}
