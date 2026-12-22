// The rules behind `bun run media:check`. Pure: scripts/check-media.ts reads the disk, and
// test/media.test.ts drives this with bytes, since the test runtime has no filesystem.

import {
  EMPTY_MEDIA_MANIFEST,
  generatedUseAllowed,
  MEDIA_IMAGE_MAX_BYTES,
  MEDIA_VIDEO_MAX_BYTES,
  MediaManifestSchema,
  type MediaManifest,
} from '../../shared/utils/media-manifest'
import { mediaFormat, readMediaFile, type MediaFileInfo } from './media-files'

export interface MediaProblem {
  where: string
  detail: string
  remedy: string
}

const kb = (bytes: number) => `${Math.ceil(bytes / 1024)} KB`
/** Poster and SVG sizes may differ from the asset's; a different shape would jump or letterbox. */
const sameShape = (a: { width: number; height: number }, b: { width: number; height: number }) =>
  Math.abs(a.width / a.height / (b.width / b.height) - 1) < 0.01

/**
 * @param raw media.json parsed, or undefined when the repo has none, which means "no media"
 * @param files everything under public/media, keyed by URL path (`/media/a.webp`)
 */
export function checkMedia(raw: unknown, files: ReadonlyMap<string, Uint8Array>): MediaProblem[] {
  const problems: MediaProblem[] = []
  const report = (where: string, detail: string, remedy: string) =>
    problems.push({ where, detail, remedy })

  let manifest: MediaManifest = EMPTY_MEDIA_MANIFEST
  if (raw !== undefined) {
    const parsed = MediaManifestSchema.safeParse(raw)
    if (!parsed.success) {
      for (const issue of parsed.error.issues)
        report(
          `media.json › ${issue.path.join('.') || '(root)'}`,
          issue.message,
          'see shared/utils/media-manifest.ts for the shape',
        )
      // File checks against a manifest that did not parse would only repeat these.
      return problems
    }
    manifest = parsed.data
  }

  const listed = new Set<string>()

  /** Existence, weight, format and location data: what every picture and clip must pass. */
  function inspect(name: string, path: string, maxBytes: number): MediaFileInfo | null {
    listed.add(path)
    const bytes = files.get(path)
    if (!bytes) {
      report(name, `public${path} does not exist`, 'commit the file, or drop the entry')
      return null
    }
    if (bytes.length > maxBytes)
      report(
        name,
        `public${path} is ${kb(bytes.length)}, over the ${kb(maxBytes)} limit`,
        'compress or shorten it; a long video belongs on YouTube',
      )
    const extension = path.split('.').pop()!.replace('jpeg', 'jpg')
    const format = mediaFormat(bytes)
    if (format && format !== extension)
      report(name, `public${path} is really a ${format} file`, 'rename or re-encode it')
    try {
      const info = readMediaFile(bytes)
      if (info.hasLocation)
        report(
          name,
          `public${path} says where it was taken (GPS metadata)`,
          'strip it before committing: `exiftool -all= -tagsfromfile @ -orientation <file>`, or for video `ffmpeg -i in.mp4 -map_metadata -1 -c copy out.mp4`. If it was ever pushed, the location is in git history too',
        )
      return info
    } catch (error) {
      report(
        name,
        `public${path} could not be read: ${error instanceof Error ? error.message : String(error)}`,
        're-export it as WebP, PNG, JPEG, SVG or MP4',
      )
      return null
    }
  }

  for (const [name, asset] of Object.entries(manifest.assets)) {
    const expectSize = (path: string, info: MediaFileInfo | null) => {
      if (!info) return
      const matches = info.vector
        ? sameShape(info, asset)
        : info.width === asset.width && info.height === asset.height
      if (!matches)
        report(
          name,
          `public${path} is ${info.width}×${info.height}; media.json says ${asset.width}×${asset.height}`,
          'the page reserves space from these numbers, so copy the real ones',
        )
    }

    if (asset.type === 'image') {
      expectSize(asset.src, inspect(name, asset.src, MEDIA_IMAGE_MAX_BYTES))
      if (asset.dark) expectSize(asset.dark, inspect(name, asset.dark, MEDIA_IMAGE_MAX_BYTES))
    } else {
      expectSize(asset.src, inspect(name, asset.src, MEDIA_VIDEO_MAX_BYTES))
      const poster = inspect(name, asset.poster, MEDIA_IMAGE_MAX_BYTES)
      if (poster && !sameShape(poster, asset))
        report(
          name,
          `public${asset.poster} is ${poster.width}×${poster.height}, a different shape from the video`,
          'export the poster at the video’s aspect ratio',
        )
      listed.add(asset.captions)
      const captions = files.get(asset.captions)
      if (!captions)
        report(name, `public${asset.captions} does not exist`, 'every video needs captions')
      else if (!new TextDecoder().decode(captions).startsWith('WEBVTT'))
        report(name, `public${asset.captions} is not a WebVTT file`, 'its first line is `WEBVTT`')
    }

    if (asset.kind === 'generated' && !generatedUseAllowed(manifest.generated, asset.source.use))
      report(
        name,
        `generated ${asset.source.use}, but this app’s policy is "${manifest.generated}"`,
        'use a real capture or photograph; raising `generated` is the owner’s decision',
      )
  }

  for (const path of files.keys())
    if (!listed.has(path))
      report(
        `public${path}`,
        'is not listed in media.json',
        'add an entry saying what it is and where it came from, or delete the file',
      )

  return problems
}
