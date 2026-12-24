// A query that fails must not take its values into the three places an unhandled
// error goes: the log line, the ops spool and PostHog. The failure here is a real
// one, from Drizzle on D1.

import { env } from 'cloudflare:test'
import { drizzle } from 'drizzle-orm/d1'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import * as schema from '../server/db/schema'

const db = drizzle(env.DB, { schema })
const WORDS = 'Dear Mom,\nat last'
const EMAIL = 'ada@example.com'

vi.mock('@nuxthub/db', async () => {
  const { drizzle } = await import('drizzle-orm/d1')
  const tables = await import('../server/db/schema')
  return { db: drizzle(env.DB, { schema: tables }), schema: tables }
})

type Hook = (error: unknown, context: { event?: unknown }) => Promise<void>
let onError: Hook
const captureServerEvent = vi.fn((_input: unknown) => {})

/** Two accounts with one address: D1 refuses the second. */
async function failedInsert(): Promise<Error> {
  await db.delete(schema.users)
  await db.insert(schema.users).values({ id: 'u1', email: EMAIL, name: 'Ada' })
  return db
    .insert(schema.users)
    .values({ id: 'u2', email: EMAIL, name: WORDS })
    .then(
      () => new Error('the insert was accepted'),
      (error: Error) => error,
    )
}

/** Runs the hook and returns everything it wrote, as text. */
async function report(error: unknown) {
  await db.delete(schema.opsEvents)
  captureServerEvent.mockClear()
  const line = vi.spyOn(console, 'error').mockImplementation(() => {})
  await onError(error, {})
  const logged = String(line.mock.calls[0]?.[0])
  line.mockRestore()
  const [row] = await db.select().from(schema.opsEvents)
  return {
    logged,
    spooled: row?.detail ?? '',
    captured: JSON.stringify(captureServerEvent.mock.calls),
  }
}

beforeAll(async () => {
  vi.stubGlobal('defineNitroPlugin', (fn: unknown) => fn)
  vi.stubGlobal('captureServerEvent', captureServerEvent)
  vi.resetModules()
  const plugin = (await import('../server/plugins/error-logger')).default as unknown as (nitro: {
    hooks: { hook: (name: string, fn: Hook) => void }
  }) => void
  plugin({ hooks: { hook: (_name, fn) => (onError = fn) } })
})

afterAll(() => {
  vi.unstubAllGlobals()
})

describe('an unhandled query failure', () => {
  it('is reported with the query and the reason, and none of its values', async () => {
    const error = await failedInsert()
    // What this guards against is still what Drizzle does.
    expect(error.message).toContain(EMAIL)

    const { logged, spooled, captured } = await report(error)
    for (const text of [logged, spooled, captured]) {
      expect(text).toContain('Failed query: insert into')
      expect(text).not.toContain(EMAIL)
      expect(text).not.toMatch(/Dear Mom|at last/)
    }
    expect(JSON.parse(logged).cause).toMatch(/UNIQUE constraint failed/)
  })

  it('is as clean when another error wraps it', async () => {
    const inner = await failedInsert()
    const { logged, spooled, captured } = await report(
      new Error('Could not save the account', { cause: inner }),
    )
    for (const text of [logged, spooled, captured]) {
      expect(text).toContain('Could not save the account')
      expect(text).not.toContain(EMAIL)
      expect(text).not.toMatch(/Dear Mom|at last/)
    }
    expect(JSON.parse(logged).cause).toContain('Failed query: insert into')
  })

  it('leaves any other error as it was', async () => {
    const { logged, spooled } = await report(new TypeError('x is not a function'))
    expect(JSON.parse(logged)).toMatchObject({ message: 'x is not a function', status: 500 })
    expect(JSON.parse(logged).stack).toContain('error-logger.test')
    expect(spooled).toBe('500 x is not a function')
  })
})
