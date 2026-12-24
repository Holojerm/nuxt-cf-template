// POST /api/feedback counts a submission against the caller's network as well as
// their address: every address in an IPv6 /64 has its own `ip_hash`.

import { env } from 'cloudflare:test'
import { drizzle } from 'drizzle-orm/d1'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'

import * as schema from '~~/server/db/schema'
import { checkRateLimit, d1RateLimitStore, getClientIp } from '#server/utils/rate-limit'
import * as feedback from '../server/utils/feedback'

const db = drizzle(env.DB, { schema })
type Event = { headers: Headers; body: unknown }
let submit: (event: Event) => Promise<unknown>

const from = (ip: string) =>
  submit({ headers: new Headers({ 'cf-connecting-ip': ip }), body: { message: 'Love it' } })

beforeAll(async () => {
  const header = (event: Event, name: string) => event.headers.get(name) ?? undefined
  vi.stubGlobal('defineEventHandler', (fn: unknown) => fn)
  vi.stubGlobal('db', db)
  vi.stubGlobal('getHeader', header)
  vi.stubGlobal('getRequestHeader', header)
  vi.stubGlobal('getUserSession', async () => ({}))
  vi.stubGlobal('requireTurnstile', async () => {})
  vi.stubGlobal('captureServerEvent', async () => {})
  vi.stubGlobal('pathForLog', () => undefined)
  vi.stubGlobal('useRuntimeConfig', () => ({ sessionPassword: 'salt' }))
  vi.stubGlobal('readValidatedBody', async (event: Event, parse: (v: unknown) => unknown) =>
    parse(event.body),
  )
  vi.stubGlobal('createError', (input: { statusCode: number }) =>
    Object.assign(new Error(String(input.statusCode)), input),
  )
  for (const [name, value] of Object.entries(feedback)) vi.stubGlobal(name, value)
  vi.stubGlobal(
    'rateLimit',
    async (event: never, opts: { name: string; limit: number; windowSeconds: number }) => {
      const key = `${opts.name}:${getClientIp(event)}`
      const verdict = await checkRateLimit({ store: d1RateLimitStore(db) }, { ...opts, key })
      if (!verdict.allowed) throw Object.assign(new Error('429'), { statusCode: 429 })
    },
  )
  submit = (await import('../server/api/feedback.post')).default as unknown as typeof submit
})

afterAll(() => {
  vi.unstubAllGlobals()
})

beforeEach(async () => {
  await db.delete(schema.feedback)
  await db.delete(schema.rateLimits)
})

it('stops an IPv6 caller who moves to a new address for each submission', async () => {
  const { max } = feedback.FEEDBACK_RATE_LIMIT
  for (let i = 1; i <= max; i++) await from(`2001:db8:1:2::${i}`)
  await expect(from('2001:db8:1:2::99')).rejects.toMatchObject({ statusCode: 429 })
  await expect(from('2001:db8:1:3::1')).resolves.toMatchObject({ status: 'received' })
  expect(await db.select().from(schema.feedback)).toHaveLength(max + 1)
})
