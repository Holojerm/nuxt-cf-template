// The MCP worker's consent step (mcp/src/authorize.ts), from the app's code to
// the hop back to the client. The OAuth provider is a stub: what is under test
// is how the approved browser leaves, since Chrome holds every redirect after
// the consent form's POST to its `form-action`.

import { env } from 'cloudflare:test'
import { drizzle } from 'drizzle-orm/d1'
import { beforeEach, describe, expect, it } from 'vitest'

import { defaultHandler } from '../mcp/src/authorize'
import type { Env } from '../mcp/src/env'
import { SIGNIN_COOKIE, beginSignin } from '../mcp/src/signin'
import * as schema from '../server/db/schema'
import { mintConnectCode } from '../server/utils/mcp-connect'

const db = drizzle(env.DB, { schema })
const USER = 'user-1'
const WEB = 'https://chatgpt.com/connector/oauth/abc'
const NATIVE = 'cursor://anysphere.cursor-mcp/oauth/callback'

const provider = {
  async parseAuthRequest(request: Request) {
    const q = new URL(request.url).searchParams
    return {
      responseType: 'code',
      clientId: q.get('client_id')!,
      redirectUri: q.get('redirect_uri')!,
      state: q.get('state') ?? '',
      scope: [],
    }
  },
  async lookupClient() {
    return { clientName: 'Test Client' }
  },
  async completeAuthorization(opts: { request: { redirectUri: string; state: string } }) {
    const url = new URL(opts.request.redirectUri)
    url.searchParams.set('code', 'grant-1')
    url.searchParams.set('state', opts.request.state)
    return { redirectTo: url.toString() }
  },
}
const workerEnv = { DB: env.DB, OAUTH_PROVIDER: provider } as unknown as Env

const cookieOf = (setCookie: string) => setCookie.split(';')[0]!

/** Sign in at the app, approve on the consent page, and return both responses. */
async function approve(redirectUri: string) {
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: 'abc',
    redirect_uri: redirectUri,
    state: 'x+y',
  }).toString()
  const { requestId, cookie } = await beginSignin(query)
  const signin = cookieOf(cookie)
  const code = await mintConnectCode(db, { userId: USER, requestId })

  const consent = await defaultHandler.fetch(
    new Request(`https://mcp.test/authorize/callback?request=${requestId}&code=${code}`, {
      headers: { cookie: signin },
    }),
    workerEnv,
  )
  const csrf = cookieOf(consent.headers.get('Set-Cookie')!)
  const done = await defaultHandler.fetch(
    new Request('https://mcp.test/authorize/callback', {
      method: 'POST',
      headers: { cookie: `${signin}; ${csrf}` },
      body: new URLSearchParams({ code, csrf_token: csrf.split('=')[1]! }),
    }),
    workerEnv,
  )
  return { consent, done }
}

beforeEach(async () => {
  await env.DB.exec('DELETE FROM mcp_connect_codes')
  await env.DB.exec('DELETE FROM users')
  await db
    .insert(schema.users)
    .values({ id: USER, email: 'ada@example.com', name: 'Ada', referralCode: 'ADA22222' })
})

describe('approving a web client', () => {
  it('lets the consent form post only to this worker', async () => {
    const { consent } = await approve(WEB)
    expect(consent.status).toBe(200)
    expect(consent.headers.get('Content-Security-Policy')).toMatch(/form-action 'self'$/)
  })

  it('leaves by a page that refreshes to the client, not by a redirect', async () => {
    const { done } = await approve(WEB)
    expect(done.status).toBe(200)
    expect(done.headers.get('Location')).toBeNull()
    expect(done.headers.get('Cache-Control')).toBe('no-store')
    expect(done.headers.get('Set-Cookie')).toBe(
      `${SIGNIN_COOKIE}=; HttpOnly; Secure; Path=/; SameSite=Lax; Max-Age=0`,
    )

    const html = await done.text()
    const href = `${WEB}?code=grant-1&amp;state=x%2By`
    expect(html).toContain(`<meta http-equiv="refresh" content="0;url=${href}" />`)
    expect(html).toContain(`<a href="${href}">Continue to chatgpt.com</a>`)
  })

  it('spends the code, so the page cannot be replayed into a second grant', async () => {
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: 'abc',
      redirect_uri: WEB,
    })
    const { requestId, cookie } = await beginSignin(query.toString())
    const code = await mintConnectCode(db, { userId: USER, requestId })
    const signin = cookieOf(cookie)
    const post = () =>
      defaultHandler.fetch(
        new Request('https://mcp.test/authorize/callback', {
          method: 'POST',
          headers: { cookie: `${signin}; __Host-CSRF_TOKEN=t` },
          body: new URLSearchParams({ code, csrf_token: 't' }),
        }),
        workerEnv,
      )
    expect((await post()).status).toBe(200)
    expect((await post()).status).toBe(400)
  })
})

describe('approving a native client', () => {
  it('allows its scheme as a form target', async () => {
    const { consent } = await approve(NATIVE)
    expect(consent.headers.get('Content-Security-Policy')).toMatch(/form-action 'self' cursor:$/)
  })

  it('keeps the 302 to its scheme', async () => {
    const { done } = await approve(NATIVE)
    expect(done.status).toBe(302)
    expect(done.headers.get('Location')).toBe(`${NATIVE}?code=grant-1&state=x%2By`)
  })
})
