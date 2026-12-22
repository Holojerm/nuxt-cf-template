// The moves a film is built from, run in the page HyperFrames renders. A film's
// `scene.ts` gets one of these and says what happens when; the numbers that make
// a move look right live here. `film-build.ts` bundles it.
//
// Every move belongs to one timeline that is sought frame by frame, so nothing
// here may read a clock, a random number or the layout after load.

import type { Capture } from './film-capture'
import type { Format, TimedShot } from './film-spec'
import type { Rect } from './timeline'

type Vars = Record<string, unknown>
export type Target = string | Element | Element[]

/** The part of GSAP's timeline the moves use. GSAP itself comes inside HyperFrames. */
export type Timeline = {
  set(target: Target, vars: Vars, at?: number): Timeline
  to(target: Target, vars: Vars, at?: number): Timeline
  fromTo(target: Target, from: Vars, to: Vars, at?: number): Timeline
}

export type FilmData = {
  shots: TimedShot[]
  pieces: Capture['pieces']
  format: Format
  width: number
  height: number
  seconds: number
  bpm: number
}

const one = (target: string): HTMLElement => {
  const element = document.querySelector<HTMLElement>(target)
  if (!element) throw new Error(`Nothing in scene.html matches "${target}"`)
  return element
}

export class FilmMoves {
  readonly vertical: boolean
  readonly beat: number

  constructor(
    readonly timeline: Timeline,
    readonly data: FilmData,
  ) {
    this.vertical = data.format === 'vertical'
    this.beat = 60 / data.bpm
    // A section is on screen for the shots it names, from the first to the last.
    for (const section of document.querySelectorAll<HTMLElement>('[data-shot]')) {
      const shots = section.dataset.shot!.split(' ').map((id) => this.shot(id))
      const from = Math.min(...shots.map((s) => s.at))
      const until = Math.max(...shots.map((s) => s.until))
      if (from > 0) timeline.set(section, { visibility: 'hidden' }, 0)
      timeline.set(section, { visibility: 'visible' }, from)
      if (until < data.seconds) timeline.set(section, { visibility: 'hidden' }, until)
    }
  }

  shot(id: string): TimedShot {
    const shot = this.data.shots.find((s) => s.id === id)
    if (!shot) throw new Error(`No shot "${id}" in film.json`)
    return shot
  }

  /** When a shot starts, plus an offset in seconds. */
  at(id: string, offset = 0): number {
    return this.shot(id).at + offset
  }

  /** A shot's words come up from behind their own baseline, a line at a time, then stay still. */
  words(id: string, offset = 0, gap = 0.12): this {
    // Matched by hand: HyperFrames cannot read a selector with a variable in it.
    const lines = [...document.querySelectorAll<HTMLElement>('[data-words] .line > span')].filter(
      (line) => line.closest<HTMLElement>('[data-words]')!.dataset.words === id,
    )
    if (!lines.length) throw new Error(`No element with data-words="${id}" in scene.html`)
    lines.forEach((line, i) =>
      this.timeline.fromTo(
        line,
        { yPercent: 115 },
        { yPercent: 0, duration: 0.45, ease: 'expo.out' },
        this.at(id, offset + i * gap),
      ),
    )
    return this
  }

  /** Something lands on the beat: it is moving before `t` and at rest just after it. Unseen until then. */
  land(target: Target, from: { x?: number; y?: number; rotation?: number }, t: number): this {
    const to = Object.fromEntries(Object.keys(from).map((key) => [key, 0]))
    this.timeline.fromTo(target, { autoAlpha: 0 }, { autoAlpha: 1, duration: 0.01 }, t - 0.12)
    this.timeline.fromTo(target, from, { ...to, duration: 0.42, ease: 'expo.out' }, t - 0.12)
    return this
  }

  /** Something leaves, speeding up, and is gone: the camera cannot find it again. */
  leave(target: Target, to: { x?: number; y?: number; rotation?: number }, t: number): this {
    this.timeline.to(target, { ...to, duration: 0.42, ease: 'power3.in' }, t - 0.3)
    this.timeline.set(target, { autoAlpha: 0 }, t + 0.12)
    return this
  }

