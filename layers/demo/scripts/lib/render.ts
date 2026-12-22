// Render: one recorded run → a file per preset, plus the caption files, a
// transcript, a poster frame, an optional GIF and report.json. Never edits
// time: what was recorded plays at the speed it happened, so the video stays
// an honest record of the product (FTC: demos show normal-use performance).

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { BRAND_OG_COLORS } from '../../../../shared/utils/brand-colors.generated'
import { checkNarration, disclosureOf, loudnormFilter, mixFilter } from './audio'
import { cameraFilter, cameraPath } from './camera'
import { createCards } from './cards'
import { ffmpeg, probe } from './ffmpeg'
import {
  checkAgainst,
  encodeArgs,
  fitFilter,
  frameFilter,
  frameRect,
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
  type Rect,
  type Timeline,
} from './timeline'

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

/** The recording's size in pixels, after its crop: a screen run has no viewport. */
function sourceSize(runDir: string, timeline: Timeline): { width: number; height: number } {
  const raw = probe(join(runDir, 'raw.mkv'))
  return timeline.crop ? cropPixels(timeline.crop, raw.width, raw.height) : raw
}

const outroOf = (spec: Spec): { title: string; subtitle?: string | undefined; ms: number } =>
  spec.outro ?? { title: spec.title, ms: 3000 }

const totalSeconds = (spec: Spec, timeline: Timeline) =>
  ((spec.intro?.ms ?? 0) + outroOf(spec).ms) / 1000 + timeline.duration

/** Mix the spec's narration and music into one file as long as the video; null when it is silent. */
function renderAudio(spec: Spec, total: number, tmp: string): string | null {
  if (!spec.narration && !spec.music) return null
  const inputs: string[] = []
  const add = (path: string) => {
    const file = resolve(process.cwd(), path)
    const probed = probe(file)
    if (!probed.audio) throw new Error(`${path} has no sound in it`)
    inputs.push('-i', file)
    return probed.seconds
  }
  if (spec.narration) checkNarration(add(spec.narration), total)
  const music = spec.music
    ? { gainDb: spec.music.gainDb, seconds: add(spec.music.file) }
    : undefined
  if (music && music.seconds > total) console.info('  the music is longer: it fades out at the end')
  const mix = mixFilter({ narration: Boolean(spec.narration), total, ...(music ? { music } : {}) })
  const log = ffmpeg(
    [
      ...inputs,
      ...['-filter_complex', `${mix};[mix]${loudnormFilter()}[out]`],
      ...['-map', '[out]', '-f', 'null', '-'],
    ],
    'info',
  )
  const measured = JSON.parse(log.slice(log.lastIndexOf('{'), log.lastIndexOf('}') + 1)) as Record<
    string,
    string
  >
  if (measured.input_i === '-inf') throw new Error('The narration and music are silent')
  const file = join(tmp, 'audio.wav')
  ffmpeg([
    ...inputs,
    '-filter_complex',
    // loudnorm works at 192 kHz.
    `${mix};[mix]${loudnormFilter(measured)},aresample=48000,apad,atrim=duration=${total.toFixed(3)}[out]`,
    ...['-map', '[out]', file],
  ])
  return file
}

/** Clear of a frame's bottom edge: a caption that ends on the edge looks like a mistake. */
function captionBottom(height: number, hole?: Rect): number {
  const usual = Math.round(height * 0.06)
  const under = hole ? height - hole.y - hole.height : 0
  return hole && under < height * 0.15 ? Math.max(usual, Math.round(under + height * 0.03)) : usual
}

type Rendered = { preset: string; file: string; probe: Probe; problems: string[] }

