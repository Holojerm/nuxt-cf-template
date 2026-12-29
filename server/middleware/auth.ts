// Server middleware — runs on every request: throttle the sign-in surface,
// refuse a signed-in write another origin sent and a session its account has
// revoked, then require a session under /api/ unless the route is public, and
// cap how many gated calls one account makes.

export default defineEventHandler(async (event) => {
  // Public-route rules match the bare path.
  const path = event.path.split('?')[0] ?? ''

  // Throttled here, not per handler: defineOAuthGitHubEventHandler owns its whole
  // request, so OAuth routes have no hook for a limit. The numbers come from
  // NATIVE_LIMITER because rateLimit() delegates to the native binding only for
  // numbers matching wrangler.toml; typing `25` would silently drop that first
  // check and leave only the D1 count. To change it, change NATIVE_LIMITER and
  // `[[ratelimits]]` together.
  if (path.startsWith('/api/auth/')) {
    await rateLimit(event, {
      name: 'auth',
      limit: NATIVE_LIMITER.limit,
      windowSeconds: NATIVE_LIMITER.windowSeconds,
    })
  }

  // Revocation runs BEFORE the public-route bail-out: a sealed cookie has no
  // server record, so this is the only place a revoked session is caught, and it
  // must cover /api/_auth/session or a deleted account's other browser renders
  // signed-in forever. Scoped to /api/ and to requests carrying a session (pages
  // learn on their next API call), so it costs one indexed read per authenticated
  // API call (session-guard.ts on why it is not cached).
  const session = path.startsWith('/api/') ? await getUserSession(event) : null
  if (session?.user) {
    // Before the public-route bail-out too: a public write (sign-out, feedback)
    // acts as whoever the cookie names. Why only with a session: cross-origin.ts.
    if (isCrossOriginWrite(event.req)) {
      logEvent('warn', 'cross_origin_write_refused', {
        path: pathForLog(path),
        origin: event.req.headers.get('origin'),
      })
      throw createError({ statusCode: 403, message: 'Cross-origin request refused' })
    }

    const verdict = await checkSession(db, {
      userId: session.user.id,
      issuedAt: session.issuedAt,
    })
    if (!verdict.valid) {
      logEvent('warn', 'session_revoked', { reason: verdict.reason })
      // Clear it so the browser stops presenting a dead credential. During SSR
      // (/login's `useFetch` is an internal h3 event) Nuxt does not forward this
      // Set-Cookie to the outer response, so the clear lands on the next real
      // request; nothing depends on it arriving.
      await clearUserSession(event)

      // Which paths must NOT be aborted: see isSessionClearOnlyPath().
      if (!isSessionClearOnlyPath(path, event.method)) {
        throw createError({ statusCode: 401, message: 'Unauthorized' })
      }
    } else {
      // Hand the row on so requireAdmin() does not re-read the same primary key.
      event.context[SESSION_ROLE_CONTEXT_KEY] = verdict.role
    }
  }

  // Public routes (server/utils/public-routes.ts: core's plus whatever a feature
  // or fork registered). Rules are method-scoped, so a public GET never makes a
  // later POST public. List: .claude/docs/auth.md › Public API surface.
  if (isPublicApiRequest(path, event.method)) {
    return
  }

  // Everything else under /api/, and any registerSessionGatedPrefixes() prefix, needs a session.
  if (isSessionGatedPath(path)) {
    const gateSession = session ?? (await getUserSession(event))
    if (!gateSession.user) {
      throw createError({
        statusCode: 401,
        message: 'Unauthorized',
      })
    }
    // Only gated calls: refusing a public one (the session endpoint, icons) would
    // sign the browser out or break its page.
    await limitSignedIn(event, gateSession.user.id)
  }
})
