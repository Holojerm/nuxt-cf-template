// A run's timeline: what happened when, in seconds from the first recorded
// frame. Both recorders write one (`timeline.json` in the run directory), and
// render turns its captions into cues: burned into the video, and written
// beside it as SRT and WebVTT for platforms that take a caption file.
//
// Pure: no fs, so the workerd test pool can import it.

export type TimelineEvent = {
  /** Seconds from the start of the recording. */
  t: number
  step?: number
  caption?: string
  /** How long the caption stays up; otherwise until the next caption. */
  captionMs?: number
  /** Browser mode: what the step pointed at, for the camera. */
  focus?: Focus
  /** The page moved or was replaced (goto, scroll, a link), so the camera pulls back. */
  wide?: true
}

export type Focus = {
  /** When the click lands, and when the action (typing, say) is over. */
  at: number
  until: number
  /** The target in CSS pixels, from the viewport's top left. */
  box: Rect
  /** The step's own `zoom`; false keeps the camera wide. */
  zoom?: number | false
}

export type Timeline = {
  title: string
  capture: 'browser' | 'screen'
  /** Seconds; the length of the raw recording. */
  duration: number
  events: TimelineEvent[]
  /** Browser mode: the page's size in CSS pixels, which `focus` boxes are in. */
  viewport?: { width: number; height: number }
  /** Screen mode: the window to cut out, and the desktop it sits on, in points. */
  crop?: { window: Rect; desktop: Rect }
}

export type Rect = { x: number; y: number; width: number; height: number }

/** The window's rectangle in the capture's pixels, clamped to the frame and even-sized. */
export function cropPixels(
  crop: { window: Rect; desktop: Rect },
  frameWidth: number,
  frameHeight: number,
): Rect {
  const scale = frameWidth / crop.desktop.width
  const even = (n: number) => Math.max(2, Math.floor(n / 2) * 2)
  const x = Math.max(0, Math.round((crop.window.x - crop.desktop.x) * scale))
  const y = Math.max(0, Math.round((crop.window.y - crop.desktop.y) * scale))
  return {
    x,
    y,
    width: even(Math.min(crop.window.width * scale, frameWidth - x)),
    height: even(Math.min(crop.window.height * scale, frameHeight - y)),
  }
}

export type Cue = { start: number; end: number; text: string }

// Long enough to read a two-line caption; short enough not to linger over the
// next action. WCAG has no number for this; captioning guides use 1.5–7 s.
export const MIN_CUE_SECONDS = 1.5
const GAP_SECONDS = 0.1

export function cuesOf(timeline: Timeline): Cue[] {
  const captioned = timeline.events
    .filter((event): event is TimelineEvent & { caption: string } => Boolean(event.caption?.trim()))
    .toSorted((a, b) => a.t - b.t)
  return captioned.map((event, i) => {
    const next = captioned[i + 1]
    const start = Math.max(0, event.t)
    const until = next ? next.t - GAP_SECONDS : timeline.duration
    const wanted = event.captionMs ? start + event.captionMs / 1000 : until
    const end = Math.min(
      Math.max(wanted, start + MIN_CUE_SECONDS),
      next ? until : timeline.duration,
    )
    return { start, end: Math.max(end, start + 0.04), text: event.caption.trim() }
  })
}

/** Shift every cue, for the seconds an intro card adds in front. */
export function shiftCues(cues: Cue[], seconds: number): Cue[] {
  return cues.map((cue) => ({ ...cue, start: cue.start + seconds, end: cue.end + seconds }))
}

function clock(seconds: number, separator: ',' | '.'): string {
  const ms = Math.round(seconds * 1000)
  const h = Math.floor(ms / 3_600_000)
  const m = Math.floor((ms % 3_600_000) / 60_000)
  const s = Math.floor((ms % 60_000) / 1000)
  const pad = (n: number, width = 2) => String(n).padStart(width, '0')
  return `${pad(h)}:${pad(m)}:${pad(s)}${separator}${pad(ms % 1000, 3)}`
}

export function toSrt(cues: Cue[]): string {
  return cues
    .map((cue, i) => `${i + 1}\n${clock(cue.start, ',')} --> ${clock(cue.end, ',')}\n${cue.text}\n`)
    .join('\n')
}

export function toVtt(cues: Cue[]): string {
  const body = cues.map(
    (cue) => `${clock(cue.start, '.')} --> ${clock(cue.end, '.')}\n${cue.text}\n`,
  )
  return ['WEBVTT\n', ...body].join('\n')
}

/** A plain transcript: the text alternative WCAG 1.2.1 asks of a video with no audio. */
export function toTranscript(title: string, cues: Cue[], steps: string[]): string {
  const lines = [`# ${title}`, '', 'What the video shows, in order:', '']
  steps.forEach((step, i) => lines.push(`${i + 1}. ${step}`))
  if (cues.length) {
    lines.push('', 'Captions:', '')
    for (const cue of cues) lines.push(`- [${clock(cue.start, '.').slice(3, 8)}] ${cue.text}`)
  }
  return `${lines.join('\n')}\n`
}
