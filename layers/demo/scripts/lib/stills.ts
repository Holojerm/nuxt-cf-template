// `shot` steps: a sharp still of the page as it is at that moment, or of one
// element, in light and dark. Taken from the live page, not from the video:
// the screencast's frames are JPEGs with a cursor drawn on them.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { Page } from '@playwright/test'

import type { Spec, Step } from './spec'
import { toWebp } from './webp'

/** A still's files, relative to the run directory; the PNGs are the masters. */
export type Still = { name: string; png: string; darkPng?: string; webp: string; darkWebp?: string }

type Scheme = Spec['colorScheme']

/**
 * Switch the page's color scheme. The media query is enough for a page that
 * follows the system; one with a saved preference keeps its class on <html>
 * (@nuxtjs/color-mode), so that is swapped too.
 */
async function setScheme(page: Page, scheme: Scheme): Promise<void> {
  await page.emulateMedia({ colorScheme: scheme })
  await page.waitForTimeout(150)
  await page.evaluate((wanted) => {
    const root = document.documentElement
    const other = wanted === 'dark' ? 'light' : 'dark'
    if (root.classList.contains(other)) root.classList.replace(other, wanted)
  }, scheme)
  // Charts and canvases redraw from script after the class changes.
  await page.waitForTimeout(350)
}

/** Hide or show what cursor.ts draws over the page. */
const showOverlay = (page: Page, visible: boolean) =>
  page.evaluate((show) => {
    for (const el of document.querySelectorAll<HTMLElement>('[data-demo-overlay]'))
      el.style.visibility = show ? '' : 'hidden'
  }, visible)

export async function takeShot(
  page: Page,
  spec: Spec,
  shot: Extract<Step, { shot: unknown }>['shot'],
  runDir: string,
): Promise<Still> {
  const dir = join(runDir, 'stills')
  mkdirSync(dir, { recursive: true })
  // `animations: disabled` runs transitions to their end, so a color-mode
  // switch is never caught halfway.
  const options = { type: 'png', scale: 'device', caret: 'hide', animations: 'disabled' } as const
  const capture = async (file: string): Promise<Buffer> => {
    const png = shot.selector
      ? await page.locator(shot.selector).first().screenshot(options)
      : await page.screenshot(options)
    writeFileSync(join(runDir, file), png)
    return png
  }
  const png = `stills/${shot.name}.png`
  const webp = `out/${shot.name}.webp`
  const before = await page.evaluate(() => ({
    className: document.documentElement.className,
    x: scrollX,
    y: scrollY,
  }))
  await showOverlay(page, false)
  try {
    if (!shot.dark) {
      await capture(png)
      return { name: shot.name, png, webp }
    }
    const darkPng = `stills/${shot.name}.dark.png`
    await setScheme(page, 'light')
    const light = await capture(png)
    await setScheme(page, 'dark')
    const dark = await capture(darkPng)
    if (light.equals(dark))
      console.warn(`     ✗ ${shot.name}: dark looks the same as light; does this page have both?`)
    return { name: shot.name, png, darkPng, webp, darkWebp: `out/${shot.name}.dark.webp` }
  } finally {
    if (shot.dark) await setScheme(page, spec.colorScheme)
    await page.evaluate(({ className, x, y }) => {
      document.documentElement.className = className
      // An element shot may have scrolled the page to reach it.
      scrollTo({ left: x, top: y, behavior: 'instant' })
    }, before)
    await showOverlay(page, true)
  }
}

/** Encode the run's stills into out/ and list them in stills.json. */
export async function writeStills(runDir: string, stills: Still[]): Promise<void> {
  if (!stills.length) return
  mkdirSync(join(runDir, 'out'), { recursive: true })
  const pairs = stills.flatMap((still) => [
    { png: still.png, webp: still.webp },
    ...(still.darkPng ? [{ png: still.darkPng, webp: still.darkWebp! }] : []),
  ])
  const encoded = await toWebp(
    pairs.map(({ png }) => ({ label: png, png: readFileSync(join(runDir, png)) })),
  )
  pairs.forEach(({ webp }, i) => writeFileSync(join(runDir, webp), encoded[i]!.data))
  writeFileSync(join(runDir, 'stills.json'), `${JSON.stringify(stills, null, 2)}\n`)
}
