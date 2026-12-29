// A signed-in write is accepted from the app's own pages and from clients that
// are not browsers, and refused when another origin's page sent it. The first
// half is the rule; the second drives server/middleware/auth.ts, so the rule is
// shown to run for the requests that carry a session and only for those.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { isCrossOriginWrite } from '../server/utils/cross-origin'
import { logEvent, pathForLog } from '../server/utils/log'
import { isPublicApiRequest, isSessionGatedPath } from '../server/utils/public-routes'
import { isSessionClearOnlyPath } from '../server/utils/session-guard'

const APP = 'https://app.example.com'

const request = (method: string, headers: Record<string, string> = {}, path = '/api/account') =>
  new Request(`${APP}${path}`, { method, headers: { host: 'app.example.com', ...headers } })

describe('isCrossOriginWrite', () => {
  it.each(['same-site', 'cross-site'])('is true for a write the browser calls %s', (site) => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(isCrossOriginWrite(request(method, { 'sec-fetch-site': site }))).toBe(true)
    }
  })

  it.each(['same-origin', 'none'])('is false for a write the browser calls %s', (site) => {
    expect(isCrossOriginWrite(request('POST', { 'sec-fetch-site': site, origin: APP }))).toBe(false)
  })

  it('never applies to a read, which another site may link to', () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      const headers = { 'sec-fetch-site': 'cross-site', origin: 'https://other.example' }
      expect(isCrossOriginWrite(request(method, headers))).toBe(false)
    }
  })

  it('falls back to Origin for a browser that does not send Sec-Fetch-Site', () => {
    const from = (origin: string) => isCrossOriginWrite(request('POST', { origin }))
    expect(from(APP)).toBe(false)
    expect(from('https://blog.example.com')).toBe(true)
    expect(from('https://app.example.com.evil.example')).toBe(true)
    expect(from('https://app.example.com:8443')).toBe(true)
    // A sandboxed frame, or a form on a no-referrer page.
    expect(from('null')).toBe(true)
  })

  it('accepts the app behind a proxy that changes the scheme or the host', () => {
    // TLS ends at the proxy: the page is https, the request arrives as http.
    const plain = new Request('http://my-app.localhost/api/account', {
      method: 'POST',
      headers: { host: 'my-app.localhost', origin: 'https://my-app.localhost' },
    })
    expect(isCrossOriginWrite(plain)).toBe(false)
    const rewritten = new Request('http://127.0.0.1:4123/api/account', {
      method: 'POST',
      headers: {
        host: '127.0.0.1:4123',
        origin: 'https://my-app.localhost',
        'sec-fetch-site': 'same-origin',
      },
    })
    expect(isCrossOriginWrite(rewritten)).toBe(false)
  })

  it('accepts a client that sends neither header: a native app, a script, a Worker', () => {
    expect(isCrossOriginWrite(request('POST', { authorization: 'Bearer token' }))).toBe(false)
  })
})

describe('the auth middleware', () => {
  type Handler = (event: unknown) => Promise<unknown>
  let middleware: Handler
  let session: { user?: { id: string }; issuedAt?: number } = {}
  const checkSession = vi.fn(async () => ({ valid: true, role: 'user' }))
  const limitSignedIn = vi.fn(async (_event: unknown, _userId: string) => {})

  const send = (req: Request) => {
    const { pathname, search } = new URL(req.url)
    return middleware({ req, path: pathname + search, method: req.method, context: {} })
  }

  beforeAll(async () => {
    vi.stubGlobal('defineEventHandler', (fn: Handler) => fn)
    vi.stubGlobal('createError', (input: { statusCode: number; message: string }) =>
      Object.assign(new Error(input.message), input),
    )
    vi.stubGlobal('rateLimit', async () => {})
    vi.stubGlobal('limitSignedIn', limitSignedIn)
    vi.stubGlobal('NATIVE_LIMITER', { limit: 30, windowSeconds: 60 })
    vi.stubGlobal('getUserSession', async () => session)
    vi.stubGlobal('clearUserSession', async () => {})
    vi.stubGlobal('checkSession', checkSession)
    vi.stubGlobal('db', {})
    vi.stubGlobal('SESSION_ROLE_CONTEXT_KEY', 'sessionRole')
    vi.stubGlobal('isSessionClearOnlyPath', isSessionClearOnlyPath)
    vi.stubGlobal('isPublicApiRequest', isPublicApiRequest)
    vi.stubGlobal('isSessionGatedPath', isSessionGatedPath)
    vi.stubGlobal('isCrossOriginWrite', isCrossOriginWrite)
    vi.stubGlobal('logEvent', logEvent)
    vi.stubGlobal('pathForLog', pathForLog)
    middleware = (await import('../server/middleware/auth')).default as unknown as Handler
  })

  afterAll(() => {
    vi.unstubAllGlobals()
  })

  beforeEach(() => {
    session = { user: { id: 'u1' }, issuedAt: 1 }
    checkSession.mockClear()
    limitSignedIn.mockReset()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  const SIBLING = { 'sec-fetch-site': 'same-site', origin: 'https://blog.example.com' }

  it.each(['/api/account/delete', '/api/feedback', '/api/auth/logout', '/api/_auth/session'])(
    'refuses a signed-in write to %s from a sibling subdomain',
    async (path) => {
      await expect(send(request('POST', SIBLING, path))).rejects.toMatchObject({ statusCode: 403 })
      expect(checkSession).not.toHaveBeenCalled()
    },
  )

  it("lets the app's own page write, and another site link to a read", async () => {
    const own = { 'sec-fetch-site': 'same-origin', origin: APP }
    await expect(send(request('POST', own))).resolves.toBeUndefined()
    await expect(send(request('GET', { 'sec-fetch-site': 'cross-site' }))).resolves.toBeUndefined()
  })

  it('leaves callers without a session alone', async () => {
    session = {}
    // Apple's callback is a form its own page posts; the Lax cookie stays behind.
    const apple = { 'sec-fetch-site': 'cross-site', origin: 'https://appleid.apple.com' }
    await expect(send(request('POST', apple, '/api/auth/apple'))).resolves.toBeUndefined()
    // One-click unsubscribe: a mail provider's server.
    await expect(
      send(request('POST', {}, '/api/email/unsubscribe?t=signed')),
    ).resolves.toBeUndefined()
  })

  it('lets a signed-in native client write', async () => {
    await expect(send(request('POST'))).resolves.toBeUndefined()
  })

  it('counts a gated call against the account, and stops at its refusal', async () => {
    await send(request('GET'))
    expect(limitSignedIn).toHaveBeenCalledWith(expect.anything(), 'u1')
    limitSignedIn.mockRejectedValueOnce(Object.assign(new Error('limited'), { statusCode: 429 }))
    await expect(send(request('GET'))).rejects.toMatchObject({ statusCode: 429 })
  })

  it.each(['/api/_auth/session', '/api/_nuxt_icon/lucide.json', '/api/auth/providers'])(
    'never counts the public route %s',
    async (path) => {
      await send(request('GET', {}, path))
      expect(limitSignedIn).not.toHaveBeenCalled()
    },
  )
})
