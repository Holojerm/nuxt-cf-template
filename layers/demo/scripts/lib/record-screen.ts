// Screen mode (macOS): ffmpeg records the display while someone else drives,
// an agent in Claude in Chrome or a person. For third-party chat UIs, where
// scripting the site from Playwright would mean fighting its bot checks (and
// its terms). The recorder never touches that page: it only keeps time.
//
//   demo screen <spec>     start recording in the background, print the shot list
//   demo mark <n>          stamp step n (its caption) at this moment
//   demo stop              finish the file and write the timeline
//
// Needs: ffmpeg on PATH, and Screen Recording permission (System Settings ›
// Privacy & Security) for the app that runs bun, granted once per machine.
//
// The crop is a rectangle of the display, so it shows whatever window is on top
// there. The app that runs the agent (a terminal, the Claude app) tends to come
// forward, so start and every mark bring the target app forward and check it.

import { spawn, spawnSync } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

import type { Spec } from './spec'
import type { Rect, Timeline, TimelineEvent } from './timeline'
type ScreenRun = {
  pid: number
  startedAt: number
  runDir: string
  app: string
  site?: string
  window?: Rect
  desktop?: Rect
}

const CURRENT = '.demo/current-screen.json'

function osa(script: string): number[] | undefined {
  const out = spawnSync('osascript', ['-e', script], { encoding: 'utf8' })
  if (out.status !== 0) return undefined
  const nums = out.stdout.split(',').map((n) => Number(n.trim()))
  return nums.length === 4 && nums.every(Number.isFinite) ? nums : undefined
}

/** The frontmost app's process name, or undefined if System Events will not say. */
function frontApp(): string | undefined {
  const out = spawnSync(
    'osascript',
    [
      '-e',
      'tell application "System Events" to get name of first application process whose frontmost is true',
    ],
    { encoding: 'utf8' },
  )
  return out.status === 0 ? out.stdout.trim() : undefined
}

/** The front window's visible tab, for Chromium browsers (Chrome, Brave, Edge, Arc). */
function visibleUrl(app: string): string | undefined {
  const out = spawnSync(
    'osascript',
    ['-e', `tell application "${app}" to get URL of active tab of front window`],
    { encoding: 'utf8' },
  )
  return out.status === 0 ? out.stdout.trim() : undefined
}

/**
 * Bring the app forward, then say what the video would show instead of the
 * spec's site, if anything: another app in front, or another tab. The agent's
 * browser tool may drive a tab that is not the one on screen.
 */
export function bringForward(app: string, site?: string): string | undefined {
  spawnSync('osascript', ['-e', `tell application "${app}" to activate`])
  spawnSync('sleep', ['0.4'])
  const front = frontApp()
  if (front === undefined)
    console.warn('Could not ask System Events which app is in front: not checking the window.')
  else if (front.toLowerCase() !== app.toLowerCase()) return `${front} is in front of ${app}`
  if (!site) return undefined
  const url = visibleUrl(app)
  if (url === undefined) {
    console.warn(`Could not read ${app}'s visible tab: not checking it.`)
    return undefined
  }
  // Name the host only: a full URL can carry private paths into the log.
  const host = URL.canParse(url) ? new URL(url).host : 'another page'
  const want = new URL(site).host
  return host === want ? undefined : `${app}'s visible tab is on ${host}, not ${want}`
}

const rect = ([x1, y1, x2, y2]: number[]): Rect => ({
  x: x1!,
  y: y1!,
  width: x2! - x1!,
  height: y2! - y1!,
})

/** The avfoundation index of "Capture screen <n>" (cameras come first). */
function screenDevice(display: number): string {
  const out = spawnSync(
    'ffmpeg',
    ['-hide_banner', '-f', 'avfoundation', '-list_devices', 'true', '-i', ''],
    { encoding: 'utf8' },
  )
  const match = (out.stderr ?? '').match(new RegExp(`\\[(\\d+)\\] Capture screen ${display}\\b`))
  if (!match)
    throw new Error(
      `No "Capture screen ${display}" device. Is ffmpeg installed (brew install ffmpeg)?`,
    )
  return match[1]!
}

