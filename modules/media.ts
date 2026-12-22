// Site media at build time. Two jobs, both described in .claude/docs/media.md:
//
//   1. media.json → `#build/media`, the typed table <MediaImage> and <MediaVideo> read. Only the
//      fields a page renders go in: prompts, photographers and consent notes stay out of the
//      client bundle; generated b-roll carries only a flag for its label. Names become a union type, so an unknown one fails `bun run typecheck`.
//   2. Range responses for MP4s in the built Worker (server/utils/video-ranges.ts).
//
// Nuxt loads everything in modules/ by itself; nuxt.config.ts does not name it.

import { existsSync, readFileSync } from 'node:fs'

import { addTemplate, createResolver, defineNuxtModule } from '@nuxt/kit'

import { mediaTable } from '../scripts/lib/media-table'
import {
  EMPTY_MEDIA_MANIFEST,
  MediaManifestSchema,
  type MediaManifest,
} from '../shared/utils/media-manifest'

function readManifest(path: string): MediaManifest {
  if (!existsSync(path)) return EMPTY_MEDIA_MANIFEST
  const parsed = MediaManifestSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')))
  if (!parsed.success)
    throw new Error('media.json is invalid. `bun run media:check` says where.', {
      cause: parsed.error,
    })
  return parsed.data
}

export default defineNuxtModule({
  meta: { name: 'site-media' },
  setup(_options, nuxt) {
    const { resolve } = createResolver(import.meta.url)
    const manifestPath = resolve('../media.json')

    addTemplate({
      filename: 'media.ts',
      write: true,
      getContents: () => mediaTable(readManifest(manifestPath)),
    })
    nuxt.options.watch.push(manifestPath)

    if (nuxt.options.dev) return
    nuxt.hook('nitro:init', (nitro) => {
      const cloudflare = (nitro.options.cloudflare ??= {})
      cloudflare.wrangler ??= {}
      cloudflare.wrangler.assets = {
        ...cloudflare.wrangler.assets,
        run_worker_first: ['/*.mp4'],
      }

      // The same shape as the preset's own entry wrapper: named exports (Durable Objects among
      // them) pass through, and only the default export changes.
      const inner = JSON.stringify(nitro.options.entry)
      const id = '#nitro/virtual/video-ranges-entry'
      nitro.options.virtual[id] = `
        import worker from ${inner}
        import { withVideoRanges } from ${JSON.stringify(resolve('../server/utils/video-ranges.ts'))}
        export * from ${inner}
        export default withVideoRanges(worker)
      `
      nitro.options.entry = id
    })
  },
})
