// A film: one folder in the app's `films/` for one launch. `film.json` is the
// storyboard, and everything else reads it: the capture takes its pieces of
// interface, the page its words, the score its cues, the review its timings.
// That is why the words live here and not in the markup: the reading-time check
// measures what the viewer is really asked to read.
//
// Pure: no fs, so the workerd test pool can import it.

import { z } from 'zod'

import { ASSET_NAME, SpecSchema, StepSchema } from './spec'

export const FORMATS = {
  landscape: { width: 1920, height: 1080 },
  vertical: { width: 1080, height: 1920 },
} as const
export type Format = keyof typeof FORMATS

const name = z.string().regex(ASSET_NAME, 'lowercase words joined by hyphens')
const seconds = z.number().nonnegative()

const CaptureStepSchema = z.union([
  // A sharp cut-out of one element, as the app draws it. `marks` are parts of it
  // the film will point at or press: their boxes are saved relative to the piece.
  z
    .object({
      piece: z
        .object({
          name,
          selector: z.string().min(1),
          marks: z.record(name, z.string().min(1)).default({}),
        })
        .strict(),
    })
    .strict(),
  // Something the film quotes, such as a total: read from the page, never typed in.
  // `match` keeps the part of the text a pattern finds.
  z
    .object({
      read: z
        .object({ name, selector: z.string().min(1), match: z.string().min(1).optional() })
        .strict(),
    })
    .strict(),
  // Another screen size from here on, such as a phone's for the vertical cut.
  z.object({ viewport: SpecSchema.shape.viewport.unwrap() }).strict(),
  // For the capture only: hide a sticky header that would cover a piece.
  z.object({ css: z.string().min(1) }).strict(),
  StepSchema,
])

const ShotSchema = z
  .object({
    id: name,
    at: seconds,
    // On screen, exactly. A line break starts a new line. `{total}` is a value
    // the capture read from the page.
    words: z.string().max(160).optional(),
    // What the viewer sees, and what makes this shot follow from the last one.
    shows: z.string().min(1),
    cause: z.string().min(1).optional(),
  })
  .strict()

export const FilmSchema = z
  .object({
    title: z.string().min(1).max(120),
    // The one thing a viewer should remember, in their words.
    remember: z.string().min(1),
    // The day the owner approved this storyboard. `film kit` refuses without it.
    approved: z.iso.date().optional(),
    seconds: z.number().min(5).max(90),
    bpm: z.number().min(60).max(180).default(120),
    formats: z
      .array(z.enum(['landscape', 'vertical']))
      .min(1)
      .default(['landscape', 'vertical']),
    shots: z.array(ShotSchema).min(2),
    capture: z
      .object({
        baseUrl: z.url(),
        auth: SpecSchema.shape.auth,
        viewport: SpecSchema.shape.viewport,
        colorScheme: SpecSchema.shape.colorScheme,
        steps: z.array(CaptureStepSchema).min(1),
      })
      .strict(),
    // Left out, `score.ts` writes the music. A bought track says what allows its use.
    music: z
      .object({ file: z.string().min(1), license: z.string().min(10) })
      .strict()
      .optional(),
    poster: seconds.optional(),
    // A silent piece for the site, looping.
    loop: z.object({ from: seconds, to: seconds }).strict().optional(),
    disclosure: z
      .string()
      .max(200)
      .default('Made from the real interface, with demo data. The animation and music were added.'),
  })
  .strict()
export type Film = z.infer<typeof FilmSchema>
export type CaptureStep = Film['capture']['steps'][number]
export type TimedShot = Film['shots'][number] & { until: number }

