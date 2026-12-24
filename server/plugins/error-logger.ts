// Structured error logging for unhandled API errors.
//
// Three destinations:
//   1. console.error JSON → Cloudflare Logs (cheap, queryable, always on)
//   2. the `ops_events` spool → GET /api/fleet reports it and the fleet
//      dashboard emails the owner. This is the one that reaches someone who
//      isn't looking at a dashboard, which is the whole point. Awaited, because Workers cancels
//      in-flight promises once the response is sent and a 5xx is exactly the
//      path that sends one immediately.
//   3. PostHog `$exception` event → PostHog Errors UI (grouped, with stack
//      traces and the user's session attached). No-ops when posthogKey is
//      empty (template default), so this is safe to leave wired up.
//
// 4xx are skipped — they're expected user mistakes (401 unauthenticated, etc.)
// and would drown out real bugs.

// Explicit, not the Nitro auto-import that every sibling also spells out. This
// file is the one that runs while a 500 is already in flight, so a symbol that
// resolves to `undefined` at runtime — the failure .claude/docs/gotchas.md
// documents — would throw inside the error handler and take the log line with
// the exception it was trying to record.
import { db } from '@nuxthub/db'

import { pathForLog, logEvent, withoutParams } from '../utils/log'
import { recordOpsEvent } from '../utils/ops'

export default defineNitroPlugin((nitro) => {
  nitro.hooks.hook('error', async (error, { event }) => {
    // Nitro 3 hands this hook an HTTPEvent, which has the Request but not h3 v1's
    // `event.path`/`event.method`.
    const requestPath = event ? new URL(event.req.url).pathname : undefined
    const status = (error as { statusCode?: number }).statusCode ?? 500
    if (status < 500) return

    const err = error as Error
    // Without the values of a failed query: they can be somebody's words.
    const message = withoutParams(err.message ?? '')
    const stack = err.stack && withoutParams(err.stack)
    logEvent('error', 'server_error', {
      status,
      message,
      // What D1 said. Drizzle's own message has the query and not the reason.
      cause: err.cause instanceof Error ? err.cause.message : undefined,
      stack, // Never event.path — the unsubscribe and magic-link routes carry a live
      // credential in their query string, and a 5xx is precisely when it is
      // still unspent. See server/utils/log.ts.
      path: pathForLog(requestPath),
      method: event?.req.method,
    })

    await recordOpsEvent(db, {
      kind: 'server_error',
      detail: `${status} ${message}`,
      path: pathForLog(requestPath),
    })

    let distinctId = 'server-anonymous'
    if (event) {
      try {
        const session = await getUserSession(event as Parameters<typeof getUserSession>[0])
        if (session?.user && 'id' in session.user && session.user.id != null) {
          distinctId = String(session.user.id)
        }
      } catch {
        // session lookup can fail on malformed requests; fall through
      }
    }

    void captureServerEvent({
      distinctId,
      event: '$exception',
      properties: {
        $exception_list: [
          {
            type: err.name || 'Error',
            value: message,
            mechanism: { handled: false, type: 'generic' },
            stacktrace: stack ? { type: 'raw', frames: [{ raw: stack }] } : undefined,
          },
        ],
        $exception_message: message,
        $exception_type: err.name || 'Error',
        // Never event.path — the unsubscribe and magic-link routes carry a live
        // credential in their query string, and a 5xx is precisely when it is
        // still unspent. See server/utils/log.ts.
        path: pathForLog(requestPath),
        method: event?.req.method,
        status,
      },
    })
  })
})
