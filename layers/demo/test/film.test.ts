// The pure halves of a launch film: the storyboard's rules, what the review
// reads out of ffmpeg's log, and the score. Capturing and rendering need a
// browser and ffmpeg (.claude/docs/films.md › Checking a change).

import { describe, expect, it } from 'vitest'

import starter from '../examples/film/film.json'
import { filmProblems, readMeasurements, type Measured } from '../scripts/lib/film-check'
import {
  boardProblems,
  boardTable,
  fillWords,
  parseFilm,
  readingSeconds,
  timedShots,
} from '../scripts/lib/film-spec'
import { SAMPLE_RATE, Score } from '../scripts/lib/synth'

const board = (shots: Record<string, unknown>[], extra: Record<string, unknown> = {}) =>
  parseFilm({
    title: 'Compare plans',
    remember: 'You choose.',
    seconds: 8,
    capture: { baseUrl: 'http://localhost:3000', steps: [{ goto: '/' }] },
    shots,
    ...extra,
  })
const open = { id: 'open', at: 0, words: 'One athlete', shows: 'Type' }
const end = { id: 'end', at: 4, words: 'You choose', shows: 'The mark', cause: 'The click' }

describe('film.json', () => {
  it('ships a starter with nothing to fix', () => {
    expect(boardProblems(parseFilm(starter))).toEqual([])
  })

  it('gives each shot the time until the next one', () => {
    expect(timedShots(board([open, end])).map((s) => s.until)).toEqual([4, 8])
  })

  it('refuses shots that cannot be laid on a timeline', () => {
    expect(() => board([{ ...open, at: 1 }, end])).toThrow(/starts at 0/)
    expect(() => board([open, { ...end, id: 'open' }])).toThrow(/used twice/)
    expect(() => board([open, { ...end, at: 9 }])).toThrow(/ends before/)
    expect(() => board([open, end], { loop: { from: 3, to: 2 } })).toThrow(/loop/)
    expect(() => board([open, end], { music: { file: 'a.mp3', license: '' } })).toThrow(/license/)
  })

  it('shows what the page said, and never a value nothing read', () => {
    expect(fillWords('{total} days differ', { total: '24 of 28' })).toBe('24 of 28 days differ')
    expect(() => fillWords('{total} days differ', {})).toThrow(/total/)
  })

  it('finds lines too long to read, empty words, missing causes and shots off the beat', () => {
    const film = board([
      { ...open, words: 'Introducing a seamless way to plan every single week of training' },
      { id: 'mid', at: 2.1, shows: 'A card' },
      { ...end, at: 6.5 },
    ])
    const problems = boardProblems(film).join('\n')
    expect(problems).toMatch(/open: 11 words need 4\.2 s and get 2\.1 s/)
    expect(problems).toMatch(/over seven words/)
    expect(problems).toMatch(/"Introducing" says nothing/)
    expect(problems).toMatch(/mid: starts off the beat/)
    expect(problems).toMatch(/mid: say what causes it/)
    expect(problems).toMatch(/end: the end card needs 2\.5 s/)
  })

  it('counts the words a viewer sees, not the placeholder', () => {
    const film = board([
      { ...open, words: '{total}', at: 0 },
      { ...end, at: 1 },
    ])
    expect(boardProblems(film)).toEqual(['end: 7.0 s'].slice(1))
    expect(boardProblems(film, { total: 'twenty four of twenty eight' })[0]).toMatch(/5 words/)
    expect(boardTable(film, { total: '24 of 28' })).toContain('| 0–1 s | 24 of 28 |')
  })
})

describe('film review', () => {
  const good: Measured = {
    ...{ width: 1920, height: 1080, seconds: 8, loudness: -14.1, peak: -1.5 },
    ...{ still: [], black: false, firstFrameRange: 180 },
  }

  it('reads ffmpeg’s log, with a freeze that runs to the end', () => {
    const log = {
      sound:
        '  Integrated loudness:\n    I:         -14.1 LUFS\n  True peak:\n    Peak:       -1.5 dBFS',
      picture: 'freeze_start: 1\nfreeze_duration: 2\nfreeze_end: 3\nfreeze_start: 6.5',
      first: 'lavfi.signalstats.YMIN=30\nlavfi.signalstats.YMAX=210',
    }
    expect(readMeasurements(log, good)).toEqual({
      ...good,
      still: [
        { from: 1, to: 3 },
        { from: 6.5, to: 8 },
      ],
    })
  })

  it('passes a good film and names what is wrong with a bad one', () => {
    const film = board([open, end])
    expect(filmProblems(film, 'landscape', good)).toEqual([])
    const bad = { ...good, loudness: -22, peak: 0, black: true, firstFrameRange: 0 }
    expect(filmProblems(film, 'vertical', bad)).toHaveLength(5)
  })

  it('lets a line rest while it is read and the end card hold, and nothing else', () => {
    const film = board([open, end])
    const still = (from: number, to: number) =>
      filmProblems(film, 'landscape', { ...good, still: [{ from, to }] })
    expect(still(0.5, 2.4)).toEqual([])
    expect(still(0.5, 3.5)).toEqual(['nothing moves from 0.5 to 3.5 s'])
    expect(still(4.5, 8)).toEqual([])
    expect(readingSeconds('one two three')).toBeCloseTo(1.5)
  })
})

describe('score', () => {
  it('writes a stereo WAV of the right length that never clips, the same way twice', () => {
    const play = () =>
      new Score(2).kick(0).hat(0.25).rim(0.5).bass(0.5, 33).chord(1, [57, 60, 64]).whip(1.2).toWav()
    const wav = play()
    expect(wav).toHaveLength(44 + 2 * SAMPLE_RATE * 4)
    expect(new TextDecoder().decode(wav.slice(0, 4))).toBe('RIFF')
    const samples = new Int16Array(wav.buffer, 44)
    let peak = 0
    for (const sample of samples) peak = Math.max(peak, Math.abs(sample))
    expect(peak).toBeGreaterThan(20_000)
    expect(peak).toBeLessThanOrEqual(30_001)
    expect(play()).toEqual(wav)
  })
})
