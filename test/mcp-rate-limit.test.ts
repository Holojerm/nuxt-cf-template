// The MCP worker's per-account budget, across the seam between the two builds:
// the worker counts in raw SQL (mcp/src/rate-limit.ts) in the app's own
// `rate_limits` table, and the app prunes the rows and reads the ops event.

import { env } from 'cloudflare:test'
import { drizzle } from 'drizzle-orm/d1'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { countMcpCalls, MCP_RATE_LIMIT, mcpRateLimited } from '../mcp/src/rate-limit'
import * as schema from '../server/db/schema'

const db = drizzle(env.DB, { schema })
const NOW = 1_800_000_000
const { max, windowSeconds } = MCP_RATE_LIMIT

const call = (body: unknown = { jsonrpc: '2.0', id: 1, method: 'tools/list' }, method = 'POST') =>
  new Request('https://mcp.example.com/mcp', {
    method,
    body: method === 'POST' ? JSON.stringify(body) : undefined,
  })

beforeEach(async () => {
  await db.delete(schema.rateLimits)
  await db.delete(schema.opsEvents)
})

describe('countMcpCalls', () => {
  it('allows the budget, refuses past it, and starts again in the next window', async () => {
    expect((await countMcpCalls(env.DB, 'u1', max, NOW)).allowed).toBe(true)
    const refused = await countMcpCalls(env.DB, 'u1', 1, NOW)
    expect(refused).toEqual({ allowed: false, resetSeconds: windowSeconds - (NOW % windowSeconds) })
    expect((await countMcpCalls(env.DB, 'u2', 1, NOW)).allowed).toBe(true)
    expect((await countMcpCalls(env.DB, 'u1', 1, NOW + windowSeconds)).allowed).toBe(true)
  })

  it('is exact when calls arrive together', async () => {
    await countMcpCalls(env.DB, 'u1', max - 5, NOW)
    const verdicts = await Promise.all(
      Array.from({ length: 20 }, () => countMcpCalls(env.DB, 'u1', 1, NOW)),
    )
    expect(verdicts.filter((verdict) => verdict.allowed)).toHaveLength(5)
  })

  it('writes a row the app reads as its own, without the account in it', async () => {
    await countMcpCalls(env.DB, 'u1', 3, NOW)
    const [row] = await db.select().from(schema.rateLimits)
    expect(row).toMatchObject({ count: 3 })
    expect(row!.bucket).toMatch(/^[0-9a-f]{64}$/)
    expect(row!.expiresAt.getTime()).toBeGreaterThan(NOW * 1000)
  })

  it('spools one ops event per window, however many calls are refused', async () => {
    await countMcpCalls(env.DB, 'u1', max, NOW)
    for (let i = 0; i < 4; i++) await countMcpCalls(env.DB, 'u1', 1, NOW)
    const events = await db.select().from(schema.opsEvents)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: 'mcp_rate_limited', path: '/mcp' })
    expect(events[0]!.createdAt).toEqual(new Date(NOW * 1000))
  })

  it('lets the call through when the count cannot be read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const broken = {
      prepare() {
        throw new Error('D1 is down')
      },
    } as unknown as D1Database
    expect((await countMcpCalls(broken, 'u1', 1, NOW)).allowed).toBe(true)
    expect(warn).toHaveBeenCalledOnce()
    warn.mockRestore()
  })
})

describe('mcpRateLimited', () => {
  it('answers 429 with Retry-After once the account is over, and leaves the body unread', async () => {
    const first = call()
    expect(await mcpRateLimited(first, env.DB, 'u1')).toBeNull()
    expect(first.bodyUsed).toBe(false)
    const batch = Array.from({ length: max }, (_, id) => ({ jsonrpc: '2.0', id, method: 'ping' }))
    const refused = await mcpRateLimited(call(batch), env.DB, 'u1')
    expect(refused?.status).toBe(429)
    expect(Number(refused?.headers.get('Retry-After'))).toBeGreaterThan(0)
  })

  it('counts neither a stream request nor a call with no grant', async () => {
    await mcpRateLimited(call(undefined, 'GET'), env.DB, 'u1')
    await mcpRateLimited(call(), env.DB, undefined)
    expect(await db.select().from(schema.rateLimits)).toHaveLength(0)
  })
})