export function parseFilm(input: unknown): Film {
  const result = FilmSchema.safeParse(input)
  if (!result.success)
    throw new Error(
      `Invalid film.json:\n${result.error.issues.map((i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`).join('\n')}`,
    )
  const film = result.data
  const fail = (message: string) => {
    throw new Error(`Invalid film.json:\n  ${message}`)
  }
  const unique = (what: string, names: string[]) => {
    const twice = names.find((n, i) => names.indexOf(n) !== i)
    if (twice) fail(`${what}: "${twice}" is used twice`)
  }
  unique(
    'shots',
    film.shots.map((s) => s.id),
  )
  unique(
    'capture.steps',
    film.capture.steps.flatMap((s) =>
      'piece' in s ? [s.piece.name] : 'read' in s ? [s.read.name] : [],
    ),
  )
  if (film.shots[0]!.at !== 0) fail('shots.0.at: the first shot starts at 0')
  film.shots.forEach((shot, i) => {
    const next = film.shots[i + 1]?.at ?? film.seconds
    if (next <= shot.at) fail(`shots.${i}: "${shot.id}" ends before it starts`)
  })
  if (film.loop && (film.loop.to <= film.loop.from || film.loop.to > film.seconds))
    fail('loop: "to" comes after "from" and inside the film')
  if (film.poster !== undefined && film.poster >= film.seconds) fail('poster: outside the film')
  return film
}

export const timedShots = (film: Film): TimedShot[] =>
  film.shots.map((shot, i) => ({ ...shot, until: film.shots[i + 1]?.at ?? film.seconds }))

/** `{total} days differ` with the values the capture read. */
export function fillWords(words: string, reads: Record<string, string>): string {
  return words.replace(/\{([a-z0-9-]+)\}/g, (_, key: string) => {
    if (reads[key] === undefined)
      throw new Error(`"{${key}}" is in the storyboard, but the capture read nothing by that name`)
    return reads[key]
  })
}

const countWords = (text: string) => text.split(/\s+/).filter(Boolean).length
/** How long a line has to stay up to be read once: three words a second, and a moment to find it. */
export const readingSeconds = (words: string) => countWords(words) / 3 + 0.5

const EMPTY_WORDS =
  /\b(unlock|seamless(ly)?|supercharge|game.?changer|revolutioni[sz]e|effortless(ly)?|next.level|elevate|introducing|meet)\b/i

/** What a storyboard gets wrong before anything is drawn. Rules: .claude/docs/films.md. */
export function boardProblems(film: Film, reads: Record<string, string> = {}): string[] {
  const problems: string[] = []
  const shots = timedShots(film)
  const beat = 60 / film.bpm
  shots.forEach((shot, i) => {
    const length = shot.until - shot.at
    const last = i === shots.length - 1
    const words = shot.words?.replace(/\{([a-z0-9-]+)\}/g, (all, key: string) => reads[key] ?? all)
    if (words) {
      const need = readingSeconds(words)
      if (need > length + 0.01)
        problems.push(
          `${shot.id}: ${countWords(words)} words need ${need.toFixed(1)} s and get ${length.toFixed(1)} s`,
        )
      const long = words.split('\n').find((line) => countWords(line) > 7)
      if (long) problems.push(`${shot.id}: "${long}" is over seven words on one line`)
      const empty = words.match(EMPTY_WORDS)?.[0]
      if (empty) problems.push(`${shot.id}: "${empty}" says nothing: name what the product does`)
    }
    const beats = shot.at / (beat / 2)
    if (Math.abs(beats - Math.round(beats)) > 0.02)
      problems.push(`${shot.id}: starts off the beat (${beat / 2} s steps at ${film.bpm} BPM)`)
    if (!last && length > 5)
      problems.push(`${shot.id}: ${length.toFixed(1)} s without a change: split it or cut it`)
    if (last && length < 2.5)
      problems.push(`${shot.id}: the end card needs 2.5 s and gets ${length.toFixed(1)} s`)
    if (i > 0 && !shot.cause)
      problems.push(`${shot.id}: say what causes it ("cause"), or it is only a cut`)
  })
  if (film.seconds > 45)
    problems.push(
      `${film.seconds} s is long for a launch film: 15 to 40 s, unless it tells a story`,
    )
  return problems
}

/** The storyboard as a table, for the person approving it. */
export function boardTable(film: Film, reads: Record<string, string> = {}): string {
  const cell = (text = '') => text.replaceAll('\n', ' / ').replaceAll('|', '\\|')
  const words = (text = '') =>
    cell(text.replace(/\{([a-z0-9-]+)\}/g, (all, key: string) => reads[key] ?? all))
  return [
    `**${film.title}** · ${film.seconds} s · ${film.formats.join(' and ')}`,
    `To remember: ${film.remember}`,
    '',
    '| Time | On screen | Picture | Why it follows |',
    '| --- | --- | --- | --- |',
    ...timedShots(film).map(
      (s) => `| ${s.at}–${s.until} s | ${words(s.words)} | ${cell(s.shows)} | ${cell(s.cause)} |`,
    ),
  ].join('\n')
}
