// PNG to WebP through Chromium's own encoder: Homebrew's ffmpeg is built
// without libwebp, and Chromium is already a requirement here.

import { chromium } from '@playwright/test'

export type Webp = { data: Buffer; width: number; height: number; quality: number }

// 0.92 is indistinguishable from the PNG for UI; below 0.7 text gets halos.
const QUALITIES = [0.92, 0.86, 0.8, 0.74, 0.7]

/** Each PNG as WebP, at the best quality that fits `maxBytes` when there is a limit. */
export async function toWebp(
  pngs: { label: string; png: Uint8Array }[],
  maxBytes = Infinity,
): Promise<Webp[]> {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    const results: Webp[] = []
    for (const { label, png } of pngs) {
      let best: Webp | undefined
      for (const quality of QUALITIES) {
        const encoded = await page.evaluate(
          async ({ url, quality: q }) => {
            const image = new Image()
            image.src = url
            await image.decode()
            const canvas = document.createElement('canvas')
            canvas.width = image.naturalWidth
            canvas.height = image.naturalHeight
            canvas.getContext('2d')!.drawImage(image, 0, 0)
            return {
              data: canvas.toDataURL('image/webp', q).split(',')[1]!,
              width: canvas.width,
              height: canvas.height,
            }
          },
          { url: `data:image/png;base64,${Buffer.from(png).toString('base64')}`, quality },
        )
        best = { ...encoded, data: Buffer.from(encoded.data, 'base64'), quality }
        if (best.data.length <= maxBytes) break
      }
      if (best!.data.length > maxBytes)
        throw new Error(
          `${label} is ${Math.round(best!.data.length / 1000)} KB as WebP at the lowest usable quality, over the ${Math.round(maxBytes / 1000)} KB limit: shoot a smaller part of the page with a selector`,
        )
      results.push(best!)
    }
    return results
  } finally {
    await browser.close()
  }
}
