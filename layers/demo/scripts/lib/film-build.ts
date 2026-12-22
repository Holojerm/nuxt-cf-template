// Puts a film together: scene.html with the storyboard's words and the captured
// pieces filled in, scene.ts bundled, the score, and the app's own fonts and
// colors. The result is one HyperFrames project per format, in .demo/films/.

import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { chromium } from '@playwright/test'

import { ffmpeg } from './ffmpeg'
import type { Capture } from './film-capture'
import type { FilmData } from './film-moves'
import { fillWords, FORMATS, timedShots, type Film, type Format } from './film-spec'
import { Score, type Cues } from './synth'

// These scripts run in Bun, but the app's type check has no Bun types: the three things used here.
type HtmlElement = {
  getAttribute(name: string): string | null
  setAttribute(name: string, value: string): void
  setInnerContent(content: string, options?: { html: boolean }): void
}
declare const HTMLRewriter: new () => {
  on(
    selector: string,
    handler: { element(element: HtmlElement): void },
  ): InstanceType<typeof HTMLRewriter>
  transform(html: string): string
}
declare const Bun: {
  Glob: new (pattern: string) => {
    scanSync(options: { cwd: string; absolute: boolean }): Iterable<string>
  }
  build(options: {
    entrypoints: string[]
    target: 'browser'
    format: 'iife'
  }): Promise<{ success: boolean; logs: unknown[]; outputs: { text(): Promise<string> }[] }>
}

const escape = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;')

const BASE_CSS = `
* { margin: 0; box-sizing: border-box; }
#root { position: relative; overflow: hidden; }
#root section { position: absolute; inset: 0; overflow: hidden; }
:where(#root) img { display: block; }
.line { display: block; overflow: hidden; padding: 0.1em 0.06em 0.22em; margin: -0.1em -0.06em -0.22em; white-space: nowrap; }
.line > span { display: inline-block; }
`

/**
 * Playwright's headless shell, which is here already. Not its full Chromium: that
 * one draws a window, so it renders ten times slower and leaves a white strip
 * where the window's edge is. Without the shell, HyperFrames downloads its own.
 */
function headlessShell(): string | undefined {
  const [, cache, build] = chromium.executablePath().match(/^(.*)[/\\]chromium-(\d+)[/\\]/) ?? []
  if (!cache) return undefined
  const found = new Bun.Glob(`chromium_headless_shell-${build}/*/*headless*shell*`)
  return [...found.scanSync({ cwd: cache, absolute: true })][0]
}

/** Everything a HyperFrames process may not do on its own. */
export function hyperframesEnv(root: string): NodeJS.ProcessEnv {
  const shell = headlessShell()
  return {
    ...process.env,
    HYPERFRAMES_NO_TELEMETRY: '1',
    DO_NOT_TRACK: '1',
    HYPERFRAMES_NO_UPDATE_CHECK: '1',
    HYPERFRAMES_NO_AUTO_INSTALL: '1',
    HYPERFRAMES_SKIP_SKILLS: '1',
    // Its settings and history stay in this checkout, not in the home folder.
    HYPERFRAMES_CONFIG_DIR: join(root, '.demo', 'hyperframes'),
    ...(shell ? { HYPERFRAMES_BROWSER_PATH: shell } : {}),
  }
}

export function hyperframes(root: string, args: string[]): string {
  mkdirSync(join(root, '.demo', 'hyperframes'), { recursive: true })
  const cli = join(root, 'node_modules/hyperframes/bin/hyperframes.mjs')
  if (!existsSync(cli)) throw new Error('HyperFrames is not installed: bun add -d -E hyperframes')
  const out = spawnSync('node', [cli, ...args], {
    encoding: 'utf8',
    env: hyperframesEnv(root),
    maxBuffer: 64 * 1024 * 1024,
  })
  const log = `${out.stdout ?? ''}${out.stderr ?? ''}`
  if (out.status !== 0)
    throw new Error(
      `hyperframes ${args[0]} failed:\n${log
        .split('\n')
        .filter((line) => !line.startsWith('@hf-progress'))
        .slice(-25)
        .join('\n')}`,
    )
  return log
}

/** GSAP ships inside HyperFrames; the newest copy, so a render fetches nothing. */
function gsapFile(root: string): string {
  const vendor = join(root, 'node_modules/hyperframes/dist/vendor/npm')
  const newest = readdirSync(vendor)
    .filter((name) => name.startsWith('gsap@'))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
    .at(-1)
  if (!newest)
    throw new Error('HyperFrames no longer ships GSAP: pin the version films were made on')
  return join(vendor, newest, 'dist/gsap.min.js')
}

function fillScene(html: string, film: Film, capture: Capture, mark: string): string {
  const words = new Map(film.shots.map((shot) => [shot.id, shot.words]))
  const used = new Set<string>()
  const out = new HTMLRewriter()
    .on('[data-words]', {
      element(element) {
        const id = element.getAttribute('data-words')!
        const text = words.get(id)
        if (!text) throw new Error(`scene.html shows the words of "${id}", which film.json has not`)
        used.add(id)
        element.setInnerContent(
          fillWords(text, capture.reads)
            .split('\n')
            .map((line) => `<span class="line"><span>${escape(line)}</span></span>`)
            .join(''),
          { html: true },
        )
      },
    })
    .on('img[data-piece]', {
      element(element) {
        const name = element.getAttribute('data-piece')!
        if (!capture.pieces[name]) throw new Error(`The capture has no piece "${name}"`)
        element.setAttribute('src', `assets/${name}.png`)
        element.setAttribute('alt', '')
      },
    })
    .on('[data-mark]', {
      element(element) {
        element.setInnerContent(mark, { html: true })
      },
    })
    .transform(html)
  const silent = film.shots.filter((shot) => shot.words && !used.has(shot.id)).map((s) => s.id)
  if (silent.length)
    throw new Error(`scene.html never shows the words of: ${silent.join(', ')} (data-words)`)
  return out
}

