// `demo publish`: one finished file from a run into the app's own site, as
// public/media/ files plus their media.json entry. It stops there: the site
// changes when a pull request with those files merges, and nothing here
// uploads or posts anywhere else.

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'

import { ffmpeg, probe } from './ffmpeg'
import {
  EMPTY_MANIFEST,
  MAX_IMAGE_BYTES,
  MAX_VIDEO_BYTES,
  parseManifest,
  upsert,
  type CaptureEntry,
} from './manifest'
import { PRESETS } from './presets'
import { ASSET_NAME } from './spec'
import type { Still } from './stills'
import { toWebp } from './webp'

/** Where a run came from; written beside spec.json when it starts. */
export type RunInfo = { spec: string; recordedAt: string }

export type PublishOptions = {
  name: string
  alt: string
  still?: string
  preset?: string
  /** Seconds into the video for the poster; 40% of the way in by default. */
  posterAt?: number
}

function choose(runDir: string, options: PublishOptions): { still: Still } | { video: string } {
  const list = join(runDir, 'stills.json')
  const stills = existsSync(list) ? (JSON.parse(readFileSync(list, 'utf8')) as Still[]) : []
  const out = join(runDir, 'out')
  const videos = (existsSync(out) ? readdirSync(out) : [])
    .filter((file) => file.endsWith('.mp4'))
    .map((file) => file.slice(0, -4))
    .filter((name) => name in PRESETS)
  const choices = [
    ...videos.map((v) => `--preset ${v}`),
    ...stills.map((s) => `--still ${s.name}`),
  ].join(', ')
  if (options.still && options.preset)
    throw new Error('Publish one thing at a time: --still or --preset')
  if (options.still) {
    const still = stills.find((s) => s.name === options.still)
    if (!still) throw new Error(`No still "${options.still}" in this run. It has: ${choices}`)
    return { still }
  }
  if (options.preset) {
    if (!videos.includes(options.preset))
      throw new Error(`No ${options.preset}.mp4 in this run. It has: ${choices}`)
    return { video: options.preset }
  }
  if (videos.length + stills.length !== 1)
    throw new Error(choices ? `Say which one: ${choices}` : `Nothing to publish in ${runDir}`)
  return videos[0] ? { video: videos[0] } : { still: stills[0]! }
}

/** Copy the video, or re-encode it harder until it fits; the clock is never touched. */
function fitVideo(from: string, to: string): void {
  if (statSync(from).size <= MAX_VIDEO_BYTES) return copyFileSync(from, to)
  for (const crf of ['24', '27', '30']) {
    ffmpeg([
      ...['-i', from, '-c:v', 'libx264', '-preset', 'slow', '-crf', crf, '-profile:v', 'high'],
      ...['-pix_fmt', 'yuv420p', '-c:a', 'copy', '-movflags', '+faststart', to],
    ])
    if (statSync(to).size <= MAX_VIDEO_BYTES) return
  }
  throw new Error(
    `The video is ${(statSync(to).size / 1e6).toFixed(1)} MB at the lowest usable quality, over the ${MAX_VIDEO_BYTES / 1e6} MB limit for a page: cut the spec shorter, or put it on YouTube`,
  )
}

export async function publish(
  root: string,
  runDir: string,
  options: PublishOptions,
): Promise<{ entry: CaptureEntry; files: string[] }> {
  const { name } = options
  const alt = options.alt.trim()
  if (!ASSET_NAME.test(name))
    throw new Error(`"${name}" is not an asset name: lowercase words joined by hyphens`)
  if (!alt) throw new Error('--alt is empty: say what the picture shows')
  const infoFile = join(runDir, 'run.json')
  if (!existsSync(infoFile))
    throw new Error('This run has no run.json, so its source is unknown: record it again')
  const source = JSON.parse(readFileSync(infoFile, 'utf8')) as RunInfo
  if (source.spec.startsWith('..') || !existsSync(join(root, source.spec)))
    throw new Error(
      `${source.spec} is not a file in this app: keep the spec in demos/ so the capture can be made again`,
    )

  const manifestFile = join(root, 'media.json')
  const before = existsSync(manifestFile)
    ? parseManifest(readFileSync(manifestFile, 'utf8'))
    : EMPTY_MANIFEST
  const chosen = choose(runDir, options)
  // Everything is made here first, so a failure leaves the site's files alone.
  const tmp = mkdtempSync(join(tmpdir(), 'demo-publish-'))
  try {
    const made: string[] = []
    const put = (suffix: string, data?: Uint8Array) => {
      const file = `${name}${suffix}`
      if (data) writeFileSync(join(tmp, file), data)
      made.push(file)
      return `/media/${file}`
    }
    let entry: CaptureEntry
    if ('still' in chosen) {
      const { still } = chosen
      const masters = [still.png, ...(still.darkPng ? [still.darkPng] : [])]
      const [light, dark] = await toWebp(
        masters.map((file) => ({ label: file, png: readFileSync(join(runDir, file)) })),
        MAX_IMAGE_BYTES,
      )
      entry = {
        kind: 'capture',
        type: 'image',
        src: put('.webp', light!.data),
        ...(dark ? { dark: put('.dark.webp', dark.data) } : {}),
        width: light!.width,
        height: light!.height,
        alt,
        source,
      }
    } else {
      const from = join(runDir, 'out', `${chosen.video}.mp4`)
      const src = put('.mp4')
      const video = join(tmp, `${name}.mp4`)
      fitVideo(from, video)
      const { width, height, seconds } = probe(video)
      const at = options.posterAt ?? seconds * 0.4
      if (!(at >= 0 && at < seconds))
        throw new Error(`--poster-at must be between 0 and ${seconds.toFixed(1)} seconds`)
      const frame = join(tmp, 'poster.png')
      // From the run's own render, not the smaller copy.
      ffmpeg(['-ss', at.toFixed(2), '-i', from, '-frames:v', '1', frame])
      const [poster] = await toWebp(
        [{ label: 'The poster', png: readFileSync(frame) }],
        MAX_IMAGE_BYTES,
      )
      entry = {
        kind: 'capture',
        type: 'video',
        src,
        poster: put('.poster.webp', poster!.data),
        captions: put('.vtt', readFileSync(join(runDir, 'out', 'captions.vtt'))),
        width,
        height,
        alt,
        source,
      }
    }

    const { manifest, stale } = upsert(before, name, entry)
    const media = join(root, 'public', 'media')
    mkdirSync(media, { recursive: true })
    for (const file of made) copyFileSync(join(tmp, file), join(media, file))
    for (const file of stale) rmSync(join(root, 'public', file), { force: true })
    writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`)
    return { entry, files: made.map((file) => relative(root, join(media, file))) }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}
