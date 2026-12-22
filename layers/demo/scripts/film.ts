// Launch films — run from the app's root with `bun layers/demo/scripts/film.ts`.
// Docs: .claude/docs/films.md. Command: /launch-film.
//
//   film new <name>                     copy the starter film to films/<name>/
//   film board <name>                   check the storyboard and print it for approval
//   film capture <name>                 cut the real interface out of the running app
//   film draft <name> [--format f]      build and render fast, then review
//   film review <name> [--format f]     measure the last render and lay out its frames
//   film kit <name>                     final renders, poster, loop, transcript; needs approval
//
// Work goes to .demo/films/<name>/ (gitignored). Nothing here uploads or posts.

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { ffmpeg, probe } from './lib/ffmpeg'
import { buildFilm, hyperframes, renderFilm } from './lib/film-build'
import { captureFilm, type Capture } from './lib/film-capture'
import { filmProblems } from './lib/film-check'
import { contactSheet, measure, shotFrames } from './lib/film-review'
import {
  boardProblems,
  boardTable,
  fillWords,
  FORMATS,
  parseFilm,
  timedShots,
  type Film,
  type Format,
} from './lib/film-spec'
import type { RunInfo } from './lib/publish'
import { ASSET_NAME } from './lib/spec'
import { toVtt } from './lib/timeline'

const ROOT = process.cwd()
const [command, name, ...rest] = process.argv.slice(2)
const EXAMPLE = fileURLToPath(new URL('../examples/film', import.meta.url))

const flag = (key: string) => {
  const i = rest.indexOf(`--${key}`)
  return i === -1 ? undefined : rest[i + 1]
}

function open() {
  if (!name || !ASSET_NAME.test(name)) throw new Error(`film ${command} <name>`)
  const source = join(ROOT, 'films', name)
  const file = join(source, 'film.json')
  if (!existsSync(file)) throw new Error(`No films/${name}/film.json: run \`film new ${name}\``)
  const film = parseFilm(JSON.parse(readFileSync(file, 'utf8')))
  const work = join(ROOT, '.demo', 'films', name)
  return { film, source, work, assets: join(work, 'assets'), out: join(work, 'out') }
}

function readCapture(assets: string): Capture | undefined {
  const file = join(assets, 'capture.json')
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Capture) : undefined
}

function formatsOf(film: Film): Format[] {
  const wanted = flag('format')
  if (!wanted) return film.formats
  if (!(wanted in FORMATS)) throw new Error(`--format ${Object.keys(FORMATS).join('|')}`)
  return [wanted as Format]
}

function say(label: string, problems: string[]): boolean {
  console.info(`  ${label}: ${problems.length ? `${problems.length} to fix` : 'nothing to fix'}`)
  for (const problem of problems) console.warn(`    ✗ ${problem}`)
  return problems.length === 0
}

function review(film: Film, format: Format, file: string, out: string): boolean {
  const frames = join(out, `${format}-frames`)
  rmSync(frames, { recursive: true, force: true })
  mkdirSync(frames, { recursive: true })
  const measured = measure(file)
  contactSheet(film, format, file, join(out, `${format}-sheet.png`))
  shotFrames(film, file, frames)
  writeFileSync(join(out, `${format}.json`), `${JSON.stringify(measured, null, 2)}\n`)
  return say(
    `${format}, ${measured.seconds.toFixed(1)} s, ${measured.loudness} LUFS`,
    filmProblems(film, format, measured),
  )
}

async function make(draft: boolean, into: string): Promise<boolean> {
  const { film, source, work, assets } = open()
  if (!existsSync(join(assets, 'capture.json')))
    throw new Error(`Nothing captured yet: run \`film capture ${name}\` against the running app`)
  let good = say('storyboard', boardProblems(film, readCapture(assets)?.reads))
  mkdirSync(into, { recursive: true })
  for (const format of formatsOf(film)) {
    const project = await buildFilm(film, format, { root: ROOT, source, work })
    hyperframes(ROOT, ['lint', project])
    const file = join(into, `${format}.mp4`)
    renderFilm(ROOT, project, file, draft)
    good = review(film, format, file, join(work, 'review')) && good
  }
  console.info(`\nWatch it: ${into}\nFrames:   ${join(work, 'review')}`)
  return good
}

