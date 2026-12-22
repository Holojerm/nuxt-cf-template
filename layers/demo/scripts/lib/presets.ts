// Output presets: one per place a demo goes, with that platform's limits, and
// the ffmpeg arguments that produce it from a run's master recording.
//
// Sources and dates for every number are in the research note this layer was
// built from (demo-video-research-2026-12.md, kept with the fleet's planning
// docs). Platforms change these without notice: when an upload is refused,
// fix the preset here, in the template, and re-pull the layer.
//
// Pure: no fs or processes, so the workerd test pool can import it.

export type Fit =
  /** Scale to fit inside the frame and pad with the brand ground. */
  | 'pad'
  /** Scale to fit, and fill the bars with a blurred, dimmed copy of the frame. */
  | 'blur'
  /** Scale to cover the frame and crop the overflow from the centre. */
  | 'crop'

export type Preset = {
  name: string
  about: string
  width: number
  height: number
  fit: Fit
  fps: 30
  /** Platform limits, checked on the rendered file. */
  minSeconds?: number
  maxSeconds?: number
  maxMegabytes?: number
  /** Burn the captions into the picture (sound-off feeds), or ship them only as files. */
  burnCaptions: boolean
  /** Add a silent stereo AAC track, for platforms that refuse a video with none. */
  silentAudio: boolean
  container: 'mp4'
  /** x264 quality: 18 is visually lossless for UI; higher is smaller. */
  crf: number
}

const common = { fps: 30, container: 'mp4', crf: 20 } as const

export const PRESETS: Record<string, Preset> = {
  review: {
    ...common,
    name: 'review',
    about: 'Directory review (ChatGPT apps, Claude connectors): the full flow, unedited, 1080p',
    width: 1920,
    height: 1080,
    fit: 'pad',
    burnCaptions: true,
    silentAudio: false,
    crf: 18,
  },
  landscape: {
    ...common,
    name: 'landscape',
    about: 'YouTube, LinkedIn and X in a 16:9 player',
    width: 1920,
    height: 1080,
    fit: 'pad',
    burnCaptions: true,
    silentAudio: true,
    maxSeconds: 140,
    maxMegabytes: 512,
  },
  square: {
    ...common,
    name: 'square',
    about: 'LinkedIn and X feeds, 1:1',
    width: 1080,
    height: 1080,
    fit: 'blur',
    burnCaptions: true,
    silentAudio: true,
    maxSeconds: 140,
    maxMegabytes: 512,
  },
  vertical: {
    ...common,
    name: 'vertical',
    about:
      'YouTube Shorts, Instagram Reels, TikTok, 9:16. Record with viewport "mobile" for a full frame',
    width: 1080,
    height: 1920,
    fit: 'blur',
    burnCaptions: true,
    silentAudio: true,
    maxSeconds: 180,
  },
  'app-preview': {
    ...common,
    name: 'app-preview',
    about: 'App Store app preview, iPhone 6.9" portrait. Real app footage only, 15–30 s',
    width: 886,
    height: 1920,
    fit: 'crop',
    burnCaptions: false,
    silentAudio: true,
    minSeconds: 15,
    maxSeconds: 30,
    maxMegabytes: 500,
  },
}

export function presetOf(name: string): Preset {
  const preset = PRESETS[name]
  if (!preset)
    throw new Error(`Unknown preset "${name}". Known: ${Object.keys(PRESETS).join(', ')}`)
  return preset
}

/** The filter that takes `[in]` (any size) to `[out]` at the preset's frame. */
export function fitFilter(preset: Preset, ground: string, input = 'in', output = 'out'): string {
  const { width: w, height: h } = preset
  const even = 'scale=trunc(iw/2)*2:trunc(ih/2)*2'
  if (preset.fit === 'crop')
    return `[${input}]scale=${w}:${h}:force_original_aspect_ratio=increase:flags=lanczos,crop=${w}:${h},setsar=1[${output}]`
  if (preset.fit === 'pad')
    return `[${input}]scale=${w}:${h}:force_original_aspect_ratio=decrease:flags=lanczos,${even},pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=${ground},setsar=1[${output}]`
  return [
    `[${input}]split[bg0][fg0]`,
    `[bg0]scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},gblur=sigma=40,eq=brightness=-0.12[bg]`,
    `[fg0]scale=${w}:${h}:force_original_aspect_ratio=decrease:flags=lanczos,${even}[fg]`,
    `[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1[${output}]`,
  ].join(';')
}

