// Browser mode: Playwright drives Chromium through a spec's steps while the
// screencast records it. Everything a viewer sees really happens: clicks go to
// the page, typing is typed, chat replies are waited for, never mocked.

import { writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

import { chromium, type BrowserContext, type Locator, type Page } from '@playwright/test'

import { cursorScript } from './cursor'
import { ffconcatOf } from './frames'
import { startScreencast, writeFrameList } from './screencast'
import { describeStep, viewportOf, type Spec, type Step } from './spec'
import type { Timeline, TimelineEvent } from './timeline'

// Best guesses at each chat UI's markup (2026-12). They change without notice:
// a spec overrides them with chatUi.composer / chatUi.busy.
const CHAT_DEFAULTS = {
  chatgpt: { composer: '#prompt-textarea', busy: '[data-testid="stop-button"]' },
  claude: { composer: 'div[contenteditable="true"]', busy: 'button[aria-label="Stop response"]' },
  custom: { composer: 'textarea', busy: '[aria-busy="true"]' },
} as const

export const expandHome = (path: string) =>
  path.startsWith('~/') ? join(homedir(), path.slice(2)) : path

async function openContext(
  spec: Spec,
  root: string,
): Promise<{ context: BrowserContext; close: () => Promise<void> }> {
  const viewport = viewportOf(spec)
  const options = {
    viewport,
    deviceScaleFactor: spec.scale,
    colorScheme: spec.colorScheme,
    reducedMotion: 'no-preference' as const,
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
  if (spec.auth?.kind === 'dev') {
    if (!spec.baseUrl) throw new Error('auth.kind "dev" needs baseUrl')
    const response = await context.request.post(new URL('/api/auth/dev', spec.baseUrl).href, {
      data: { email: spec.auth.email, name: spec.auth.name ?? 'Demo' },
    })
    if (!response.ok())
      throw new Error(`dev sign-in failed: ${response.status()} (is this a local dev server?)`)
  }
  return { context, close: () => browser.close() }
}

async function glide(page: Page, target: Locator, steps: number): Promise<void> {
  await target.scrollIntoViewIfNeeded()
  const box = await target.boundingBox()
  if (!box) throw new Error('target has no box (hidden or detached)')
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps })
}

async function runStep(page: Page, spec: Spec, step: Step): Promise<void> {
  const { pace } = spec
  const locate = (selector: string) => page.locator(selector).first()
  if ('goto' in step) {
    const url = spec.baseUrl ? new URL(step.goto, spec.baseUrl).href : step.goto
    await page.goto(url, { waitUntil: 'networkidle' }).catch(() => page.waitForLoadState('load'))
  } else if ('click' in step) {
    const target = locate(step.click)
    await glide(page, target, pace.mouseSteps)
    await target.click()
  } else if ('hover' in step) {
    await glide(page, locate(step.hover), pace.mouseSteps)
  } else if ('type' in step) {
    const target = locate(step.type.into)
    await glide(page, target, pace.mouseSteps)
    await target.click()
    if (step.type.clear) await target.clear()
    await page.keyboard.type(step.type.text, { delay: pace.typeDelayMs })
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
    await glide(page, composer, pace.mouseSteps)
    await composer.click()
    await page.keyboard.type(step.chat.prompt, { delay: pace.typeDelayMs })
    await page.keyboard.press('Enter')
    // The stop button appears while the reply streams and goes when it ends.
    await busy.waitFor({ state: 'visible', timeout: 15_000 }).catch(() => {})
    await busy.waitFor({ state: 'hidden', timeout: ui.replyTimeoutMs ?? 180_000 })
  }
}

export async function recordBrowser(spec: Spec, root: string, runDir: string): Promise<Timeline> {
  const { context, close } = await openContext(spec, root)
  const events: TimelineEvent[] = []
  try {
    await context.addInitScript(cursorScript)
    const page = context.pages()[0] ?? (await context.newPage())
    const viewport = viewportOf(spec)
    const size = { width: viewport.width * spec.scale, height: viewport.height * spec.scale }
    const cast = await startScreencast(page, join(runDir, 'frames'), size)
    const now = () => Date.now() / 1000 - cast.origin

    for (const [i, step] of spec.steps.entries()) {
      events.push({
        t: Math.max(0, now()),
        step: i + 1,
        ...(step.caption ? { caption: step.caption } : {}),
        ...(step.captionMs ? { captionMs: step.captionMs } : {}),
      })
      console.info(`  ${i + 1}. ${describeStep(step)}`)
      try {
        await runStep(page, spec, step)
      } catch (error) {
        await page.screenshot({ path: join(runDir, `failed-step-${i + 1}.png`) }).catch(() => {})
        throw new Error(
          `step ${i + 1} (${describeStep(step)}) failed: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
      await page.waitForTimeout(step.holdMs ?? spec.pace.stepPauseMs)
    }
    const end = now()
    const frames = await cast.stop()
    writeFrameList(join(runDir, 'frames'), ffconcatOf(frames, end))
    const timeline: Timeline = { title: spec.title, capture: 'browser', duration: end, events }
    writeFileSync(join(runDir, 'timeline.json'), `${JSON.stringify(timeline, null, 2)}\n`)
    return timeline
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