async function kit(): Promise<boolean> {
  const { film, source, work, assets } = open()
  if (!film.approved)
    throw new Error(
      'The owner has not approved this storyboard. Show them `film board` and the draft; when they say yes, put that day in film.json as "approved".',
    )
  // The shape `demo publish` reads, so a film goes on the site the way a clip does.
  const dir = join(work, 'kit')
  const out = join(dir, 'out')
  rmSync(dir, { recursive: true, force: true })
  if (!(await make(false, out))) return false

  const capture = readCapture(assets)!
  const run: RunInfo = { spec: `films/${name}/film.json`, recordedAt: capture.takenAt }
  writeFileSync(join(dir, 'run.json'), `${JSON.stringify(run, null, 2)}\n`)
  const shots = timedShots(film)
  const spoken = shots.flatMap((shot) =>
    shot.words
      ? [{ start: shot.at, end: shot.until, text: fillWords(shot.words, capture.reads) }]
      : [],
  )
  writeFileSync(join(out, 'captions.vtt'), toVtt(spoken))
  writeFileSync(
    join(out, 'transcript.md'),
    [
      `# ${film.title}`,
      ...shots.map((s) =>
        [s.words && `**${fillWords(s.words, capture.reads).replaceAll('\n', ' ')}**`, `${s.shows}.`]
          .filter(Boolean)
          .join(' '),
      ),
      `${film.disclosure}\n`,
    ].join('\n\n'),
  )
  const master = join(out, `${film.formats[0]}.mp4`)
  const poster = String(film.poster ?? 0)
  ffmpeg(['-ss', poster, '-i', master, '-frames:v', '1', join(out, 'poster.png')])
  if (film.loop) {
    const { from, to } = film.loop
    ffmpeg([
      ...['-ss', String(from), '-to', String(to), '-i', master, '-an', '-c:v', 'libx264'],
      ...['-vf', 'fps=30,scale=1280:-2', '-crf', '24', '-pix_fmt', 'yuv420p'],
      ...['-movflags', '+faststart', join(out, 'loop.mp4')],
    ])
  }
  const post = join(source, 'post.md')
  if (existsSync(post)) cpSync(post, join(out, 'post.md'))
  else console.warn('  No post.md: write the post that goes with the film')
  console.info(`\nThe kit is in ${out}`)
  for (const format of film.formats) {
    const p = probe(join(out, `${format}.mp4`))
    console.info(`  ${format}.mp4  ${p.width}x${p.height}  ${(p.bytes / 1e6).toFixed(1)} MB`)
  }
  return true
}

async function main(): Promise<void> {
  switch (command) {
    case 'new': {
      if (!name || !ASSET_NAME.test(name))
        throw new Error('film new <name>: lowercase-with-hyphens')
      const to = join(ROOT, 'films', name)
      if (existsSync(to)) throw new Error(`films/${name} exists`)
      cpSync(EXAMPLE, to, { recursive: true })
      console.info(`films/${name}/ is the starter film. Write brief.md first, then film.json.`)
      return
    }
    case 'board': {
      const { film, assets } = open()
      const reads = readCapture(assets)?.reads
      console.info(`\n${boardTable(film, reads)}\n`)
      if (!say('storyboard', boardProblems(film, reads))) process.exitCode = 1
      return
    }
    case 'capture': {
      const { film, assets } = open()
      await captureFilm(film, ROOT, assets)
      console.info(`\nLook at every piece before animating it: ${assets}`)
      return
    }
    case 'draft':
      if (!(await make(true, open().out))) process.exitCode = 1
      return
    case 'review': {
      const { film, work, out } = open()
      for (const format of formatsOf(film))
        if (!review(film, format, join(out, `${format}.mp4`), join(work, 'review')))
          process.exitCode = 1
      return
    }
    case 'kit':
      if (!(await kit())) process.exitCode = 1
      return
    default:
      console.info(
        readFileSync(new URL(import.meta.url), 'utf8')
          .split('\n')
          .slice(0, 12)
          .join('\n'),
      )
      if (command) process.exitCode = 1
  }
}

main().catch((error: unknown) => {
  console.error(`\nfilm: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
