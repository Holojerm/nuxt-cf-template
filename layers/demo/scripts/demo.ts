// Demo videos — run from the app's root with `bun layers/demo/scripts/demo.ts`.
// Docs: .claude/docs/demo.md. Command: /demo-video.
//
//   demo check <spec>                        validate a spec and print its shot list
//   demo record <spec>                       browser mode: drive, record, render
//   demo screen <spec> [--app <name>] [--display <n>]
//                                            screen mode: start recording, print the shot list
//   demo mark <step|text>                    screen mode: stamp a step as it happens
//   demo stop [--force]                      screen mode: finish, then render
//   demo render <run-dir> [--preset a,b] [--gif]
//                                            render a run again (other presets, a GIF)
//   demo review [chatgpt|claude]             write demos/<ui>-review.json from mcp/listing.json
//   demo login <profile-dir> <url> [--chrome]
//                                            a person signs in once; browser mode reuses the profile
//
// Runs go to .demo/<spec>/<timestamp>/ (gitignored); the files to upload are in out/.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join, relative, resolve } from 'node:path'

import { reviewSpec } from './lib/listing-spec'
import { login, recordBrowser } from './lib/record-browser'
import { mark, startScreen, stopScreen } from './lib/record-screen'
import { render } from './lib/render'
import { describeStep, parseSpec, type Spec } from './lib/spec'

const ROOT = process.cwd()
const [command, ...rest] = process.argv.slice(2)
const flag = (name: string) => {
  const i = rest.indexOf(`--${name}`)
  return i === -1 ? undefined : rest[i + 1]
}
const positional = rest.filter((arg, i) => !arg.startsWith('--') && !rest[i - 1]?.startsWith('--'))

function loadSpec(path: string | undefined): { spec: Spec; name: string } {
  if (!path) throw new Error('Name a spec file, e.g. demos/landing.json')
  const spec = parseSpec(JSON.parse(readFileSync(resolve(ROOT, path), 'utf8')))
  return { spec, name: basename(path).replace(/\.json$/, '') }
}

function newRunDir(name: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const dir = join(ROOT, '.demo', name, stamp)
  mkdirSync(dir, { recursive: true })
  return dir
}

function shotList(spec: Spec): void {
  console.info(`\n${spec.title} — ${spec.steps.length} steps (${spec.capture} mode)\n`)
  spec.steps.forEach((step, i) => {
    console.info(`  ${i + 1}. ${describeStep(step)}`)
    if (step.caption) console.info(`     caption: ${step.caption}`)
    if ('chat' in step && step.chat.expected) console.info(`     expect:  ${step.chat.expected}`)
  })
  console.info('')
}

async function renderAndReport(runDir: string, presets?: string[], gif?: boolean): Promise<void> {
  const results = await render(runDir, { ...(presets ? { presets } : {}), ...(gif ? { gif } : {}) })
  console.info(`\nRendered into ${join(runDir, 'out')}:`)
  for (const r of results) {
    const p = r.probe
    console.info(
      `  ${r.preset}.mp4  ${p.width}x${p.height}  ${p.seconds.toFixed(1)} s  ${(p.bytes / 1024 / 1024).toFixed(1)} MB`,
    )
    for (const problem of r.problems) console.warn(`    ✗ ${problem}`)
  }
  console.info('  captions.srt, captions.vtt, transcript.md, poster.png, report.json')
  console.info('\nWatch every output before it goes anywhere: nothing is published from here.')
  if (results.some((r) => r.problems.length)) process.exitCode = 1
}

