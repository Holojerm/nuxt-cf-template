// Runs the measurements in film-check.ts on a rendered film, and lays its frames
// out for the person or agent who judges it.

import { join } from 'node:path'

import { ffmpeg, probe } from './ffmpeg'
import { readMeasurements, type Measured } from './film-check'
import { timedShots, type Film, type Format } from './film-spec'

export function measure(file: string): Measured {
  const read = (...args: string[]) => ffmpeg(['-i', file, ...args, '-f', 'null', '-'], 'info')
  return readMeasurements(
    {
      sound: read('-vn', '-af', 'ebur128=peak=true'),
      picture: read('-an', '-vf', 'scale=640:-2,freezedetect=n=-66dB:d=1.5,blackdetect=d=0.1'),
      first: read('-an', '-frames:v', '1', '-vf', 'signalstats,metadata=print'),
    },
    probe(file),
  )
}

/** One frame every half second, in reading order. */
export function contactSheet(film: Film, format: Format, file: string, to: string): void {
  const columns = format === 'vertical' ? 10 : 6
  const rows = Math.ceil((film.seconds * 2) / columns)
  const width = format === 'vertical' ? 220 : 480
  ffmpeg([
    ...['-i', file, '-vf', `fps=2,scale=${width}:-2,tile=${columns}x${rows}:padding=6:color=gray`],
    ...['-frames:v', '1', to],
  ])
}

/** The middle of each shot at full size, where text and edges can be judged. */
export function shotFrames(film: Film, file: string, dir: string): void {
  for (const shot of timedShots(film)) {
    const at = shot.at + (shot.until - shot.at) * 0.7
    ffmpeg(['-ss', at.toFixed(2), '-i', file, '-frames:v', '1', join(dir, `${shot.id}.png`)])
  }
}