async function renderPreset(
  spec: Spec,
  runDir: string,
  timeline: Timeline,
  preset: Preset,
  outDir: string,
  audio: string | null,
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
  // Full chroma while zooming: colored text upscaled from half chroma smears.
  const zoom = spec.camera ? cameraFilter(cameraPath(timeline, spec.camera), 30) : ''
  const filters: string[] = [
    `[0:v]${src.crop}fps=30,trim=duration=${length},setpts=PTS-STARTPTS,format=${zoom ? `yuv444p,${zoom}` : 'yuv420p'}[raw]`,
  ]
  let last = 'v0'
  let index = 1
  let hole: Rect | undefined
  // App Store previews may show only the app, so a cropped preset takes no frame.
  if (spec.frame && preset.fit !== 'crop') {
    const recorded = timeline.viewport ?? sourceSize(runDir, timeline)
    hole = frameRect(preset, spec.frame.inset, recorded)
    const png = join(tmp, 'mat.png')
    writeFileSync(png, cards.mat(hole, spec.frame, w, h))
    inputs.push('-i', png)
    filters.push(frameFilter(preset, hole, index, 'raw', 'v0'))
    index++
  } else filters.push(fitFilter(preset, BRAND_OG_COLORS.ground, 'raw', 'v0'))

  if (preset.burnCaptions) {
    for (const [i, cue] of cuesOf(timeline).entries()) {
      const png = join(tmp, `cue-${i}.png`)
      writeFileSync(png, await cards.caption(cue.text, w, h, captionBottom(h, hole)))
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
  const disclosure = disclosureOf(spec)
  const outro = outroOf(spec)
  segments.push(
    await card(
      'outro',
      outro.title,
      [...(outro.subtitle ? [outro.subtitle] : []), disclosure],
      outro.ms,
    ),
  )
  filters.push(`${segments.map((s) => `[${s}]`).join('')}concat=n=${segments.length}:v=1:a=0[out]`)

  const total = totalSeconds(spec, timeline)
  if (audio) inputs.push('-i', audio)
  else if (preset.silentAudio)
    inputs.push('-f', 'lavfi', '-t', total.toFixed(3), '-i', 'anullsrc=r=48000:cl=stereo')
  const file = join(outDir, `${preset.name}.mp4`)
  ffmpeg([
    ...inputs,
    '-filter_complex',
    filters.join(';'),
    '-map',
    '[out]',
    ...(audio || preset.silentAudio ? ['-map', `${index}:a`] : []),
    ...encodeArgs(preset, Boolean(audio)),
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
  options: { presets?: string[]; gif?: boolean; narration?: string } = {},
): Promise<Rendered[]> {
  if (!existsSync(join(runDir, 'timeline.json')))
    throw new Error('This run has no video: its spec makes only stills')
  const recorded = JSON.parse(readFileSync(join(runDir, 'spec.json'), 'utf8')) as Spec
  const spec = options.narration ? { ...recorded, narration: options.narration } : recorded
  const timeline = JSON.parse(readFileSync(join(runDir, 'timeline.json'), 'utf8')) as Timeline
  const outDir = join(runDir, 'out')
  mkdirSync(outDir, { recursive: true })

  const presets = (options.presets?.length ? options.presets : spec.presets).map(presetOf)
  const parts = join(outDir, '.parts')
  mkdirSync(parts, { recursive: true })
  const audio = renderAudio(spec, totalSeconds(spec, timeline), parts)
  const results: Rendered[] = []
  for (const preset of presets) {
    console.info(`  rendering ${preset.name} (${preset.width}x${preset.height})`)
    results.push(await renderPreset(spec, runDir, timeline, preset, outDir, audio))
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
    disclosure: disclosureOf(spec),
    ...(spec.narration ? { narration: spec.narration } : {}),
    ...(spec.music ? { music: spec.music.file } : {}),
    outputs: results.map((r) => ({
      preset: r.preset,
      file: r.file.slice(outDir.length + 1),
      ...r.probe,
      problems: r.problems,
    })),
  }
  writeFileSync(join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`)
  rmSync(parts, { recursive: true, force: true })
  return results
}
