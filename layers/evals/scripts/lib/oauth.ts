// OAuth against the local worker, over plain HTTP, with no browser and no app.
//
// The worker learns who is connecting from a single-use code the app writes to the
// shared database once someone has signed in there (mcp/src/signin.ts). Here the
// runner plays the app: it writes that row for the seeded user into the run's own
// database. Everything after that is the flow a real client goes through, so a
// broken sign-in shows up as an error in every run.

import type { DatabaseSync } from 'node:sqlite'

import { assertLocalUrl } from './local-url'

const REDIRECT_URI = 'http://127.0.0.1/callback'

const base64Url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url')
const sha256 = async (s: string) =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))

async function must(step: string, response: Response, status: number): Promise<Response> {
  if (response.status !== status)
    throw new Error(
      `OAuth ${step}: HTTP ${response.status}, expected ${status}: ${(await response.text()).slice(0, 300)}`,
    )
  return response
}

const cookiesOf = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((c) => c.split(';')[0]!)
    .join('; ')

export interface SigninSeam {
  openDb: () => DatabaseSync
  /** The worker's own hash for a connect code (mcp/src/signin.ts). */
  hashConnectCode: (code: string, requestId: string) => Promise<string>
}

/** What the app's /auth/mcp page does once someone is signed in. */
async function writeConnectCode(
  { openDb, hashConnectCode }: SigninSeam,
  userId: string,
  requestId: string,
): Promise<string> {
  const code = crypto.randomUUID().toUpperCase()
  const now = Math.floor(Date.now() / 1000)
  const hash = await hashConnectCode(code, requestId)
  const db = openDb()
  try {
    db.prepare(
      `INSERT INTO mcp_connect_codes (id, user_id, code_hash, expires_at, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?5)`,
    ).run(crypto.randomUUID(), userId, hash, now + 600, now)
  } finally {
    db.close()
  }
  return code
}

/** Register a client, sign the seeded user in, approve, and return an access token. */
export async function connect(
  workerOrigin: string,
  userId: string,
  seam: SigninSeam,
  clientName: string,
): Promise<string> {
  const { origin } = assertLocalUrl(workerOrigin)
  const manual = { redirect: 'manual' } as const

  const registered = await must(
    'registration',
    await fetch(`${origin}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: clientName,
        redirect_uris: [REDIRECT_URI],
        token_endpoint_auth_method: 'none',
      }),
    }),
    201,
  )
  const { client_id: clientId } = (await registered.json()) as { client_id: string }

  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)))
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    state: crypto.randomUUID(),
    code_challenge: base64Url(await sha256(verifier)),
    code_challenge_method: 'S256',
    resource: `${origin}/mcp`,
  })
  // The Location is the app's own address, production's by default. Only the
  // request id is read out of it; it is never followed.
  const started = await must('authorize', await fetch(`${origin}/authorize?${query}`, manual), 302)
  const requestId = new URL(started.headers.get('location') ?? '').searchParams.get('request')
  if (!requestId) throw new Error('OAuth authorize: no request id in the redirect to the app')
  const signinCookie = cookiesOf(started)

  const connectCode = await writeConnectCode(seam, userId, requestId)

  const callback = `${origin}/authorize/callback`
  const consent = await must(
    'consent',
    await fetch(`${callback}?${new URLSearchParams({ request: requestId, code: connectCode })}`, {
      ...manual,
      headers: { cookie: signinCookie },
    }),
    200,
  )
  const csrf = /name="csrf_token" value="([^"]+)"/.exec(await consent.text())?.[1]
  if (!csrf) throw new Error('OAuth consent: no csrf_token on the page')

  const approved = await must(
    'approval',
    await fetch(callback, {
      ...manual,
      method: 'POST',
      headers: { cookie: `${signinCookie}; ${cookiesOf(consent)}` },
      body: new URLSearchParams({ code: connectCode, csrf_token: csrf }),
    }),
    200,
  )
  const back = /url=([^"]+)"/.exec(await approved.text())?.[1]?.replaceAll('&amp;', '&')
  const code = back ? new URL(back).searchParams.get('code') : null
  if (!code) throw new Error('OAuth approval: no authorization code came back')

  const token = await must(
    'token',
    await fetch(`${origin}/token`, {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        code,
        code_verifier: verifier,
        resource: `${origin}/mcp`,
      }),
    }),
    200,
  )
  return ((await token.json()) as { access_token: string }).access_token
}