type Box = { x: number; y: number; width: number; height: number }

/** Where a framed recording sits: centred, `inset` (a share of the short side) from the nearest edges. */
export function frameRect(
  preset: Preset,
  inset: number,
  recorded: { width: number; height: number },
): Box {
  const margin = Math.min(preset.width, preset.height) * inset
  const scale = Math.min(
    (preset.width - 2 * margin) / recorded.width,
    (preset.height - 2 * margin) / recorded.height,
  )
  const even = (n: number) => Math.round(n / 2) * 2
  const width = even(recorded.width * scale)
  const height = even(recorded.height * scale)
  return {
    x: even((preset.width - width) / 2),
    y: even((preset.height - height) / 2),
    width,
    height,
  }
}

/**
 * The framed counterpart of `fitFilter`. The mat (input `mat`) goes over the
 * video: background and shadow, with a round-cornered hole the video shows
 * through, so the video itself needs no alpha.
 */
export function frameFilter(
  preset: Preset,
  hole: Box,
  mat: number,
  input = 'in',
  output = 'out',
): string {
  return [
    `[${input}]scale=${hole.width}:${hole.height}:flags=lanczos,pad=${preset.width}:${preset.height}:${hole.x}:${hole.y},setsar=1[inset]`,
    `[inset][${mat}:v]overlay=0:0:format=auto,format=yuv420p[${output}]`,
  ].join(';')
}

/** Encoder arguments every preset shares: H.264 High, yuv420p, moov atom first. */
export function encodeArgs(preset: Preset, sound = false): string[] {
  return [
    ...['-c:v', 'libx264', '-preset', 'slow', '-crf', String(preset.crf), '-profile:v', 'high'],
    ...['-pix_fmt', 'yuv420p', '-r', String(preset.fps), '-movflags', '+faststart'],
    ...(sound || preset.silentAudio
      ? ['-c:a', 'aac', '-b:a', sound ? '192k' : '128k', '-ar', '48000', '-shortest']
      : ['-an']),
  ]
}

/** Two-pass palette GIF: the only way a GIF of UI text stays legible. */
export function gifFilter(width: number, fps = 12): string {
  return `fps=${fps},scale=${width}:-2:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle`
}

export type Probe = {
  width: number
  height: number
  seconds: number
  bytes: number
  codec: string
  audio: boolean
}

/** What is wrong with a rendered file for its preset; empty when it is fine. */
export function checkAgainst(preset: Preset, probe: Probe): string[] {
  const problems: string[] = []
  if (probe.width !== preset.width || probe.height !== preset.height)
    problems.push(`${probe.width}x${probe.height}, expected ${preset.width}x${preset.height}`)
  if (probe.codec !== 'h264') problems.push(`codec ${probe.codec}, expected h264`)
  if (preset.minSeconds && probe.seconds < preset.minSeconds)
    problems.push(`${probe.seconds.toFixed(1)} s is under the ${preset.minSeconds} s minimum`)
  if (preset.maxSeconds && probe.seconds > preset.maxSeconds)
    problems.push(`${probe.seconds.toFixed(1)} s is over the ${preset.maxSeconds} s limit`)
  if (preset.maxMegabytes && probe.bytes > preset.maxMegabytes * 1024 * 1024)
    problems.push(`${(probe.bytes / 1024 / 1024).toFixed(0)} MB is over ${preset.maxMegabytes} MB`)
  if (preset.silentAudio && !probe.audio) problems.push('no audio track')
  return problems
}
