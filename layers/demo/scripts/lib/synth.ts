// The score, written in code: a small set of instruments a film's `score.ts`
// plays on the film's own cues. Original by construction, so there is nothing to
// license, and a hit lands on the frame it belongs to.
//
// Pure: no fs, so the workerd test pool can import it.

import type { TimedShot } from './film-spec'

export const SAMPLE_RATE = 48_000
const TAU = Math.PI * 2
const hz = (note: number) => 440 * 2 ** ((note - 69) / 12)

export type Cues = {
  seconds: number
  /** Seconds in one beat. */
  beat: number
  shots: (TimedShot & { index: number })[]
  /** When a shot starts. */
  at(id: string): number
}

export class Score {
  readonly left: Float32Array
  readonly right: Float32Array
  // Seeded, so the same score renders to the same file.
  private seed = 7

  constructor(readonly seconds: number) {
    this.left = new Float32Array(Math.ceil(seconds * SAMPLE_RATE))
    this.right = new Float32Array(this.left.length)
  }

  private noise(): number {
    this.seed = (this.seed * 16_807) % 2_147_483_647
    return this.seed / 1_073_741_823.5 - 1
  }

  /** Any sound: `wave` gets seconds since `t` and answers between -1 and 1. `pan` is -1 to 1. */
  add(t: number, length: number, wave: (x: number) => number, gain = 1, pan = 0): this {
    const start = Math.round(t * SAMPLE_RATE)
    for (let i = 0; i < length * SAMPLE_RATE; i++) {
      const at = start + i
      if (at < 0 || at >= this.left.length) continue
      const value = wave(i / SAMPLE_RATE) * gain
      this.left[at]! += value * (1 - Math.max(0, pan))
      this.right[at]! += value * (1 + Math.min(0, pan))
    }
    return this
  }

  kick(t: number, gain = 0.8): this {
    const wave = (x: number) =>
      Math.sin(TAU * (48 * x + 0.28 * (1 - Math.exp(-x * 32)) * 5)) * Math.exp(-x * 11)
    return this.add(t, 0.32, wave, gain)
  }

  rim(t: number, gain = 0.22): this {
    const wave = (x: number) => (Math.sin(TAU * 820 * x) + 0.6 * this.noise()) * Math.exp(-x * 60)
    return this.add(t, 0.09, wave, gain, 0.15)
  }

  hat(t: number, gain = 0.05): this {
    let before = 0
    const wave = (x: number) => {
      const now = this.noise()
      const edge = now - before
      before = now
      return edge * Math.exp(-x * 90)
    }
    return this.add(t, 0.05, wave, gain, -0.25)
  }

  bass(t: number, note: number, length = 0.42, gain = 0.3): this {
    const f = hz(note)
    const wave = (x: number) =>
      Math.tanh(1.6 * Math.sin(TAU * f * x)) *
      Math.min(1, x * 200) *
      Math.min(1, Math.max(0, length - x) * 30)
    return this.add(t, length, wave, gain)
  }

  /** A soft electric-piano note. Notes are MIDI numbers: 60 is middle C. */
  pluck(t: number, note: number, gain = 0.12, length = 1.2, pan = 0): this {
    const f = hz(note)
    const wave = (x: number) =>
      (Math.sin(TAU * f * x + 1.6 * Math.exp(-x * 7) * Math.sin(TAU * f * 2 * x)) +
        0.25 * Math.sin(TAU * f * 3 * x) * Math.exp(-x * 12)) *
      Math.exp(-x * 4.2) *
      Math.min(1, x * 400)
    return this.add(t, length, wave, gain, pan)
  }

  chord(t: number, notes: number[], gain = 0.09, length = 1.2): this {
    notes.forEach((note, i) =>
      this.pluck(t + i * 0.012, note, gain, length, (i - (notes.length - 1) / 2) / 5),
    )
    return this
  }

  /** Something lands. */
  thump(t: number, gain = 0.45): this {
    const wave = (x: number) =>
      Math.sin(TAU * (95 * x + 0.5 * (1 - Math.exp(-x * 40)))) * Math.exp(-x * 20) +
      0.12 * this.noise() * Math.exp(-x * 90)
    return this.add(t, 0.2, wave, gain)
  }

  /** The camera or a scene moves. Once or twice a film: a whoosh on every cut sounds generated. */
  whip(t: number, length = 0.3, gain = 0.3): this {
    let smooth = 0
    const wave = (x: number) => {
      const swell = Math.sin((Math.PI * x) / length) ** 2
      smooth += (0.08 + 0.3 * swell) * (this.noise() - smooth)
      return smooth * swell
    }
    return this.add(t, length, wave, gain)
  }

  click(t: number): this {
    this.add(t, 0.03, (x) => this.noise() * Math.exp(-x * 260), 0.5)
    return this.add(t + 0.07, 0.03, (x) => this.noise() * Math.exp(-x * 320), 0.28)
  }

  /** 16-bit stereo WAV, softly limited, with the end faded out. */
  toWav(): Uint8Array {
    const frames = this.left.length
    const view = new DataView(new ArrayBuffer(44 + frames * 4))
    const text = (at: number, value: string) =>
      [...value].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)))
    text(0, 'RIFF')
    view.setUint32(4, 36 + frames * 4, true)
    text(8, 'WAVEfmt ')
    view.setUint32(16, 16, true)
    view.setUint16(20, 1, true)
    view.setUint16(22, 2, true)
    view.setUint32(24, SAMPLE_RATE, true)
    view.setUint32(28, SAMPLE_RATE * 4, true)
    view.setUint16(32, 4, true)
    view.setUint16(34, 16, true)
    text(36, 'data')
    view.setUint32(40, frames * 4, true)
    let peak = 1e-6
    for (let i = 0; i < frames; i++)
      peak = Math.max(peak, Math.abs(this.left[i]!), Math.abs(this.right[i]!))
    const limit = (value: number) => Math.tanh((value / peak) * 1.7) / Math.tanh(1.7)
    for (let i = 0; i < frames; i++) {
      const fade = Math.min(1, (frames - i) / (0.6 * SAMPLE_RATE)) * 30_000
      view.setInt16(44 + i * 4, Math.round(limit(this.left[i]!) * fade), true)
      view.setInt16(46 + i * 4, Math.round(limit(this.right[i]!) * fade), true)
    }
    return new Uint8Array(view.buffer)
  }
}
