// Feedback sent through the MCP worker, across the seam between the two
// builds: the worker writes the row in raw SQL (mcp/src/feedback.ts) and the
// feedback layer reads it back through Drizzle, as the admin page, the triage
// routine and the fleet dashboard do. The worker cannot import the layer, so
// this file is what holds its kinds, bounds and columns to the layer's.

import { env } from 'cloudflare:test'
import { drizzle } from 'drizzle-orm/d1'
import { beforeEach, describe, expect, it } from 'vitest'

import {
  feedbackSubmissionSchema,
  listFeedback,
  listFleetFeedback,
} from '../layers/feedback/server/utils/feedback'
import {
  MCP_FEEDBACK_KINDS,
  MCP_FEEDBACK_MESSAGE_MAX,
  MCP_FEEDBACK_MESSAGE_MIN,
  MCP_FEEDBACK_RATE_LIMIT,
  MCP_FEEDBACK_TOOL_PATTERN,
  mcpFeedbackPath,
  recordMcpFeedback,
} from '../mcp/src/feedback'
import * as schema from '../server/db/schema'

const db = drizzle(env.DB, { schema })
const USER = 'user-1'
const NOW = 1_800_000_000

beforeEach(async () => {
  await db.delete(schema.feedback)
  await db.delete(schema.users)
  await db.insert(schema.users).values({ id: USER, email: 'ada@example.com', name: 'Ada' })
})

describe('recordMcpFeedback', () => {
  it('writes a row the feedback layer reads as its own', async () => {
    const result = await recordMcpFeedback(
      env.DB,
      USER,
      { kind: 'bug', message: '  whoami answered with an empty name  ', author: 'agent' },
      NOW,
    )
    expect(result.ok).toBe(true)

    const [row] = await listFeedback(db)
    expect(row).toMatchObject({
      id: result.ok ? result.id : '',
      userId: USER,
      kind: 'bug',
      message: 'whoami answered with an empty name',
      path: 'mcp:agent',
      status: 'new',
      email: null,
      ipHash: null,
    })
    expect(row!.createdAt).toEqual(new Date(NOW * 1000))
    expect(row!.updatedAt).toEqual(new Date(NOW * 1000))
  })

  it('reaches the fleet dashboard with the sender and the tool it is about', async () => {
    await recordMcpFeedback(
      env.DB,
      USER,
      { kind: 'idea', message: 'let me export this', author: 'user', tool: 'subscription_status' },
      NOW,
    )

    const [item] = await listFleetFeedback(db, { status: 'new' })
    expect(item).toMatchObject({
      kind: 'idea',
      message: 'let me export this',
      path: 'mcp:user/subscription_status',
      from: 'Ada',
      createdAt: new Date(NOW * 1000).toISOString(),
    })
  })

  it('stops an account at its hourly budget, counting MCP rows in the window only', async () => {
    const send = (at: number) =>
      recordMcpFeedback(env.DB, USER, { kind: 'other', message: 'again', author: 'agent' }, at)

    // Neither the widget's rows nor MCP rows from before the window count.
    await db.insert(schema.feedback).values({ userId: USER, message: 'from the widget', path: '/' })
    await send(NOW - MCP_FEEDBACK_RATE_LIMIT.windowSeconds - 1)

    for (let i = 0; i < MCP_FEEDBACK_RATE_LIMIT.max; i++) {
      expect((await send(NOW)).ok).toBe(true)
    }
    expect(await send(NOW)).toEqual({ ok: false, reason: 'rate_limited' })

    // Another account is unaffected.
    const other = await recordMcpFeedback(
      env.DB,
      'user-2',
      { kind: 'other', message: 'mine', author: 'user' },
      NOW,
    )
    expect(other.ok).toBe(true)
  })
})

describe('the worker’s copy of the layer’s rules', () => {
  it('accepts only kinds and lengths the layer accepts', () => {
    for (const kind of MCP_FEEDBACK_KINDS) {
      expect(feedbackSubmissionSchema.safeParse({ kind, message: 'fine' }).success).toBe(true)
    }
    const length = (n: number) =>
      feedbackSubmissionSchema.safeParse({ message: 'x'.repeat(n) }).success
    expect(length(MCP_FEEDBACK_MESSAGE_MIN)).toBe(true)
    expect(length(MCP_FEEDBACK_MESSAGE_MIN - 1)).toBe(false)
    expect(length(MCP_FEEDBACK_MESSAGE_MAX)).toBe(true)
    expect(length(MCP_FEEDBACK_MESSAGE_MAX + 1)).toBe(false)
  })

  it('marks a path as MCP’s, never as a route', () => {
    expect(mcpFeedbackPath('agent')).toBe('mcp:agent')
    expect(mcpFeedbackPath('user', 'whoami')).toBe('mcp:user/whoami')
    expect(MCP_FEEDBACK_TOOL_PATTERN.test('send_feedback')).toBe(true)
    expect(MCP_FEEDBACK_TOOL_PATTERN.test('../admin')).toBe(false)
    expect(MCP_FEEDBACK_TOOL_PATTERN.test('a'.repeat(65))).toBe(false)
  })
})