  /**
   * The camera: move `world` so that `box`, in the world's own pixels, sits in
   * the middle of the frame and fills `fill` of it.
   */
  camera(world: string, box: Rect, t: number, { fill = 0.86, seconds = 0.5 } = {}): this {
    const { width, height } = this.data
    const scale = Math.min((width * fill) / box.width, (height * fill) / box.height)
    this.timeline.to(
      world,
      {
        scale,
        x: width / 2 - (box.x + box.width / 2) * scale,
        y: height / 2 - (box.y + box.height / 2) * scale,
        transformOrigin: '0 0',
        duration: seconds,
        ease: 'power3.inOut',
      },
      t,
    )
    return this
  }

  /** Back to the whole frame. */
  wide(world: string, t: number, seconds = 0.6): this {
    const home = { scale: 1, x: 0, y: 0, transformOrigin: '0 0' }
    this.timeline.to(world, { ...home, duration: seconds, ease: 'power3.inOut' }, t)
    return this
  }

  /** Where a marked part of a piece is, in the pixels of the element that holds it. */
  mark(piece: string, mark: string, drawn: { x: number; y: number; width: number }): Rect {
    const source = this.data.pieces[piece]
    const box = source?.marks[mark]
    if (!source || !box) throw new Error(`The capture has no "${mark}" in "${piece}"`)
    const k = drawn.width / source.width
    return {
      x: drawn.x + box.x * k,
      y: drawn.y + box.y * k,
      width: box.width * k,
      height: box.height * k,
    }
  }

  /** A stroke drawn under the thing the viewer should look at. `pen` is an empty element. */
  underline(pen: string, box: Rect, t: number, thickness = 7): this {
    Object.assign(one(pen).style, {
      position: 'absolute',
      left: `${box.x}px`,
      top: `${box.y + box.height + thickness * 0.3}px`,
      width: `${box.width}px`,
      height: `${thickness}px`,
      borderRadius: `${thickness}px`,
      transformOrigin: '0 50%',
    })
    this.timeline.fromTo(pen, { scaleX: 0 }, { scaleX: 1, duration: 0.35, ease: 'power2.out' }, t)
    return this
  }

  /** The cursor comes in from the lower right and presses `box` at `t`. */
  press(cursor: string, box: Rect, t: number): this {
    const { width, height } = this.data
    // Low and to the right, so the button's own word stays readable.
    const spot = { x: box.x + box.width * 0.82, y: box.y + box.height * 0.68 }
    this.timeline.fromTo(
      cursor,
      { x: width * 0.94, y: height * 1.05 },
      { ...spot, duration: 0.85, ease: 'power3.inOut' },
      t - 1,
    )
    this.timeline.to(cursor, { scale: 0.86, duration: 0.08, transformOrigin: '15% 10%' }, t - 0.04)
    this.timeline.to(cursor, { scale: 1, duration: 0.08 }, t + 0.04)
    return this
  }

  /**
   * The pressed button grows until it is the next scene's ground: the click is
   * what causes the cut. `fill` is an empty element in the button's color, and
   * the next shot starts 0.5 s after `t`.
   */
  flood(fill: string, box: Rect, t: number): this {
    const { width, height } = this.data
    Object.assign(one(fill).style, { position: 'absolute', left: '0', top: '0' })
    this.timeline.set(
      fill,
      { x: box.x, y: box.y, width: box.width, height: box.height, autoAlpha: 0 },
      0,
    )
    this.timeline.set(fill, { autoAlpha: 1 }, t + 0.06)
    this.timeline.to(
      fill,
      {
        x: -40,
        y: -40,
        width: width + 80,
        height: height + 80,
        borderRadius: 0,
        duration: 0.42,
        ease: 'power4.inOut',
      },
      t + 0.06,
    )
    return this
  }
}

/** What a film's `scene.ts` exports as its default. */
export type Scene = (film: FilmMoves) => void
