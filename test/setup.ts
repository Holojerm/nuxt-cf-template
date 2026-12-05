// Gives each test file a fully migrated, empty D1 and empty KV and R2.
//
// vitest.config.ts turns `isolate` off, so the files one worker runs share a module graph
// and one set of bindings: imports are evaluated once per worker instead of once per file.
// Storage carries over between those files, so it is wiped here before each one. The
// bindings are found by type rather than by name, so a fork's extra D1, KV or R2 bindings
// are emptied too. A freshly migrated database is expected to hold no rows: a migration
// that seeds rows would have them deleted here, and needs those rows written back.
//
// The shared graph also means the first file to load a module fixes which `vi.mock` of its
// dependencies it sees. A file that asserts on its own mock of a module another file also
// mocks calls `vi.resetModules()` and then `await import()`s the module under test
// (.claude/docs/gotchas.md › Two test files that `vi.mock` one module differently).
//
// The migration list is injected as env.TEST_MIGRATIONS by vitest.config.ts
// (readD1Migrations reads server/db/migrations at config time, in Node, since workerd has
// no filesystem). applyD1Migrations skips the ones d1_migrations already lists, so they
// run once per worker.

import { applyD1Migrations, env } from 'cloudflare:test'
import { afterAll, beforeAll } from 'vitest'

import { clearAccessGateForTest } from '#server/utils/access-gate'
import { clearBillingOutcomeHandlersForTest } from '#server/utils/billing-outcome'
import { clearEarnedAccessForTest } from '#server/utils/earned-access'
import { clearEntitlementViewFieldsForTest } from '#server/utils/entitlement-view-fields'
import { clearExtensionsForTest } from '#server/utils/extensions'
import { resetIdentitySaltCache } from '#server/utils/identity'
import { resetIngestRelayForTest } from '#server/utils/ingest-relay'
import { resetUnauthenticatedOpsThrottleForTest } from '#server/utils/ops'
import { resetOpsSeverityForTest } from '#server/utils/ops-severity'
import { clearPageCollectionsForTest } from '#server/utils/page-collections'
import { clearPublicPagesForTest } from '#server/utils/public-pages'
import { clearPublicRoutesForTest } from '#server/utils/public-routes'
import { clearNativeLimitersForTest } from '#server/utils/rate-limit'
import { clearSignupContributorsForTest } from '#server/utils/signup-contributors'

// By the runtime's class name, not by method: a service binding's RPC stub answers to any
// method name, so duck typing mistakes it for storage.
const kind = (b: unknown): string | undefined =>
  typeof b === 'object' && b !== null ? Object.getPrototypeOf(b)?.constructor?.name : undefined
const isD1 = (b: unknown): b is D1Database => kind(b) === 'D1Database'
const isKv = (b: unknown): b is KVNamespace => kind(b) === 'KvNamespace'
const isR2 = (b: unknown): b is R2Bucket => kind(b) === 'R2Bucket'

async function emptyD1(db: D1Database) {
  const { results } = await db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations'",
    )
    .all<{ name: string }>()
  if (!results.length) return
  await db.batch([
    db.prepare('PRAGMA defer_foreign_keys = on'),
    ...results.map((r) => db.prepare(`DELETE FROM "${r.name}"`)),
  ])
}

async function emptyKv(kv: KVNamespace) {
  let cursor: string | undefined
  do {
    const page = await kv.list({ cursor })
    await Promise.all(page.keys.map((k) => kv.delete(k.name)))
    cursor = page.list_complete ? undefined : page.cursor
  } while (cursor)
}

async function emptyR2(bucket: R2Bucket) {
  let cursor: string | undefined
  do {
    const page = await bucket.list({ cursor })
    if (page.objects.length) await bucket.delete(page.objects.map((o) => o.key))
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
  const bindings = Object.values(env)
  await Promise.all([
    ...bindings.filter(isD1).map(emptyD1),
    ...bindings.filter(isKv).map(emptyKv),
    ...bindings.filter(isR2).map(emptyR2),
  ])
})

// Module state a file can leave for the next one. Every registry here is filled by an
// explicit register call (a Nitro plugin in the app, the test itself under vitest), never
// as a side effect of importing a module, so emptying it returns it to import-time state.
// A layer with state of its own resets it in its own layers/<name>/test/setup.ts, which
// vitest.config.ts adds when the layer is present.
afterAll(() => {
  clearExtensionsForTest()
  clearAccessGateForTest()
  clearBillingOutcomeHandlersForTest()
  clearEarnedAccessForTest()
  clearEntitlementViewFieldsForTest()
  clearPageCollectionsForTest()
  clearPublicPagesForTest()
  clearPublicRoutesForTest()
  clearSignupContributorsForTest()
  clearNativeLimitersForTest()
  resetOpsSeverityForTest()
  resetUnauthenticatedOpsThrottleForTest()
  resetIngestRelayForTest()
  resetIdentitySaltCache()
})
