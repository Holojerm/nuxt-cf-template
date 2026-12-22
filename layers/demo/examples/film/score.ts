// The music, on the storyboard's cues: quiet under the first line, a groove while the cards land,
// one bar with nothing but the answer in it, and a held chord to end on.

import type { Cues, Score } from '#layers/demo/scripts/lib/synth'

const CHORDS = [
  [57, 60, 64, 67],
  [53, 57, 60, 64],
  [48, 55, 60, 64],
  [55, 59, 62, 69],
]
const ROOTS = [33, 29, 36, 31]

export default function score(s: Score, { beat, at }: Cues): void {
  const bar = 4 * beat
  s.chord(0, CHORDS[0]!, 0.09)
    .chord(3 * beat, CHORDS[0]!, 0.07)
    .kick(0)
    .kick(2 * beat)

  for (let t = at('pile'), n = 0; t < at('done'); t += beat, n++) {
    const which = Math.floor((n * beat) / bar) % 4
    s.kick(t, n % 2 ? 0.55 : 0.8)
      .hat(t + beat / 2)
      .bass(t, ROOTS[which]!)
    if (n % 2) s.rim(t)
    if (n % 4 === 0) s.chord(t, CHORDS[which]!).chord(t + 1.5 * beat, CHORDS[which]!, 0.07)
    if (n < 6) s.thump(t)
  }
  s.whip(at('read'), 0.4)

  s.kick(at('done')).bass(at('done'), ROOTS[1]!, 1.6).chord(at('done'), CHORDS[1]!, 0.1, 2)

  const press = at('press')
  s.kick(press)
    .kick(press + beat)
    .kick(press + 2 * beat)
    .bass(press, ROOTS[3]!, 1.2)
  s.click(press + 3 * beat).whip(press + 3 * beat, 0.45)

  const end = at('end')
  s.kick(end).bass(end, ROOTS[0]!, 2.4, 0.22)
  ;[45, 57, 60, 64, 67, 72].forEach((note, i) =>
    s.pluck(end + i * 0.05, note, 0.15, 3.4, (i - 2.5) / 6),
  )
}
