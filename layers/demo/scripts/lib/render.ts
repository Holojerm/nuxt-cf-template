// Render: one recorded run → a file per preset, plus the caption files, a
// transcript, a poster frame, an optional GIF and report.json. Never edits
// time: what was recorded plays at the speed it happened, so the video stays
// an honest record of the product (FTC: demos show normal-use performance).

import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { BRAND_OG_COLORS } from '../../../../shared/utils/brand-colors.generated'
import { createCards } from './cards'
import {
  checkAgainst,
  encodeArgs,
  fitFilter,
  gifFilter,
  presetOf,
  type Preset,
  type Probe,
} from './presets'
import { describeStep, type Spec } from './spec'
import {
  cropPixels,
  cuesOf,
  shiftCues,
  toSrt,
  toTranscript,
  toVtt,
  type Timeline,
} from './timeline'

export const DEFAULT_DISCLOSURE =
  'A screen recording of the live product, in real time. Captions were added afterwards.'

function ffmpeg(args: string[]): void {
  const out = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], {
    encoding: 'utf8',
  })
  if (out.error) throw new Error('ffmpeg is not on PATH: brew install ffmpeg')
  if (out.status !== 0) throw new Error(`ffmpeg failed:\n${out.stderr.slice(-1500)}`)
}

export function probe(file: string): Probe {
  const out = spawnSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-show_entries',
      'stream=codec_type,codec_name,width,height:format=duration',
      '-of',
      'json',
      file,
    ],
    {
      encoding: 'utf8',
    },
  )
  if (out.status !== 0) throw new Error(`ffprobe failed on ${file}: ${out.stderr}`)
  const json = JSON.parse(out.stdout) as {
    streams: { codec_type: string; codec_name: string; width?: number; height?: number }[]
    format: { duration?: string }
  }
  const video = json.streams.find((s) => s.codec_type === 'video')
  return {
    width: video?.width ?? 0,
    height: video?.height ?? 0,
    codec: video?.codec_name ?? 'none',
    seconds: Number(json.format.duration ?? 0),
    bytes: statSync(file).size,
    audio: json.streams.some((s) => s.codec_type === 'audio'),
  }
}

/** The recording as ffmpeg input arguments, plus a filter prefix that crops it. */
function source(runDir: string, timeline: Timeline): { input: string[]; crop: string } {
  if (timeline.capture === 'browser')
    return {
      input: ['-f', 'concat', '-safe', '0', '-i', join(runDir, 'frames', 'frames.ffconcat')],
      crop: '',
    }
  const raw = join(runDir, 'raw.mkv')
  if (!timeline.crop) return { input: ['-i', raw], crop: '' }
  const { width, height } = probe(raw)
  const c = cropPixels(timeline.crop, width, height)
  return { input: ['-i', raw], crop: `crop=${c.width}:${c.height}:${c.x}:${c.y},` }
}

type Rendered = { preset: string; file: string; probe: Probe; problems: string[] }

