// The camera: zooms toward what the recording clicks and types into, from the
// target boxes record-browser.ts put in timeline.json. It moves the picture,
// never the clock.
//
// A path is a list of critically damped moves, each starting from wherever the
// last one had got to, speed included, so an interrupted move bends instead of
// jerking. Position is closed-form, so `cameraAt` (tests) and `cameraFilter`
// (ffmpeg) evaluate the same maths.
//
// Pure: no fs, so the workerd test pool can import it.

import type { Camera } from './spec'
import type { Rect, Timeline } from './timeline'

type Size = { width: number; height: number }
/** x, y and width as fractions of the viewport; height follows, so the aspect never changes. */
type View = [x: number, y: number, width: number]
export type Move = { start: number; omega: number; target: View; a: View; b: View }
export type CameraPath = { viewport: Size; moves: Move[] }

const FULL: View = [0, 0, 1]
// A critically damped move has 1% of its distance left when omega * t = 6.64.
const SETTLE = 6.64
// The target takes at most this share of the picture, so its context stays visible.
const FILL = 0.8
// Zooming in by less than this reads as a wobble, not a zoom.
const MIN_SCALE = 1.15
const MIN_MOVE_SECONDS = 0.5

const map3 = (f: (i: 0 | 1 | 2) => number): View => [f(0), f(1), f(2)]
const same = (a: View, b: View) => a.every((n, i) => Math.abs(n - b[i]!) < 1e-6)

function viewOf(box: Rect, viewport: Size, wanted: number): View {
  const scale = Math.min(
    wanted,
    (viewport.width * FILL) / Math.max(box.width, 1),
    (viewport.height * FILL) / Math.max(box.height, 1),
  )
  if (scale < MIN_SCALE) return FULL
  const size = 1 / scale
  const inside = (centre: number) => Math.min(Math.max(centre - size / 2, 0), 1 - size)
  return [
    inside((box.x + box.width / 2) / viewport.width),
    inside((box.y + box.height / 2) / viewport.height),
    size,
  ]
}

/** Whether the box is already in the picture with room around it. */
function shows(view: View, box: Rect, viewport: Size): boolean {
  const margin = view[2] * 0.08
  const left = box.x / viewport.width
  const top = box.y / viewport.height
  return (
    left >= view[0] + margin &&
    top >= view[1] + margin &&
    left + box.width / viewport.width <= view[0] + view[2] - margin &&
    top + box.height / viewport.height <= view[1] + view[2] - margin
  )
}

function stateAt(move: Move, t: number): { at: View; speed: View } {
  const u = t - move.start
  const decay = Math.exp(-move.omega * u)
  return {
    at: map3((i) => move.target[i] + (move.a[i] + move.b[i] * u) * decay),
    speed: map3((i) => (move.b[i] - move.omega * (move.a[i] + move.b[i] * u)) * decay),
  }
}

export function cameraPath(timeline: Timeline, camera: Camera): CameraPath {
  const viewport = timeline.viewport
  if (!viewport)
    throw new Error('This run was recorded without target positions: record it again for a camera')
  const pushIn = camera.inMs / 1000
  const pullOut = camera.outMs / 1000
  const moves: Move[] = []
  const go = (start: number, seconds: number, target: View) => {
    const last = moves.at(-1)
    if (same(last?.target ?? FULL, target)) return
    const from = last ? stateAt(last, start) : { at: FULL, speed: [0, 0, 0] as View }
    const omega = SETTLE / seconds
    const a = map3((i) => from.at[i] - target[i])
    moves.push({ start, omega, target, a, b: map3((i) => from.speed[i] + omega * a[i]) })
  }

  const events = timeline.events.toSorted((x, y) => x.t - y.t)
  const beats = events.flatMap((event) => (event.focus ? [event.focus] : []))
  // The page moves or changes under the camera: be wide for it.
  const wide = events.filter((event) => event.wide).map((event) => event.t)
  let previousEnd = 0

  beats.forEach((beat, i) => {
    const current = moves.at(-1)?.target ?? FULL
    let target = beat.zoom === false ? FULL : viewOf(beat.box, viewport, beat.zoom ?? camera.scale)
    if (beat.zoom === undefined && !same(current, FULL) && shows(current, beat.box, viewport))
      target = current
    const start = Math.max(previousEnd, beat.at - pushIn, 0)
    go(start, Math.min(pushIn, Math.max(beat.at - start, MIN_MOVE_SECONDS)), target)
    previousEnd = beat.until

    const leave = Math.min(
      beat.until + camera.holdMs / 1000,
      Math.max(beat.until, timeline.duration - pullOut),
      ...wide.filter((t) => t >= beat.until),
    )
    // Stay in when there is no time to leave and come back.
    const next = beats[i + 1]
    if (next && next.at - pushIn < leave + pullOut) return
    go(leave, pullOut, FULL)
    previousEnd = leave
  })
  return { viewport, moves }
}

/** The part of the viewport in the picture at `t` seconds, in CSS pixels. */
export function cameraAt(path: CameraPath, t: number): Rect {
  const move = path.moves.findLast((m) => m.start <= t)
  const view = move ? stateAt(move, t).at : FULL
  const size = Math.min(view[2], 1)
  const inside = (n: number) => Math.min(Math.max(n, 0), 1 - size)
  return {
    x: inside(view[0]) * path.viewport.width,
    y: inside(view[1]) * path.viewport.height,
    width: size * path.viewport.width,
    height: size * path.viewport.height,
  }
}

/**
 * The same path as an ffmpeg filter, or '' when the camera never moves.
 * `perspective` rather than `zoompan` or `crop`: those round to whole pixels,
 * which shakes on the slow end of a move, and this samples at 1/256 pixel.
 * It keeps the input's size, so the later downscale to the preset does the
 * antialiasing.
 */
export function cameraFilter(path: CameraPath, fps: number): string {
  if (!path.moves.length) return ''
  const n = (value: number) => value.toFixed(7)
  const track = (i: 0 | 1 | 2) =>
    [
      `${FULL[i]}*lt(ld(0),${n(path.moves[0]!.start)})`,
      ...path.moves.map((move, k) => {
        const next = path.moves[k + 1]
        const u = `(ld(0)-${n(move.start)})`
        const during = `gte(ld(0),${n(move.start)})${next ? `*lt(ld(0),${n(next.start)})` : ''}`
        return `${during}*(${n(move.target[i])}+(${n(move.a[i])}+(${n(move.b[i])})*${u})*exp(-${n(move.omega)}*${u}))`
      }),
    ].join('+')
  // `in` counts frames from 1.
  const setup = `st(0,(in-1)/${fps});st(1,min(1,${track(2)}))`
  const start = (i: 0 | 1) => `clip(${track(i)},0,1-ld(1))`
  const left = `'${setup};W*${start(0)}'`
  const right = `'${setup};W*(ld(1)+${start(0)})'`
  const top = `'${setup};H*${start(1)}'`
  const bottom = `'${setup};H*(ld(1)+${start(1)})'`
  return (
    `perspective=x0=${left}:y0=${top}:x1=${right}:y1=${top}:x2=${left}:y2=${bottom}:x3=${right}:y3=${bottom}` +
    ':interpolation=cubic:sense=source:eval=frame'
  )
}
