// How many calls one account may make to the MCP endpoint. An OAuth grant lives
// for weeks on someone else's machine, so this bounds how fast a leaked one can
// copy its owner's data, and spools an ops event when it tries.
//
// The count is the app's own (`rate_limits`, server/utils/rate-limit.ts) in raw
// SQL, since this worker is a separate build with no Drizzle schema: one atomic
// statement per call, a hashed key, a fixed window. The app's daily purge
// removes finished windows. test/mcp-rate-limit.test.ts holds the columns to
// the schema.

export const MCP_RATE_LIMIT = { max: 600, windowSeconds: 600 }

export interface McpRateLimitVerdict {
  allowed: boolean
  /** Seconds until the window rolls over: the Retry-After value. */
  resetSeconds: number
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

/** Count `cost` calls against `userId`. Fails open, like the app's limiter. */
export async function countMcpCalls(
  db: D1Database,
  userId: string,
  cost: number,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<McpRateLimitVerdict> {
  const { max, windowSeconds } = MCP_RATE_LIMIT
  const window = Math.floor(nowSeconds / windowSeconds)
  const resetSeconds = (window + 1) * windowSeconds - nowSeconds
  try {
    const row = await db
      .prepare(
        `INSERT INTO rate_limits (bucket, count, expires_at) VALUES (?1, ?2, ?3)
         ON CONFLICT (bucket) DO UPDATE SET count = count + ?2
         RETURNING count`,
      )
      .bind(
        await sha256Hex(`ratelimit:mcp:${userId}:${window}`),
        cost,
        (window + 1) * windowSeconds,
      )
      .first<{ count: number }>()
    const count = row?.count ?? cost
    // Only the call that crosses the line reports it: one event per window.
    if (count > max && count - cost <= max) await reportLimited(db, userId, nowSeconds)
    return { allowed: count <= max, resetSeconds }
  } catch (error) {
    console.warn(JSON.stringify({ kind: 'mcp_rate_limit_unavailable', error: String(error) }))
    return { allowed: true, resetSeconds: 0 }
  }
}

async function reportLimited(db: D1Database, userId: string, nowSeconds: number): Promise<void> {
  const { max, windowSeconds } = MCP_RATE_LIMIT
  try {
    await db
      .prepare(
        `INSERT INTO ops_events (id, kind, detail, path, created_at, updated_at)
         VALUES (?1, 'mcp_rate_limited', ?2, '/mcp', ?3, ?3)`,
      )
      .bind(
        crypto.randomUUID(),
        `Account ${userId} passed ${max} MCP calls in ${windowSeconds / 60} minutes`,
        nowSeconds,
      )
      .run()
  } catch (error) {
    console.error(JSON.stringify({ kind: 'ops_event_write_failed', error: String(error) }))
  }
}

/** How many calls a request body carries: a JSON-RPC batch is an array of them. */
async function callsIn(request: Request): Promise<number> {
  try {
    const body: unknown = await request.clone().json()
    return Array.isArray(body) ? Math.max(1, body.length) : 1
  } catch {
    return 1
  }
}

/** A 429 when this account is over its budget, else null and the call goes on. */
export async function mcpRateLimited(
  request: Request,
  db: D1Database,
  userId: string | undefined,
): Promise<Response | null> {
  // No user is no grant: the tools refuse it themselves.
  if (request.method !== 'POST' || !userId) return null
  const verdict = await countMcpCalls(db, userId, await callsIn(request))
  if (verdict.allowed) return null
  return new Response(
    JSON.stringify({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32000, message: 'Too many requests. Wait a few minutes and try again.' },
    }),
    {
      status: 429,
      headers: {
        'Content-Type': 'application/json',
        'Retry-After': String(verdict.resetSeconds),
      },
    },
  )
}
