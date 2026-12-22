// What a rendered film can be measured for, and which measurements are wrong.
// Whether it is any good takes eyes (film-review.ts lays the frames out for that).
//
// Pure: no fs, so the workerd test pool can import it.

import { FORMATS, readingSeconds, timedShots, type Film, type Format } from './film-spec'

export type Measured = {
  width: number
  height: number
  seconds: number
  loudness: number
  peak: number
  /** Stretches where nothing moves, as start and end. */
  still: { from: number; to: number }[]
  black: boolean
  /** The lightest minus the darkest part of the first frame, 0 to 255. */
  firstFrameRange: number
}

const numbers = (log: string, pattern: RegExp) =>
  [...log.matchAll(pattern)].map((match) => Number(match[1]))

/** The measurements out of ffmpeg's log. Pure, for the tests. */
export function readMeasurements(
  log: { sound: string; picture: string; first: string },
  file: { width: number; height: number; seconds: number },
): Measured {
  const starts = numbers(log.picture, /freeze_start: ([\d.]+)/g)
  const ends = numbers(log.picture, /freeze_end: ([\d.]+)/g)
  return {
    ...{ width: file.width, height: file.height, seconds: file.seconds },
    loudness: numbers(log.sound, /^\s+I:\s+(-?[\d.]+) LUFS/gm).at(-1) ?? -Infinity,
    peak: numbers(log.sound, /^\s+Peak:\s+(-?[\d.]+) dBFS/gm).at(-1) ?? 0,
    still: starts.map((from, i) => ({ from, to: ends[i] ?? file.seconds })),
    black: /black_start/.test(log.picture),
    firstFrameRange:
      (numbers(log.first, /YMAX=(\d+)/g)[0] ?? 0) - (numbers(log.first, /YMIN=(\d+)/g)[0] ?? 0),
  }
}

export function filmProblems(film: Film, format: Format, m: Measured): string[] {
  const problems: string[] = []
  const frame = FORMATS[format]
  if (m.width !== frame.width || m.height !== frame.height)
    problems.push(`${m.width}×${m.height}, not ${frame.width}×${frame.height}`)
  if (Math.abs(m.seconds - film.seconds) > 0.2)
    problems.push(`${m.seconds.toFixed(1)} s long; the storyboard says ${film.seconds} s`)
  if (m.loudness < -16 || m.loudness > -13)
    problems.push(`${m.loudness} LUFS: platforms play -14, so aim between -16 and -13`)
  if (m.peak > -1) problems.push(`peaks at ${m.peak} dB: keep it at -1 or lower, or it distorts`)
  if (m.black) problems.push('has a black gap')
  if (m.firstFrameRange < 40)
    problems.push('the first frame is empty, and it is the thumbnail: put something on it')
  // The end card may hold. Elsewhere a line may rest for as long as it takes to read.
  const shots = timedShots(film)
  const end = shots.at(-1)!.at
  for (const still of m.still) {
    const to = Math.min(still.to, end)
    const words = shots.findLast((shot) => shot.at <= still.from + 0.05)?.words
    const allowed = Math.max(2, words ? readingSeconds(words) + 0.3 : 0)
    if (to - still.from > allowed)
      problems.push(`nothing moves from ${still.from.toFixed(1)} to ${to.toFixed(1)} s`)
  }
  return problems
}
