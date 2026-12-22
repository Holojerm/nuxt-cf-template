// Caption overlays and the opening and closing cards, drawn with the same
// satori + resvg pair that draws the app's share cards (scripts/og-images.ts),
// so they need no ffmpeg text filters. Homebrew's ffmpeg ships without libass
// and drawtext, so `subtitles=` is not an option on the fleet's machines.

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { Resvg } from '@resvg/resvg-js'
import satori from 'satori'

import { BRAND_OG_COLORS } from '../../../../shared/utils/brand-colors.generated'

import type { FrameStyle } from './spec'
import type { Rect } from './timeline'

type Node = { type: string; props: Record<string, unknown> }
type Font = { name: string; data: Buffer; weight: 400 | 600; style: 'normal' }

const h = (type: string, style: Record<string, unknown>, children?: unknown): Node => ({
  type,
  props: { style, children },
})

/** The app's sans from @fontsource, Inter when it has one. woff, because satori cannot read woff2. */
function loadFonts(root: string): Font[] {
  const dir = join(root, 'node_modules/@fontsource')
  const packages = existsSync(dir) ? readdirSync(dir) : []
  const ordered = ['inter', ...packages.filter((name) => name !== 'inter')]
  for (const pkg of ordered) {
    const file = (weight: number) => join(dir, pkg, 'files', `${pkg}-latin-${weight}-normal.woff`)
    if (!existsSync(file(400))) continue
    const fonts: Font[] = [
      { name: 'Demo', data: readFileSync(file(400)), weight: 400, style: 'normal' },
    ]
    if (existsSync(file(600)))
      fonts.push({ name: 'Demo', data: readFileSync(file(600)), weight: 600, style: 'normal' })
    return fonts
  }
  throw new Error(
    'No @fontsource font with a latin woff file in node_modules: add one with `bun add -d @fontsource/inter`',
  )
}

export type CardRenderer = {
  /** `bottom` is the space under the caption, in pixels. */
  caption(text: string, width: number, height: number, bottom?: number): Promise<Uint8Array>
  card(title: string, lines: string[], width: number, height: number): Promise<Uint8Array>
  /** The surround of a framed recording, transparent where the recording shows through. */
  mat(hole: Rect, style: FrameStyle, width: number, height: number): Uint8Array
}

export function createCards(root: string): CardRenderer {
  const fonts = loadFonts(root)
  const colors = BRAND_OG_COLORS
  const draw = async (tree: Node, width: number, height: number) =>
    new Resvg(await satori(tree as never, { width, height, fonts }), {
      fitTo: { mode: 'width', value: width },
    })
      .render()
      .asPng()

  return {
    // Light text on a near-opaque dark box: well over 4.5:1 on any frame
    // underneath, which a caption over moving UI cannot otherwise promise.
    caption(text, width, height, bottom = Math.round(height * 0.06)) {
      const size = Math.round(Math.min(width, height) * 0.042)
      const box = h(
        'div',
        {
          display: 'flex',
          maxWidth: Math.round(width * 0.86),
          padding: `${Math.round(size * 0.45)}px ${Math.round(size * 0.8)}px`,
          borderRadius: Math.round(size * 0.35),
          background: 'rgba(17,17,17,0.86)',
          color: '#ffffff',
          fontFamily: 'Demo',
          fontSize: size,
          lineHeight: 1.3,
          textAlign: 'center',
          lineClamp: 2,
        },
        text,
      )
      const frame = h(
        'div',
        {
          width,
          height,
          boxSizing: 'border-box',
          display: 'flex',
          alignItems: 'flex-end',
          justifyContent: 'center',
          paddingBottom: bottom,
        },
        [box],
      )
      return draw(frame, width, height)
    },
    card(title, lines, width, height) {
      const unit = Math.min(width, height)
      // Full-width rows with centred text: satori centres a shrink-wrapped box unevenly.
      const row = { display: 'flex', justifyContent: 'center', textAlign: 'center', width: '100%' }
      const frame = h(
        'div',
        {
          width,
          height,
          boxSizing: 'border-box',
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'center',
          alignItems: 'center',
          background: colors.ground,
          padding: Math.round(unit * 0.08),
          fontFamily: 'Demo',
          textAlign: 'center',
        },
        [
          h(
            'div',
            {
              ...row,
              fontSize: Math.round(unit * 0.09),
              fontWeight: 600,
              color: colors.ink,
              lineHeight: 1.1,
            },
            title,
          ),
          ...lines.map((line) =>
            h(
              'div',
              {
                ...row,
                marginTop: Math.round(unit * 0.03),
                fontSize: Math.round(unit * 0.034),
                color: colors.muted,
                lineHeight: 1.4,
              },
              line,
            ),
          ),
        ],
      )
      return draw(frame, width, height)
    },
    // SVG by hand: satori has no way to cut a hole.
    mat(hole, style, width, height) {
      const unit = Math.min(width, height) / 1080
      const radius = style.radius * unit
      const box = (dy = 0) =>
        `x="${hole.x}" y="${hole.y + dy}" width="${hole.width}" height="${hole.height}" rx="${radius}"`
      const shadow = (dy: number, blur: number, opacity: number) =>
        `<filter id="b${blur}" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="${blur * unit}"/></filter>` +
        `<rect ${box(dy * unit)} fill="#000" fill-opacity="${opacity}" filter="url(#b${blur})"/>`
      const svg =
        `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
        `<mask id="hole" maskUnits="userSpaceOnUse" x="0" y="0" width="${width}" height="${height}"><rect width="100%" height="100%" fill="#fff"/><rect ${box()} fill="#000"/></mask>` +
        `<g mask="url(#hole)"><rect width="100%" height="100%" fill="${colors[style.background]}"/>` +
        (style.shadow ? shadow(18, 28, 0.2) + shadow(3, 5, 0.12) : '') +
        `</g></svg>`
      return new Resvg(svg).render().asPng()
    },
  }
}
