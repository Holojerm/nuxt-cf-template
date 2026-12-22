// The source of `#build/media`, which modules/media.ts writes at build time. Apart from the
// module so test/media-generate.test.ts can hold it to what may reach the browser.

import type { MediaManifest } from '../../shared/utils/media-manifest'

export function mediaTable({ assets }: MediaManifest): string {
  const images: Record<string, object> = {}
  const videos: Record<string, object> = {}
  for (const [name, asset] of Object.entries(assets)) {
    const { src, width, height, alt } = asset
    // Footage passes for a record of something that happened; a drawing does not. Why only
    // b-roll is labelled: .claude/docs/media.md › Generated media.
    const aiLabel = asset.kind === 'generated' && asset.source.use === 'b-roll' ? true : undefined
    if (asset.type === 'image')
      images[name] = { src, dark: asset.dark, width, height, alt, aiLabel }
    else {
      const { poster, captions } = asset
      videos[name] = { src, poster, captions, width, height, alt, aiLabel }
    }
  }
  const union = (table: object) =>
    Object.keys(table)
      .map((name) => JSON.stringify(name))
      .join(' | ') || 'never'

  return `// Generated from media.json by modules/media.ts.
interface Asset { src: string; width: number; height: number; alt: string; aiLabel?: true }
export interface MediaImageAsset extends Asset { dark?: string }
export interface MediaVideoAsset extends Asset { poster: string; captions: string }
export type MediaImageName = ${union(images)}
export type MediaVideoName = ${union(videos)}
export const mediaImages: Record<MediaImageName, MediaImageAsset> = ${JSON.stringify(images, null, 2)}
export const mediaVideos: Record<MediaVideoName, MediaVideoAsset> = ${JSON.stringify(videos, null, 2)}
`
}
