// Browser mode: Playwright drives Chromium through a spec's steps while the
// screencast records it. Everything a viewer sees really happens: clicks go to
// the page, typing is typed, chat replies are waited for, never mocked.

import { writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

import {
  chromium,
  type BrowserContext,
  type BrowserContextOptions,
  type Locator,
  type Page,
} from '@playwright/test'

import { cursorScript } from './cursor'
import { ffconcatOf } from './frames'
import { startScreencast, writeFrameList } from './screencast'
import { describeStep, viewportOf, type Spec, type Step } from './spec'
import { takeShot, writeStills, type Still } from './stills'
import type { Rect, Timeline, TimelineEvent } from './timeline'

// Best guesses at each chat UI's markup (2026-12). They change without notice:
// a spec overrides them with chatUi.composer / chatUi.busy.
const CHAT_DEFAULTS = {
  chatgpt: { composer: '#prompt-textarea', busy: '[data-testid="stop-button"]' },
  claude: { composer: 'div[contenteditable="true"]', busy: 'button[aria-label="Stop response"]' },
  custom: { composer: 'textarea', busy: '[aria-busy="true"]' },
} as const

/**
 * Nuxt's dev server floats a warnings badge over every page, which no visitor ever sees and which
 * can cover a button. Nuxt puts it back when it is removed, so it is hidden with CSS.
 */
export function hideDevBadge(): void {
  const add = () => {
    const style = document.createElement('style')
    style.textContent = 'nuxt-error-overlay-badge { display: none !important }'
    document.documentElement.append(style)
  }
  if (document.documentElement) add()
  else document.addEventListener('DOMContentLoaded', add, { once: true })
}

export const expandHome = (path: string) =>
  path.startsWith('~/') ? join(homedir(), path.slice(2)) : path

export async function openContext(
  spec: Spec,
  root: string,
  overrides: BrowserContextOptions = {},
): Promise<{ context: BrowserContext; close: () => Promise<void> }> {
  const viewport = viewportOf(spec)
  const options = {
    viewport,
    deviceScaleFactor: spec.scale,
    colorScheme: spec.colorScheme,
    reducedMotion: 'no-preference' as const,
    ...overrides,
  }
  if (spec.auth?.kind === 'profile') {
    // A real profile someone signed in to with `demo login`. Headed and the
    // installed Chrome when asked: third-party sites challenge the bundled
    // headless shell far more often.
    const context = await chromium.launchPersistentContext(
      resolve(root, expandHome(spec.auth.dir)),
      {
        ...options,
        headless: false,
        ...(spec.auth.channel === 'chrome' ? { channel: 'chrome' } : {}),
        ignoreDefaultArgs: ['--enable-automation'],
      },
    )
    return { context, close: () => context.close() }
  }
  const browser = await chromium.launch()
  const storageState =
    spec.auth?.kind === 'storageState' ? resolve(root, spec.auth.path) : undefined
  const context = await browser.newContext({
    ...options,
    ...(storageState ? { storageState } : {}),
  })
  return { context, close: () => browser.close() }
}

export async function devSignIn(context: BrowserContext, spec: Spec): Promise<void> {
  if (spec.auth?.kind !== 'dev') return
  if (!spec.baseUrl) throw new Error('auth.kind "dev" needs baseUrl')
  const { path, email, name = 'Demo' } = spec.auth
  const send = () =>
    context.request.post(new URL(path, spec.baseUrl).href, { data: { email, name } })
  let response = await send()
  // A dev server says 503 while it is still building its first bundle.
  for (let i = 0; response.status() === 503 && i < 30; i++) {
    await new Promise((done) => setTimeout(done, 1000))
    response = await send()
  }
  if (!response.ok())
    throw new Error(`dev sign-in failed: ${response.status()} (is this a local dev server?)`)
}

async function glide(page: Page, target: Locator, steps: number): Promise<Rect> {
  await target.scrollIntoViewIfNeeded()
  const box = await target.boundingBox()
  if (!box) throw new Error('target has no box (hidden or detached)')
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps })
  return box
}

/** Says what a step is about to act on; the returned function says it is done. */
type Aim = (box: Rect) => () => void

export async function runStep(page: Page, spec: Spec, step: Step, aim: Aim): Promise<void> {
  const { pace } = spec
  const locate = (selector: string) => page.locator(selector).first()
  if ('goto' in step) {
    const url = spec.baseUrl ? new URL(step.goto, spec.baseUrl).href : step.goto
    await page.goto(url, { waitUntil: 'networkidle' }).catch(() => page.waitForLoadState('load'))
  } else if ('click' in step) {
    const target = locate(step.click)
    const done = aim(await glide(page, target, pace.mouseSteps))
    await target.click()
    done()
  } else if ('hover' in step) {
    aim(await glide(page, locate(step.hover), pace.mouseSteps))()
  } else if ('type' in step) {
    const target = locate(step.type.into)
    const done = aim(await glide(page, target, pace.mouseSteps))
    await target.click()
    if (step.type.clear) await target.clear()
    await page.keyboard.type(step.type.text, { delay: pace.typeDelayMs })
    done()
  } else if ('press' in step) {
    await page.keyboard.press(step.press)
  } else if ('waitFor' in step) {
    const wait = typeof step.waitFor === 'string' ? { selector: step.waitFor } : step.waitFor
    await locate(wait.selector).waitFor({
      state: wait.state ?? 'visible',
      timeout: wait.timeoutMs ?? 30_000,
    })
  } else if ('scroll' in step) {
    if ('by' in step.scroll) {
      const by = step.scroll.by
      await page.evaluate((y) => window.scrollBy({ top: y, behavior: 'smooth' }), by)
      await page.waitForTimeout(Math.min(1500, 300 + Math.abs(by)))
    } else {
      await locate(step.scroll.to).evaluate((el) =>
        el.scrollIntoView({ behavior: 'smooth', block: 'center' }),
      )
      await page.waitForTimeout(900)
    }
  } else if ('pause' in step) {
    await page.waitForTimeout(step.pause)
  } else if ('chat' in step) {
    const ui = spec.chatUi!
    const composer = locate(ui.composer ?? CHAT_DEFAULTS[ui.kind].composer)
    const busy = locate(ui.busy ?? CHAT_DEFAULTS[ui.kind].busy)
    const done = aim(await glide(page, composer, pace.mouseSteps))
    await composer.click()
    await page.keyboard.type(step.chat.prompt, { delay: pace.typeDelayMs })
    await page.keyboard.press('Enter')
    done()
    // The stop button appears while the reply streams and goes when it ends.
    await busy.waitFor({ state: 'visible', timeout: 15_000 }).catch(() => {})
    await busy.waitFor({ state: 'hidden', timeout: ui.replyTimeoutMs ?? 180_000 })
  }
}