export async function startScreen(
  spec: Spec,
  root: string,
  runDir: string,
  options: { app?: string; display?: number },
): Promise<void> {
  if (existsSync(join(root, CURRENT)))
    throw new Error(`A screen recording is already running (${CURRENT}). Run \`demo stop\` first.`)
  const app = options.app ?? 'Google Chrome'
  const blocker = bringForward(app, spec.baseUrl)
  if (blocker)
    throw new Error(
      `${blocker}, so the video would show that instead. Hide the app in front (⌘H) or move it to another desktop, or bring the right tab forward, then retry.`,
    )
  mkdirSync(runDir, { recursive: true })
  // Bounds are in points; render converts them with the capture's real scale.
  const window = osa(`tell application "${app}" to get bounds of front window`)
  const desktop = osa('tell application "Finder" to get bounds of window of desktop')
  if (!window)
    console.warn(`Could not read the bounds of ${app}'s front window: recording the whole screen.`)

  const log = openSync(join(runDir, 'ffmpeg.log'), 'w')
  const device = screenDevice(options.display ?? 0)
  const child = spawn(
    'ffmpeg',
    [
      ...[
        '-hide_banner',
        '-y',
        '-f',
        'avfoundation',
        '-capture_cursor',
        '1',
        '-capture_mouse_clicks',
        '1',
      ],
      ...['-framerate', '30', '-i', `${device}:none`],
      // Lossless-enough and cheap to write; render does the real encode.
      ...[
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-crf',
        '14',
        '-pix_fmt',
        'yuv420p',
        join(runDir, 'raw.mkv'),
      ],
    ],
    { detached: true, stdio: ['ignore', log, log] },
  )
  child.unref()

  // t = 0 is when ffmpeg starts writing, not when it was asked to.
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const text = readFileSync(join(runDir, 'ffmpeg.log'), 'utf8')
    if (/Press \[q\]|frame=\s*\d+/.test(text)) break
    if (child.exitCode !== null || /Error|denied/i.test(text))
      throw new Error(
        `ffmpeg did not start. Grant Screen Recording to this terminal app, then retry.\n${text.slice(-600)}`,
      )
    await new Promise((done) => setTimeout(done, 100))
  }
  const run: ScreenRun = {
    pid: child.pid!,
    startedAt: Date.now() / 1000,
    runDir,
    app,
    ...(spec.baseUrl ? { site: spec.baseUrl } : {}),
    ...(window ? { window: rect(window) } : {}),
    ...(desktop ? { desktop: rect(desktop) } : {}),
  }
  writeFileSync(join(root, CURRENT), `${JSON.stringify(run)}\n`)
  writeFileSync(join(runDir, 'spec.json'), `${JSON.stringify(spec, null, 2)}\n`)
}

function current(root: string): ScreenRun {
  const path = join(root, CURRENT)
  if (!existsSync(path))
    throw new Error('No screen recording is running. Start one with `demo screen <spec>`.')
  return JSON.parse(readFileSync(path, 'utf8')) as ScreenRun
}

/** Stamp a step (by number, from the spec) or free text at this moment. */
export function mark(root: string, what: string): { event: TimelineEvent; blocker?: string } {
  const run = current(root)
  const blocker = bringForward(run.app, run.site)
  const spec = JSON.parse(readFileSync(join(run.runDir, 'spec.json'), 'utf8')) as Spec
  const n = /^\d+$/.test(what) ? Number(what) : undefined
  const step = n ? spec.steps[n - 1] : undefined
  if (n && !step) throw new Error(`The spec has ${spec.steps.length} steps, not ${n}`)
  const caption = step ? step.caption : what
  const event: TimelineEvent = {
    t: Date.now() / 1000 - run.startedAt,
    ...(n ? { step: n } : {}),
    ...(caption ? { caption } : {}),
    ...(step?.captionMs ? { captionMs: step.captionMs } : {}),
  }
  appendFileSync(join(run.runDir, 'marks.jsonl'), `${JSON.stringify(event)}\n`)
  if (blocker)
    appendFileSync(join(run.runDir, 'problems.txt'), `${event.t.toFixed(1)} s: ${blocker}\n`)
  return blocker ? { event, blocker } : { event }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export async function stopScreen(
  root: string,
): Promise<{ runDir: string; timeline: Timeline; problems: string[] }> {
  const run = current(root)
  const duration = Date.now() / 1000 - run.startedAt
  // SIGINT is ffmpeg's clean stop: it flushes and closes the file.
  if (alive(run.pid)) process.kill(run.pid, 'SIGINT')
  for (let i = 0; i < 100 && alive(run.pid); i++) await new Promise((done) => setTimeout(done, 100))
  const spec = JSON.parse(readFileSync(join(run.runDir, 'spec.json'), 'utf8')) as Spec
  const marksFile = join(run.runDir, 'marks.jsonl')
  const events = existsSync(marksFile)
    ? readFileSync(marksFile, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as TimelineEvent)
    : []
  const timeline: Timeline = {
    title: spec.title,
    capture: 'screen',
    duration,
    events,
    ...(run.window && run.desktop ? { crop: { window: run.window, desktop: run.desktop } } : {}),
  }
  writeFileSync(join(run.runDir, 'timeline.json'), `${JSON.stringify(timeline, null, 2)}\n`)
  rmSync(join(root, CURRENT), { force: true })
  const problemsFile = join(run.runDir, 'problems.txt')
  const problems = existsSync(problemsFile)
    ? readFileSync(problemsFile, 'utf8').trim().split('\n').filter(Boolean)
    : []
  return { runDir: run.runDir, timeline, problems }
}