async function main(): Promise<void> {
  switch (command) {
    case 'check': {
      const { spec } = loadSpec(positional[0])
      shotList(spec)
      // Two lines of ~42 characters is what a viewer reads before the next cue.
      for (const [i, step] of spec.steps.entries())
        if (step.caption && step.caption.length > 84)
          console.warn(
            `  step ${i + 1}: caption is ${step.caption.length} characters; keep it to 84`,
          )
      return
    }
    case 'record': {
      const { spec, name } = loadSpec(positional[0])
      if (spec.capture !== 'browser')
        throw new Error(`${positional[0]} is a screen-mode spec: use \`demo screen\``)
      const runDir = newRunDir(name)
      writeFileSync(join(runDir, 'spec.json'), `${JSON.stringify(spec, null, 2)}\n`)
      console.info(`Recording ${spec.title}`)
      await recordBrowser(spec, ROOT, runDir)
      await renderAndReport(runDir, undefined, rest.includes('--gif'))
      return
    }
    case 'screen': {
      const { spec, name } = loadSpec(positional[0])
      const runDir = newRunDir(name)
      const display = flag('display')
      await startScreen(spec, ROOT, runDir, {
        ...(flag('app') ? { app: flag('app')! } : {}),
        ...(display ? { display: Number(display) } : {}),
      }).catch((error: unknown) => {
        rmSync(runDir, { recursive: true, force: true })
        throw error
      })
      shotList(spec)
      console.info(`Recording the screen into ${runDir}.`)
      console.info('Before each step run `demo mark <n>`, then do it. Finish with `demo stop`.')
      return
    }
    case 'mark': {
      const what = positional.join(' ')
      if (!what) throw new Error('Mark a step number, or give the caption text')
      const { event, blocker } = mark(ROOT, what)
      console.info(`  ${event.t.toFixed(1)} s  ${event.caption ?? `step ${event.step}`}`)
      if (blocker) {
        console.error(
          `  ✗ ${blocker}: the video shows that instead. Fix it before the next step; \`demo stop\` will not render this run.`,
        )
        process.exitCode = 1
      }
      return
    }
    case 'stop': {
      const { runDir, problems } = await stopScreen(ROOT)
      if (problems.length && !rest.includes('--force')) {
        for (const problem of problems) console.error(`  ✗ ${problem}`)
        throw new Error(
          `The recording showed the wrong window or tab, so it was not rendered. Record it again, or run \`demo render ${relative(ROOT, runDir)}\` after checking the footage yourself.`,
        )
      }
      await renderAndReport(runDir, undefined, rest.includes('--gif'))
      return
    }
    case 'render': {
      if (!positional[0]) throw new Error('Name a run directory under .demo/')
      await renderAndReport(
        resolve(ROOT, positional[0]),
        flag('preset')?.split(','),
        rest.includes('--gif'),
      )
      return
    }
    case 'review': {
      const ui = (positional[0] ?? 'chatgpt') as 'chatgpt' | 'claude'
      if (ui !== 'chatgpt' && ui !== 'claude') throw new Error('demo review chatgpt|claude')
      const listing = JSON.parse(readFileSync(join(ROOT, 'mcp/listing.json'), 'utf8'))
      const appName = flag('name') ?? process.env.NUXT_PUBLIC_APP_NAME ?? appNameFromWrangler()
      const spec = parseSpec(reviewSpec({ appName, listing }, ui))
      const file = join(ROOT, 'demos', `${ui}-review.json`)
      if (existsSync(file) && !rest.includes('--force'))
        throw new Error(`${file} exists: edit it, or pass --force to write it again`)
      mkdirSync(join(ROOT, 'demos'), { recursive: true })
      writeFileSync(file, `${JSON.stringify(spec, null, 2)}\n`)
      console.info(`Wrote demos/${ui}-review.json`)
      shotList(spec)
      return
    }
    case 'login': {
      const [dir, url] = positional
      if (!dir || !url) throw new Error('demo login <profile-dir> <url> [--chrome]')
      await login(dir, url, rest.includes('--chrome') ? 'chrome' : undefined)
      return
    }
    default:
      console.info(
        readFileSync(new URL(import.meta.url), 'utf8')
          .split('\n')
          .slice(0, 17)
          .join('\n'),
      )
      if (command) process.exitCode = 1
  }
}

function appNameFromWrangler(): string {
  const toml = readFileSync(join(ROOT, 'wrangler.toml'), 'utf8')
  return toml.match(/^NUXT_PUBLIC_APP_NAME\s*=\s*"([^"]+)"/m)?.[1] ?? 'This app'
}

main().catch((error: unknown) => {
  console.error(`\ndemo: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