async function renderPreset(
  spec: Spec,
  runDir: string,
  timeline: Timeline,
  preset: Preset,
  outDir: string,
): Promise<Rendered> {
  const cards = createCards(process.cwd())
  const { width: w, height: h } = preset
  const tmp = join(outDir, '.parts', preset.name)
  mkdirSync(tmp, { recursive: true })
  const src = source(runDir, timeline)
  const inputs: string[] = [...src.input]
  // Trimmed to the timeline's length: the concat demuxer's handling of the last
  // frame's duration differs between ffmpeg versions, and captions follow the timeline.
  const length = timeline.duration.toFixed(3)
  const filters: string[] = [
    `[0:v]${src.crop}fps=30,trim=duration=${length},setpts=PTS-STARTPTS,format=yuv420p[raw]`,
    fitFilter(preset, BRAND_OG_COLORS.ground, 'raw', 'v0'),
  ]
  let last = 'v0'
  let index = 1

  if (preset.burnCaptions) {
    for (const [i, cue] of cuesOf(timeline).entries()) {
      const png = join(tmp, `cue-${i}.png`)
      writeFileSync(png, await cards.caption(cue.text, w, h))
      inputs.push('-i', png)
      const next = `v${index}`
      filters.push(
        `[${last}][${index}:v]overlay=0:0:enable='between(t,${cue.start.toFixed(3)},${cue.end.toFixed(3)})'[${next}]`,
      )
      last = next
      index++
    }
  }

  const segments = [] as string[]
  const card = async (name: string, title: string, lines: string[], ms: number) => {
    const png = join(tmp, `${name}.png`)
    writeFileSync(png, await cards.card(title, lines, w, h))
    inputs.push('-loop', '1', '-framerate', '30', '-t', (ms / 1000).toFixed(3), '-i', png)
    filters.push(`[${index}:v]fps=30,format=yuv420p,setsar=1[${name}]`)
    index++
    return name
  }
  if (spec.intro)
    segments.push(
      await card(
        'intro',
        spec.intro.title,
        spec.intro.subtitle ? [spec.intro.subtitle] : [],
        spec.intro.ms,
      ),
    )
  segments.push(last)
  const disclosure = spec.disclosure ?? DEFAULT_DISCLOSURE
  const outro = spec.outro ?? { title: spec.title, ms: 3000 }
  segments.push(
    await card(
      'outro',
      outro.title,
      [...(outro.subtitle ? [outro.subtitle] : []), disclosure],
      outro.ms,
    ),
  )
  filters.push(`${segments.map((s) => `[${s}]`).join('')}concat=n=${segments.length}:v=1:a=0[out]`)

  const total = (spec.intro?.ms ?? 0) / 1000 + timeline.duration + outro.ms / 1000
  if (preset.silentAudio)
    inputs.push('-f', 'lavfi', '-t', total.toFixed(3), '-i', 'anullsrc=r=48000:cl=stereo')
  const file = join(outDir, `${preset.name}.mp4`)
  ffmpeg([
    ...inputs,
    '-filter_complex',
    filters.join(';'),
    '-map',
    '[out]',
    ...(preset.silentAudio ? ['-map', `${index}:a`] : []),
    ...encodeArgs(preset),
    '-metadata',
    `title=${spec.title}`,
    '-metadata',
    `comment=${disclosure}`,
    file,
  ])
  const probed = probe(file)
  return { preset: preset.name, file, probe: probed, problems: checkAgainst(preset, probed) }
}

export async function render(
  runDir: string,
  options: { presets?: string[]; gif?: boolean } = {},
): Promise<Rendered[]> {
  const spec = JSON.parse(readFileSync(join(runDir, 'spec.json'), 'utf8')) as Spec
  const timeline = JSON.parse(readFileSync(join(runDir, 'timeline.json'), 'utf8')) as Timeline
  const outDir = join(runDir, 'out')
  mkdirSync(outDir, { recursive: true })

  const presets = (options.presets?.length ? options.presets : spec.presets).map(presetOf)
  const results: Rendered[] = []
  for (const preset of presets) {
    console.info(`  rendering ${preset.name} (${preset.width}x${preset.height})`)
    results.push(await renderPreset(spec, runDir, timeline, preset, outDir))
  }

  // Caption files match the rendered videos, which open on the intro card.
  const cues = shiftCues(cuesOf(timeline), (spec.intro?.ms ?? 0) / 1000)
  writeFileSync(join(outDir, 'captions.srt'), toSrt(cues))
  writeFileSync(join(outDir, 'captions.vtt'), toVtt(cues))
  writeFileSync(
    join(outDir, 'transcript.md'),
    toTranscript(spec.title, cues, spec.steps.map(describeStep)),
  )

  const first = results[0]!.file
  ffmpeg([
    '-ss',
    (results[0]!.probe.seconds * 0.4).toFixed(2),
    '-i',
    first,
    '-frames:v',
    '1',
    join(outDir, 'poster.png'),
  ])
  if (options.gif) {
    const start = ((spec.intro?.ms ?? 0) / 1000).toFixed(2)
    ffmpeg([
      '-ss',
      start,
      '-t',
      '12',
      '-i',
      first,
      '-filter_complex',
      gifFilter(800),
      '-loop',
      '0',
      join(outDir, 'preview.gif'),
    ])
  }
  const report = {
    title: spec.title,
    capture: timeline.capture,
    recordedSeconds: Number(timeline.duration.toFixed(2)),
    disclosure: spec.disclosure ?? DEFAULT_DISCLOSURE,
    outputs: results.map((r) => ({
      preset: r.preset,
      file: r.file.slice(outDir.length + 1),
      ...r.probe,
      problems: r.problems,
    })),
  }
  writeFileSync(join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`)
  rmSync(join(outDir, '.parts'), { recursive: true, force: true })
  return results
}