/** Make Chromium draw a frame, since the screencast only sends one when something changes. */
const repaint = (page: Page) =>
  page.evaluate(() => {
    const cursor = document.querySelector<SVGElement>('#__demo-cursor')
    if (cursor) cursor.style.opacity = cursor.style.opacity === '1' ? '0.999' : '1'
  })

/** Record a run. A spec with no presets is stills only, and films nothing. */
export async function recordBrowser(spec: Spec, root: string, runDir: string): Promise<Still[]> {
  const { context, close } = await openContext(spec, root)
  const events: TimelineEvent[] = []
  const stills: Still[] = []
  try {
    await devSignIn(context, spec)
    await context.addInitScript(cursorScript)
    await context.addInitScript(hideDevBadge)
    const page = context.pages()[0] ?? (await context.newPage())
    const viewport = viewportOf(spec)
    const size = { width: viewport.width * spec.scale, height: viewport.height * spec.scale }
    const cast = spec.presets.length
      ? await startScreencast(page, join(runDir, 'frames'), size)
      : null
    const origin = cast?.origin ?? Date.now() / 1000
    const now = () => Date.now() / 1000 - origin
    // A click that opens another page leaves the camera pointing at whatever
    // is there now, so it pulls back. A new query string is the same page.
    let place = ''
    page.on('framenavigated', (frame) => {
      if (frame !== page.mainFrame()) return
      const { origin: site, pathname, hash } = new URL(frame.url())
      if (site + pathname + hash === place) return
      place = site + pathname + hash
      events.push({ t: Math.max(0, now()), wide: true })
    })

    for (const [i, step] of spec.steps.entries()) {
      const event: TimelineEvent = {
        t: Math.max(0, now()),
        step: i + 1,
        ...(step.caption ? { caption: step.caption } : {}),
        ...(step.captionMs ? { captionMs: step.captionMs } : {}),
        ...('goto' in step || 'scroll' in step ? { wide: true as const } : {}),
      }
      events.push(event)
      const aim: Aim = (box) => {
        const zoom = 'zoom' in step ? step.zoom : undefined
        const at = now()
        const focus = {
          at,
          until: at,
          box,
          // A bare hover keeps the camera wide, so it is never outside the picture.
          ...('hover' in step ? { zoom: zoom ?? false } : zoom === undefined ? {} : { zoom }),
        }
        event.focus = focus
        return () => {
          focus.until = now()
        }
      }
      console.info(`  ${i + 1}. ${describeStep(step)}`)
      try {
        if ('shot' in step) {
          // The video holds its picture meanwhile: a viewer should not see the
          // page flash dark, and the time is not cut out.
          cast?.pause()
          stills.push(await takeShot(page, spec, step.shot, runDir))
          cast?.resume()
          await repaint(page)
        } else await runStep(page, spec, step, aim)
      } catch (error) {
        await page.screenshot({ path: join(runDir, `failed-step-${i + 1}.png`) }).catch(() => {})
        throw new Error(
          `step ${i + 1} (${describeStep(step)}) failed: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
      await page.waitForTimeout(step.holdMs ?? ('shot' in step ? 0 : spec.pace.stepPauseMs))
    }
    const end = now()
    await writeStills(runDir, stills)
    if (!cast) return stills
    const frames = await cast.stop()
    writeFrameList(join(runDir, 'frames'), ffconcatOf(frames, end))
    const timeline: Timeline = {
      title: spec.title,
      capture: 'browser',
      duration: end,
      viewport,
      events,
    }
    writeFileSync(join(runDir, 'timeline.json'), `${JSON.stringify(timeline, null, 2)}\n`)
    return stills
  } finally {
    await close()
  }
}

/** Open a headed browser on a profile for a person to sign in; saves nothing it was not shown. */
export async function login(profileDir: string, url: string, channel?: 'chrome'): Promise<void> {
  const context = await chromium.launchPersistentContext(expandHome(profileDir), {
    headless: false,
    viewport: null,
    ...(channel ? { channel } : {}),
    ignoreDefaultArgs: ['--enable-automation'],
  })
  const page = context.pages()[0] ?? (await context.newPage())
  await page.goto(url)
  console.info(
    `Sign in in the window that opened, then close it. The profile is kept in ${profileDir}.`,
  )
  await new Promise<void>((done) => context.on('close', () => done()))
}
