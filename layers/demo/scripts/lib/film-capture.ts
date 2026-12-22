// `film capture`: the app's own interface as sharp cut-outs, plus the fonts,
// colors and mark it is drawn with. A film moves these pictures around; it never
// redraws a screen, so nothing in it can show what the app does not.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { Locator, Page } from '@playwright/test'

import { extractMark } from '../../../../scripts/brand-source'

import type { Film } from './film-spec'
import { devSignIn, hideDevBadge, openContext, runStep } from './record-browser'
import { describeStep, parseSpec, viewportOf } from './spec'
import type { Rect } from './timeline'

/** What a piece of interface is on the page, in CSS pixels, with the marked parts inside it. */
export type Piece = { width: number; height: number; marks: Record<string, Rect> }
export type Capture = {
  takenAt: string
  pieces: Record<string, Piece>
  reads: Record<string, string>
}

// Four device pixels to one, so a piece stays sharp when the camera goes in close.
const SCALE = 4

/**
 * The page's own design tokens and loaded fonts, as CSS a film can use by the
 * same names: `var(--ui-primary)`, `var(--font-sans)`. Families are renamed
 * ("App Inter") because HyperFrames swaps the ones it knows for its own copies.
 */
async function brandCss(page: Page, assets: string): Promise<string> {
  const { faces, tokens } = await page.evaluate(() => {
    const rules: CSSRule[] = []
    const collect = (list: CSSRuleList) => {
      for (const rule of list) {
        rules.push(rule)
        if ('cssRules' in rule) collect(rule.cssRules as CSSRuleList)
      }
    }
    for (const sheet of document.styleSheets)
      try {
        collect(sheet.cssRules)
      } catch {
        // Another origin's stylesheet: nothing of the app's is in it.
      }
    const names = new Set<string>()
    for (const rule of rules)
      if (rule instanceof CSSStyleRule && /:root|:host|html|\.light|\.dark/.test(rule.selectorText))
        for (const property of rule.style)
          if (/^--(color|ui|font)-/.test(property)) names.add(property)
    const computed = getComputedStyle(document.documentElement)
    return {
      tokens: [...names].sort().map((n) => [n, computed.getPropertyValue(n).trim()] as const),
      faces: rules
        .filter((rule) => rule instanceof CSSFontFaceRule)
        .map(({ style }) => ({
          family: style.getPropertyValue('font-family').replace(/["']/g, ''),
          weight: style.getPropertyValue('font-weight') || '400',
          style: style.getPropertyValue('font-style') || 'normal',
          range: style.getPropertyValue('unicode-range'),
          url: style.getPropertyValue('src').match(/url\("?([^")]+)"?\)/)?.[1],
        })),
    }
  })
  const css: string[] = []
  const families = new Set<string>()
  // A variable font is one file for every weight.
  const files = new Map<string, string>()
  // Latin only: the range that holds the basic alphabet.
  for (const face of faces.filter((f) => f.url && (!f.range || /U\+0(?:000)?-/i.test(f.range)))) {
    const url = new URL(face.url!, page.url()).href
    let file = files.get(url)
    if (!file) {
      const response = await page.request.get(url)
      if (!response.ok()) continue
      file = `font-${files.size}.woff2`
      writeFileSync(join(assets, file), await response.body())
      files.set(url, file)
    }
    families.add(face.family)
    css.push(
      `@font-face { font-family: 'App ${face.family}'; src: url('assets/${file}'); font-weight: ${face.weight}; font-style: ${face.style}; }`,
    )
  }
  // Without @nuxt/fonts' "Inter Fallback: Arial", which holds a page's layout while its font loads.
  const rename = (value: string) =>
    value
      .split(',')
      .map((family) => family.trim().replace(/^["']|["']$/g, ''))
      .filter((family) => !/ fallback(:|$)/i.test(family))
      .map((family) => (families.has(family) ? `'App ${family}'` : family))
      .join(', ')
  css.push(
    `:root {\n${tokens
      .filter(([, value]) => value)
      .map(([token, value]) => `  ${token}: ${token.startsWith('--font') ? rename(value) : value};`)
      .join('\n')}\n}`,
  )
  return css.join('\n')
}

/**
 * An element's box. With `::text` after the selector, the box of the words in it;
 * with `::text(3 × 5)`, of the part that pattern finds.
 */
async function markBox(piece: Locator, selector: string): Promise<Rect | null> {
  const words = selector.match(/^(.+)::text(?:\((.+)\))?$/)
  const element = piece.locator(words?.[1] ?? selector).first()
  if (!words) return element.boundingBox()
  return element.evaluate((node, pattern) => {
    const range = document.createRange()
    range.selectNodeContents(node)
    if (pattern) {
      const texts = document.createTreeWalker(node, NodeFilter.SHOW_TEXT)
      let found: RegExpMatchArray | null = null
      while (!found && texts.nextNode())
        found = texts.currentNode.textContent!.match(new RegExp(pattern))
      if (!found) return null
      range.setStart(texts.currentNode, found.index!)
      range.setEnd(texts.currentNode, found.index! + found[0].length)
    }
    const { x, y, width, height } = range.getBoundingClientRect()
    return { x, y, width, height }
  }, words[2])
}

export async function captureFilm(film: Film, root: string, assets: string): Promise<Capture> {
  rmSync(assets, { recursive: true, force: true })
  mkdirSync(assets, { recursive: true })
  const { steps, ...page } = film.capture
  // The recorder's own steps run the page; this fills in the fields it reads.
  const spec = parseSpec({ title: film.title, ...page, steps: [{ pause: 1 }], presets: ['review'] })
  const { context, close } = await openContext(spec, root, {
    deviceScaleFactor: SCALE,
    // Pieces are stills: catch the interface at rest, not half-way through a transition.
    reducedMotion: 'reduce',
  })
  const capture: Capture = {
    takenAt: new Date().toLocaleDateString('en-CA'),
    pieces: {},
    reads: {},
  }
  try {
    await context.addInitScript(hideDevBadge)
    const tab = context.pages()[0] ?? (await context.newPage())
    tab.setDefaultTimeout(20_000)
    tab.setDefaultNavigationTimeout(60_000)
    await devSignIn(context, spec)
    for (const [i, step] of steps.entries()) {
      const what =
        'piece' in step
          ? `Piece "${step.piece.name}": ${step.piece.selector}`
          : 'read' in step
            ? `Read "${step.read.name}": ${step.read.selector}`
            : 'css' in step
              ? 'Adjust the page for the capture'
              : 'viewport' in step
                ? 'Change the screen size'
                : describeStep(step)
      console.info(`  ${i + 1}. ${what}`)
      try {
        if ('css' in step) {
          await tab.addStyleTag({ content: step.css })
        } else if ('viewport' in step) {
          await tab.setViewportSize(viewportOf({ ...spec, viewport: step.viewport }))
        } else if ('read' in step) {
          const text = await tab.locator(step.read.selector).first().innerText()
          const all = text.replace(/\s+/g, ' ').trim()
          const value = step.read.match ? all.match(new RegExp(step.read.match))?.[0] : all
          if (!value) throw new Error(`"${step.read.match}" is not in "${all}"`)
          capture.reads[step.read.name] = value
        } else if ('piece' in step) {
          const target = tab.locator(step.piece.selector).first()
          await target.scrollIntoViewIfNeeded()
          await tab.evaluate(() => document.fonts.ready)
          const box = await target.boundingBox()
          if (!box) throw new Error('the element has no box (hidden or detached)')
          const marks: Record<string, Rect> = {}
          for (const [mark, selector] of Object.entries(step.piece.marks)) {
            const inner = await markBox(target, selector)
            if (!inner) throw new Error(`the mark "${mark}" has no box`)
            marks[mark] = { ...inner, x: inner.x - box.x, y: inner.y - box.y }
          }
          await target.screenshot({
            path: join(assets, `${step.piece.name}.png`),
            animations: 'disabled',
            caret: 'hide',
          })
          capture.pieces[step.piece.name] = { width: box.width, height: box.height, marks }
        } else {
          await runStep(tab, spec, step, () => () => {})
          await tab.waitForTimeout(step.holdMs ?? 300)
        }
      } catch (error) {
        await tab.screenshot({ path: join(assets, `failed-step-${i + 1}.png`) }).catch(() => {})
        throw new Error(
          `capture step ${i + 1} (${what}) failed: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
    writeFileSync(join(assets, 'brand.css'), await brandCss(tab, assets))
  } finally {
    await close()
  }
  const logo = readFileSync(join(root, 'app/components/Brand/Logo.vue'), 'utf8')
  const mark = extractMark(logo)
  // Filled or drawn in strokes: the mark's own <svg> tag says which.
  const fill = logo.match(/<svg\b[^>]*\sfill="(currentColor|none)"[^>]*>/)?.[1] ?? 'currentColor'
  writeFileSync(
    join(assets, 'mark.svg'),
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${mark.viewBox}" fill="${fill}">${mark.inner}</svg>`,
  )
  writeFileSync(join(assets, 'capture.json'), `${JSON.stringify(capture, null, 2)}\n`)
  console.info(`  ${viewportOf(spec).width} px wide, ${Object.keys(capture.pieces).length} pieces`)
  return capture
}
