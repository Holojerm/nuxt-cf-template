// Entries for the app's media.json: what a page may show from public/media/,
// and where it came from. This writes only `capture` entries and keeps
// everything else in the file as it was.
//
// Pure: no fs, so the workerd test pool can import it.

/** Decimal, so a file passes whether a checker counts in kB or KiB. */
export const MAX_IMAGE_BYTES = 500_000
export const MAX_VIDEO_BYTES = 8_000_000

export type CaptureEntry = {
  kind: 'capture'
  type: 'image' | 'video'
  src: string
  dark?: string
  poster?: string
  captions?: string
  width: number
  height: number
  alt: string
  source: { spec: string; recordedAt: string }
}

type Entry = { src?: string; dark?: string; poster?: string; captions?: string }
export type Manifest = { generated: string; assets: Record<string, unknown> }

export const EMPTY_MANIFEST: Manifest = { generated: 'none', assets: {} }

export function parseManifest(text: string): Manifest {
  const json = JSON.parse(text) as Partial<Manifest> | null
  if (!json || typeof json.assets !== 'object' || json.assets === null)
    throw new Error('media.json has no "assets" object: fix it before publishing')
  return { ...json, generated: json.generated ?? 'none', assets: json.assets }
}

const filesOf = (entry: unknown): string[] => {
  const { src, dark, poster, captions } = (entry ?? {}) as Entry
  return [src, dark, poster, captions].filter((file) => typeof file === 'string')
}

/**
 * The manifest with `name` set to `entry`, and the files the old entry had
 * that nothing uses any more: left behind, they would be unlisted media.
 */
export function upsert(
  manifest: Manifest,
  name: string,
  entry: CaptureEntry,
): { manifest: Manifest; stale: string[] } {
  const old = manifest.assets[name]
  if (old && (old as { kind?: string }).kind !== 'capture')
    throw new Error(`media.json already has "${name}", and it is not a capture: pick another name`)
  const assets = { ...manifest.assets, [name]: entry }
  const used = new Set(Object.values(assets).flatMap(filesOf))
  return {
    manifest: { ...manifest, assets },
    stale: filesOf(old).filter((file) => file.startsWith('/media/') && !used.has(file)),
  }
}
