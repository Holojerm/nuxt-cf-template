// Chromium's screencast sends a frame only when the page changes, each with
// the time it was drawn. ffmpeg's concat demuxer turns that into a video when
// every frame says how long it stays on screen, which is the gap to the next.
//
// Pure: no fs, so the workerd test pool can import it.

export type Frame = { file: string; t: number }

/**
 * An ffconcat script; `end` is when the last frame stops being the picture.
 * Times are seconds from the start of capture. The first frame is held from 0,
 * so the video's clock and the timeline's stay the same clock.
 */
export function ffconcatOf(frames: Frame[], end: number): string {
  if (!frames.length) throw new Error('No frames were captured')
  const lines = ['ffconcat version 1.0']
  frames.forEach((frame, i) => {
    const from = i === 0 ? 0 : frame.t
    const until = frames[i + 1]?.t ?? Math.max(end, frame.t + 1 / 30)
    lines.push(`file '${frame.file}'`, `duration ${Math.max(until - from, 0.001).toFixed(4)}`)
  })
  // The demuxer ignores the last entry's duration unless the file appears again.
  lines.push(`file '${frames.at(-1)!.file}'`)
  return `${lines.join('\n')}\n`
}
