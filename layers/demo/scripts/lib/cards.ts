// Caption overlays and the opening and closing cards, drawn with the same
// satori + resvg pair that draws the app's share cards (scripts/og-images.ts),
// so they need no ffmpeg text filters. Homebrew's ffmpeg ships without libass
// and drawtext, so `subtitles=` is not an option on the fleet's machines.

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { Resvg } from '@resvg/resvg-js'
import satori from 'satori'

import { BRAND_OG_COLORS } from '../../../../shared/utils/brand-colors.generated'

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
  caption(text: string, width: number, height: number): Promise<Uint8Array>
  card(title: string, lines: string[], width: number, height: number): Promise<Uint8Array>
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
    caption(text, width, height) {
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
          paddingBottom: Math.round(height * 0.06),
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
  }
}
