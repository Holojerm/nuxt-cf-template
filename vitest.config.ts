// Vitest config — uses @cloudflare/vitest-plugin so tests run inside the
// same `workerd` runtime that Cloudflare runs in production. Server-side code
// gets real D1, KV, and R2 bindings via the `cloudflare:test` import, emptied
// before each test file by test/setup.ts.
//
// Tests live in `test/` (alongside `app/`, `server/`). Co-located *.test.ts
// inside `server/` is also picked up.
//
// Docs: https://developers.cloudflare.com/workers/testing/vitest-integration/

import { existsSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin'
import { defineConfig } from 'vitest/config'

const migrationsPath = fileURLToPath(new URL('./server/db/migrations', import.meta.url))

// A layer that keeps module state resets it in its own test/setup.ts, so a fork that drops
// the layer drops the reset with it.
const layerSetups = readdirSync('layers')
  .map((name) => `./layers/${name}/test/setup.ts`)
  .filter((path) => existsSync(path))

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: './wrangler.toml' },
      miniflare: {
        // The real migrations, handed to test/setup.ts (which applies them to
        // the test D1) — so tests exercise the real tables
        // rather than a hand-written copy that drifts.
        bindings: { TEST_MIGRATIONS: await readD1Migrations(migrationsPath) },
      },
    })),
  ],
  resolve: {
    alias: {
      // Match the `~` alias Nuxt sets up in app/server code, so test imports
      // like `import { ... } from '~/server/db/schema'` resolve correctly.
      '~': fileURLToPath(new URL('./', import.meta.url)),
      '~~': fileURLToPath(new URL('./', import.meta.url)),
      // Nuxt 4's shared/ alias. Server utils import through it rather than
      // relying on auto-imports, which typecheck everywhere but are not always
      // injected at runtime — see AGENTS.md › Gotchas.
      '#shared': fileURLToPath(new URL('./shared', import.meta.url)),
      // Nuxt's alias for the app's server/ dir. Layer code reaches core utils
      // through it, so it resolves against whichever app the layer is in.
      '#server': fileURLToPath(new URL('./server', import.meta.url)),
      // Nuxt's `#layers/<name>` alias (from each layer's `$meta.name`), for
      // tests and core code that import a layer's internals by path.
      '#layers': fileURLToPath(new URL('./layers', import.meta.url)),
    },
  },
  test: {
    include: ['test/**/*.test.ts', 'server/**/*.test.ts', 'layers/*/test/**/*.test.ts'],
    setupFiles: ['./test/setup.ts', ...layerSetups],
    // One module graph and one set of bindings per worker, not per file: a fresh isolate
    // per file re-spawned workerd and re-evaluated every import for each test file.
    // test/setup.ts empties the storage between files.
    isolate: false,
  },
})
