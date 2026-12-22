// The sound of a video: a narration file a person recorded, and music under
// it. Neither is ever sped up, and a narration that does not fit is an error,
// not a cut. There is no text-to-speech here on purpose (.claude/docs/demo.md).
//
// Pure: no fs or processes, so the workerd test pool can import it.

import type { Spec } from './spec'

/** YouTube, TikTok and Spotify all play back at about -14 LUFS. */
export const LOUDNESS = { I: -14, TP: -1.5, LRA: 11 } as const

const FADE_SECONDS = 1.5
const seconds = (n: number) => `${n.toFixed(1)} s`

export function checkNarration(narrationSeconds: number, videoSeconds: number): void {
  if (narrationSeconds > videoSeconds)
    throw new Error(
      `The narration is ${seconds(narrationSeconds)} and the video is ${seconds(videoSeconds)}, cards included. ` +
        'Record a shorter narration, or hold steps longer (holdMs) and record the video again: ' +
        'render does not cut or speed up either one.',
    )
}

/**
 * The filter that mixes the inputs to `[mix]`, exactly `total` seconds long.
 * Inputs are in order: narration when there is one, then music when there is.
 */
export function mixFilter(options: {
  narration: boolean
  music?: { gainDb: number; seconds: number }
  total: number
}): string {
  const { narration, music, total } = options
  const clean = 'aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo'
  const whole = `apad,atrim=duration=${total.toFixed(3)}`
  const filters: string[] = []
  if (narration) filters.push(`[0:a]${clean},${whole}[voice]`)
  if (music) {
    // A track longer than the video fades out with it.
    const fade =
      music.seconds > total
        ? `,afade=t=out:st=${Math.max(0, total - FADE_SECONDS).toFixed(3)}:d=${FADE_SECONDS}`
        : ''
    filters.push(`[${narration ? 1 : 0}:a]${clean},volume=${music.gainDb}dB${fade},${whole}[music]`)
  }
  if (narration && music)
    filters.push(
      '[voice]asplit[said][key]',
      '[music][key]sidechaincompress=threshold=0.02:ratio=8:attack=20:release=500[ducked]',
      '[said][ducked]amix=inputs=2:duration=first:normalize=0[mix]',
    )
  else filters.push(`[${narration ? 'voice' : 'music'}]anull[mix]`)
  return filters.join(';')
}

/** Second loudnorm pass, from what the first one measured: one gain for the whole file. */
export function loudnormFilter(measured?: Record<string, string>): string {
  const base = `loudnorm=I=${LOUDNESS.I}:TP=${LOUDNESS.TP}:LRA=${LOUDNESS.LRA}`
  if (!measured) return `${base}:print_format=json`
  return (
    `${base}:measured_I=${measured.input_i}:measured_TP=${measured.input_tp}` +
    `:measured_LRA=${measured.input_lra}:measured_thresh=${measured.input_thresh}` +
    `:offset=${measured.target_offset}:linear=true`
  )
}

const list = (words: string[]) =>
  words.length > 1 ? `${words.slice(0, -1).join(', ')} and ${words.at(-1)}` : words.join('')

/** The closing card's honesty line: everything that was added to the recording. */
export function disclosureOf(spec: Spec): string {
  if (spec.disclosure) {
    const silent = spec.narration && !/narrat|voice/i.test(spec.disclosure)
    return silent ? `${spec.disclosure} Narration was added afterwards.` : spec.disclosure
  }
  const added = [
    'captions',
    ...(spec.camera ? ['zooms'] : []),
    ...(spec.narration ? ['narration'] : []),
    ...(spec.music ? ['music'] : []),
  ]
  const what = list(added)
  return `A screen recording of the live product, in real time. ${what[0]!.toUpperCase()}${what.slice(1)} were added afterwards.`
}