async function bundle(root: string, scene: string, into: string): Promise<string> {
  const entry = join(into, 'entry.ts')
  const path = (file: string) => JSON.stringify(file)
  writeFileSync(
    entry,
    `import scene from ${path(scene)}
import { FilmMoves } from ${path(join(root, 'layers/demo/scripts/lib/film-moves.ts'))}
const timeline = window.gsap.timeline({ paused: true })
scene(new FilmMoves(timeline, window.FILM))
timeline.set({}, {}, window.FILM.seconds)
window.__timelines = window.__timelines || {}
window.__timelines['main'] = timeline
`,
  )
  const built = await Bun.build({ entrypoints: [entry], target: 'browser', format: 'iife' })
  rmSync(entry)
  if (!built.success) throw new Error(`scene.ts did not build:\n${built.logs.join('\n')}`)
  return (await built.outputs[0]!.text()).replaceAll('</script', '<\\/script')
}

/** The music at -14 LUFS, where every platform plays it back unchanged. */
async function writeScore(film: Film, source: string, root: string, to: string): Promise<void> {
  const raw = `${to}.raw.wav`
  if (film.music) {
    copyFileSync(resolve(root, film.music.file), raw)
  } else {
    const file = join(source, 'score.ts')
    if (!existsSync(file)) throw new Error('Write score.ts, or name a licensed track in "music"')
    const { default: play } = (await import(pathToFileURL(file).href)) as {
      default: (score: Score, cues: Cues) => void
    }
    const shots = timedShots(film).map((shot, index) => ({ ...shot, index }))
    const score = new Score(film.seconds)
    play(score, {
      seconds: film.seconds,
      beat: 60 / film.bpm,
      shots,
      at(id) {
        const shot = shots.find((s) => s.id === id)
        if (!shot) throw new Error(`score.ts: no shot "${id}" in film.json`)
        return shot.at
      },
    })
    writeFileSync(raw, score.toWav())
  }
  const fade = `afade=t=out:st=${Math.max(0, film.seconds - 0.6)}:d=0.6`
  ffmpeg([
    ...['-i', raw, '-t', String(film.seconds), '-af', `loudnorm=I=-14:TP=-1.5:LRA=11,${fade}`],
    ...['-ar', '48000', '-ac', '2', to],
  ])
  rmSync(raw)
}

/** Writes one HyperFrames project and returns its folder. */
export async function buildFilm(
  film: Film,
  format: Format,
  dirs: { root: string; source: string; work: string },
): Promise<string> {
  const { root, source, work } = dirs
  const captured = join(work, 'assets')
  const capture = JSON.parse(readFileSync(join(captured, 'capture.json'), 'utf8')) as Capture
  const project = join(work, format)
  const assets = join(project, 'assets')
  rmSync(project, { recursive: true, force: true })
  mkdirSync(project, { recursive: true })
  cpSync(captured, assets, { recursive: true })
  copyFileSync(gsapFile(root), join(assets, 'gsap.min.js'))
  await writeScore(film, source, root, join(assets, 'score.wav'))

  const { width, height } = FORMATS[format]
  const data: FilmData = {
    ...{ shots: timedShots(film), pieces: capture.pieces, format, width, height },
    ...{ seconds: film.seconds, bpm: film.bpm },
  }
  const scene = readFileSync(join(source, 'scene.html'), 'utf8')
  const mark = readFileSync(join(assets, 'mark.svg'), 'utf8')
  const script = await bundle(root, join(source, 'scene.ts'), project)
  const timing = `data-start="0" data-duration="${film.seconds}"`
  writeFileSync(
    join(project, 'index.html'),
    `<!doctype html>
<html lang="en" data-format="${format}">
<head>
<meta charset="utf-8" />
<title>${escape(film.title)}</title>
<script src="assets/gsap.min.js"></script>
<style>
${readFileSync(join(assets, 'brand.css'), 'utf8')}
${BASE_CSS}
#root { width: ${width}px; height: ${height}px; }
</style>
</head>
<body>
<div id="root" data-composition-id="main" ${timing} data-width="${width}" data-height="${height}">
${fillScene(scene, film, capture, mark)}
<audio id="score" src="assets/score.wav" ${timing} data-track-index="1" data-volume="1"></audio>
</div>
<script>window.FILM = ${JSON.stringify(data).replaceAll('<', '\\u003c')}</script>
<script>
${script}
</script>
</body>
</html>
`,
  )
  return project
}

export function renderFilm(root: string, project: string, to: string, draft: boolean): void {
  hyperframes(root, [
    ...['render', project, `--output=${to}`, '--workers=4'],
    ...(draft ? ['--quality=draft', '--fps=30'] : ['--quality=high', '--fps=60']),
  ])
  if (!existsSync(to)) throw new Error('hyperframes render finished without writing a file')
}
