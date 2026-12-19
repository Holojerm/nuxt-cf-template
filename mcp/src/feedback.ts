// Feedback sent over the MCP connection, by the person or by the assistant
// working for them. It lands as one row in the app's `feedback` table, the
// queue the in-app widget writes to, so everything downstream already reads
// it: /admin/feedback, the feedback-triage routine, and the fleet dashboard
// through GET /api/fleet/feedback. Nothing new to poll, and no schema change.
//
// What marks a row as MCP's is `path`: `mcp:user` or `mcp:agent`, then
// `/<tool>` when the feedback is about one tool. A web row's path starts with
// `/`, so the two never collide.
//
// Written here in raw SQL, not through the layer's recordFeedback(), because
// this worker cannot import the app's TypeScript and carries no Drizzle schema.
// test/mcp-feedback.test.ts holds the two to one answer against a real D1.
//
// No imports beyond the platform, so the app's test suite can run this file.

/** The layer's FEEDBACK_KINDS without `churn`, which only the cancel prompt sends. */
export const MCP_FEEDBACK_KINDS = ['bug', 'idea', 'praise', 'confusion', 'other'] as const
export type McpFeedbackKind = (typeof MCP_FEEDBACK_KINDS)[number]

/** Whose words these are: the person's, or the assistant's own observation. */
export const MCP_FEEDBACK_AUTHORS = ['user', 'agent'] as const
export type McpFeedbackAuthor = (typeof MCP_FEEDBACK_AUTHORS)[number]

/** The same bounds as the layer's feedbackSubmissionSchema. */
export const MCP_FEEDBACK_MESSAGE_MIN = 3
export const MCP_FEEDBACK_MESSAGE_MAX = 2000

/** A tool name as registerTool() takes it. */
export const MCP_FEEDBACK_TOOL_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

/**
 * Per account, counted over MCP rows only, so an assistant that reports every
 * hiccup cannot use up the budget of the person typing into the widget.
 */
export const MCP_FEEDBACK_RATE_LIMIT = { max: 10, windowSeconds: 60 * 60 }

export interface McpFeedbackInput {
  kind: McpFeedbackKind
  message: string
  author: McpFeedbackAuthor
  tool?: string
}

export type McpFeedbackResult =
  | { ok: true; id: string }
  | { ok: false; reason: 'rate_limited' | 'unavailable' }

export function mcpFeedbackPath(author: McpFeedbackAuthor, tool?: string): string {
  return tool ? `mcp:${author}/${tool}` : `mcp:${author}`
}

/**
 * Store one piece of feedback for an account that loadAuthorizedUser() has
 * already cleared. The caller validates the input (the tool's inputSchema).
 *
 * `unavailable` is a fork that removed the feedback layer and kept this
 * worker: the table is gone, and the caller is told so instead of getting a
 * tool error it can do nothing about.
 */
export async function recordMcpFeedback(
  db: D1Database,
  userId: string,
  input: McpFeedbackInput,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<McpFeedbackResult> {
  try {
    const recent = await db
      .prepare(
        `SELECT COUNT(*) AS total FROM feedback
         WHERE user_id = ?1 AND path LIKE 'mcp:%' AND created_at > ?2`,
      )
      .bind(userId, nowSeconds - MCP_FEEDBACK_RATE_LIMIT.windowSeconds)
      .first<{ total: number }>()
    if ((recent?.total ?? 0) >= MCP_FEEDBACK_RATE_LIMIT.max) {
      return { ok: false, reason: 'rate_limited' }
    }

    // Drizzle fills the id and both timestamps in JavaScript, not as column
    // defaults, so a raw insert supplies them. Timestamps are epoch seconds.
    const id = crypto.randomUUID()
    await db
      .prepare(
        `INSERT INTO feedback (id, user_id, kind, message, path, status, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 'new', ?6, ?6)`,
      )
      .bind(
        id,
        userId,
        input.kind,
        input.message.trim(),
        mcpFeedbackPath(input.author, input.tool),
        nowSeconds,
      )
      .run()
    return { ok: true, id }
  } catch (error) {
    if (String(error).includes('no such table')) return { ok: false, reason: 'unavailable' }
    throw error
  }
}
