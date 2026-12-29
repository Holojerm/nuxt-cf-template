// The routes around linking a sign-in method, with Nitro's globals stubbed and
// a real D1 behind them: proving it is you and starting a link
// (POST /api/account/identities/confirm and /link), the shared provider callback (server/utils/oauth-callback.ts), and Apple's
// handler fed a faked, already-verified provider result, since the template has
// no Apple credentials to make a live call with.

import { env } from 'cloudflare:test'
import { drizzle } from 'drizzle-orm/d1'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import * as schema from '../server/db/schema'
import { IDENTITY_LINK_COOKIE, signLinkIntent } from '../server/utils/identity-link'
import { consumeMagicLinkToken, createMagicLinkToken } from '../server/utils/magic-link'
import { findIdentityOwner, linkIdentity } from '../server/utils/user-identities'

const completeOAuthSignIn = vi.fn(async (_event: unknown, _opts: unknown) => 'signed-in')
vi.mock('../server/utils/auth', () => ({
  completeOAuthSignIn: (event: unknown, opts: unknown) => completeOAuthSignIn(event, opts),
  redirectToLoginError: (_event: unknown, code: string) => ({ redirect: `/login?error=${code}` }),
  afterSignIn: async (_label: string, work: () => Promise<void>) => work(),
}))

const sendEmail = vi.fn(async (_mail: { to: string; subject: string; text: string }) => ({
  sent: true,
}))
vi.mock('../server/utils/email', () => ({ sendEmail: (mail: never) => sendEmail(mail) }))
const charged: { name: string; identifier?: string }[] = []
vi.mock('../server/utils/rate-limit', () => ({
  rateLimit: async (_event: unknown, limit: { name: string; identifier?: string }) =>
    void charged.push(limit),
}))

const db = drizzle(env.DB, { schema })
const PASSWORD = 'test-session-password-of-reasonable-length'

interface FakeEvent {
  method: string
  query: Record<string, string>
  cookies: Record<string, string>
  set: Record<string, { value: string; opts: Record<string, unknown> }>
  session: { user?: { id: string }; issuedAt?: number }
  body?: unknown
}

const fakeEvent = (over: Partial<FakeEvent> = {}): FakeEvent => ({
  method: 'GET',
  query: {},
  cookies: {},
  set: {},
  session: {},
  ...over,
})

let oauthConfig: Record<string, unknown> = {}
type Handler = (event: unknown) => Promise<unknown>
let linkStart: Handler
let askForMail: Handler
let callback: typeof import('../server/utils/oauth-callback')
let registerLinkProof: typeof import('../server/utils/link-proof').registerLinkProof
let clearLinkProofForTest: typeof import('../server/utils/link-proof').clearLinkProofForTest
let appleOptions: {
  onSuccess: (
    event: unknown,
    result: { user: unknown; payload: Record<string, unknown> },
  ) => unknown
}

beforeAll(async () => {
  vi.stubGlobal('db', db)
  vi.stubGlobal('defineEventHandler', (fn: Handler) => fn)
  vi.stubGlobal('useRuntimeConfig', () => ({
    sessionPassword: PASSWORD,
    oauth: oauthConfig,
    public: { appName: 'My App', appUrl: 'https://app.example/' },
  }))
  vi.stubGlobal('getQuery', (e: FakeEvent) => e.query)
  vi.stubGlobal('getCookie', (e: FakeEvent, name: string) => e.cookies[name])
  vi.stubGlobal('setCookie', (e: FakeEvent, name: string, value: string, opts = {}) => {
    e.set[name] = { value, opts }
  })
  vi.stubGlobal('deleteCookie', (e: FakeEvent, name: string) => {
    delete e.cookies[name]
    e.set[name] = { value: '', opts: { deleted: true } }
  })
  vi.stubGlobal('sendRedirect', (_e: FakeEvent, url: string) => ({ redirect: url }))
  vi.stubGlobal('getUserSession', async (e: FakeEvent) => e.session)
  vi.stubGlobal('requireUserSession', async (e: FakeEvent) => {
    if (!e.session.user) throw Object.assign(new Error('Unauthorized'), { statusCode: 401 })
    return e.session
  })
  vi.stubGlobal('readValidatedBody', async (e: FakeEvent, parse: (b: unknown) => unknown) =>
    parse(e.body),
  )
  vi.stubGlobal('createError', (opts: { message: string }) =>
    Object.assign(new Error(opts.message), opts),
  )
  vi.stubGlobal('defineOAuthAppleEventHandler', (opts: typeof appleOptions) => {
    appleOptions = opts
    return () => undefined
  })

  // This file's mocks and registry, not ones an earlier file in the worker loaded.
  vi.resetModules()
  linkStart = (await import('../server/api/account/identities/link.post'))
    .default as unknown as Handler
  askForMail = (await import('../server/api/account/identities/confirm.post'))
    .default as unknown as Handler
  ;({ registerLinkProof, clearLinkProofForTest } = await import('../server/utils/link-proof'))
  callback = await import('../server/utils/oauth-callback')
  await import('../server/api/auth/apple')
})

beforeEach(async () => {
  completeOAuthSignIn.mockClear()
  sendEmail.mockReset().mockResolvedValue({ sent: true })
  charged.length = 0
  clearLinkProofForTest()
  oauthConfig = {
    apple: { clientId: 'c', teamId: 't', keyId: 'k', privateKey: 'p', redirectURL: 'https://x/a' },
  }
  await env.DB.exec('DELETE FROM user_identities')
  await env.DB.exec('DELETE FROM magic_link_tokens')
  await env.DB.exec('DELETE FROM audit_log')
  await env.DB.exec('DELETE FROM users')
  await db.insert(schema.users).values([
    { id: 'u1', email: 'ada@example.com', name: 'Ada' },
    { id: 'u2', email: 'grace@example.com', name: 'Grace' },
  ])
})

async function intentCookie(userId: string, provider = 'apple', ttl = 600) {
  const now = Math.floor(Date.now() / 1000)
  return signLinkIntent(PASSWORD, {
    userId,
    provider,
    issuedAt: now,
    provenAt: now,
    expiresAt: now + ttl,
  })
}

const appleProfile = {
  provider: 'apple',
  subject: 'apple-001',
  email: 'x7k2@privaterelay.appleid.com',
}

const as = (userId: string, body: Record<string, unknown>) =>
  fakeEvent({ method: 'POST', body, session: { user: { id: userId }, issuedAt: 123 } })

/** Ask for the mail and read the proof out of it, as the person opening it would. */
async function mailedProof(userId = 'u1', provider = 'apple'): Promise<string> {
  await askForMail(as(userId, { provider }))
  const { text } = sendEmail.mock.calls.at(-1)![0]
  const link = text.match(/https:\/\/app\.example\/account#token=([\w-]+)&(?:amp;)?for=(\w+)/)!
  expect(link[2]).toBe(provider)
  return link[1]!
}

const REFUSED = { statusCode: 403, data: { code: 'confirm_required' } }

/** Refused, and with no intent cookie the provider's callback could finish. */
async function refused(event: FakeEvent) {
  await expect(linkStart(event)).rejects.toMatchObject(REFUSED)
  expect(event.set[IDENTITY_LINK_COOKIE]).toBeUndefined()
}

describe('POST /api/account/identities/link', () => {
  it('cannot be started signed out', async () => {
    const event = fakeEvent({ method: 'POST', body: { provider: 'apple' } })
    await expect(linkStart(event)).rejects.toMatchObject({ statusCode: 401 })
    expect(event.set[IDENTITY_LINK_COOKIE]).toBeUndefined()
  })

  it('refuses a provider that is not configured, without spending the proof', async () => {
    oauthConfig.google = { clientId: 'c', clientSecret: 's' }
    const proof = await mailedProof('u1', 'google')
    delete oauthConfig.google
    const event = as('u1', { provider: 'google', proof })
    await expect(linkStart(event)).rejects.toMatchObject({ statusCode: 400 })
    oauthConfig.google = { clientId: 'c', clientSecret: 's' }
    expect(await linkStart(event)).toEqual({ url: '/api/auth/google?link=1' })
  })

  it('refuses a session alone, and a proof nobody was given', async () => {
    await refused(as('u1', { provider: 'apple' }))
    await refused(as('u1', { provider: 'apple', proof: '' }))
    await refused(as('u1', { provider: 'apple', proof: 'x'.repeat(43) }))
  })

  it('takes a mailed proof once, for a cookie that survives Apple’s cross-site POST', async () => {
    const proof = await mailedProof()
    expect(sendEmail.mock.calls[0]![0]).toMatchObject({
      to: 'ada@example.com',
      subject: 'Confirm it’s you to link Apple to My App',
    })
    const event = as('u1', { provider: 'apple', proof })
    expect(await linkStart(event)).toEqual({ url: '/api/auth/apple?link=1' })
    // The hour outlasts the ten minutes the intent inside it lives.
    expect(event.set[IDENTITY_LINK_COOKIE]?.opts).toMatchObject({
      httpOnly: true,
      secure: true,
      sameSite: 'none',
      path: '/api/auth/',
      maxAge: 3600,
    })
    await refused(as('u1', { provider: 'apple', proof }))
  })

  it('gives a proof sent twice at once to one of the two', async () => {
    const proof = await mailedProof()
    const starts = await Promise.allSettled([
      linkStart(as('u1', { provider: 'apple', proof })),
      linkStart(as('u1', { provider: 'apple', proof })),
    ])
    expect(starts.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected'])
  })

  it('refuses another account’s proof and one for another provider, and spends neither', async () => {
    oauthConfig.google = { clientId: 'c', clientSecret: 's' }
    const proof = await mailedProof()
    await refused(as('u2', { provider: 'apple', proof }))
    await refused(as('u1', { provider: 'google', proof }))
    await linkStart(as('u1', { provider: 'apple', proof }))
  })

  it('refuses an expired proof', async () => {
    const proof = await mailedProof()
    await env.DB.exec('UPDATE magic_link_tokens SET expires_at = 1')
    await refused(as('u1', { provider: 'apple', proof }))
  })

  it('keeps mailed proofs and sign-in links apart, both ways', async () => {
    const proof = await mailedProof()
    expect(await consumeMagicLinkToken(db, proof)).toEqual({ ok: false, reason: 'invalid' })
    const { token } = await createMagicLinkToken(db, { email: 'ada@example.com' })
    await refused(as('u1', { provider: 'apple', proof: token }))
    expect(await consumeMagicLinkToken(db, token)).toMatchObject({ ok: true })
  })

  it('charges both routes to the account, not the address it calls from', async () => {
    await linkStart(as('u1', { provider: 'apple', proof: await mailedProof() }))
    expect(charged).toMatchObject([
      { name: 'identity-link-mail', identifier: 'u1' },
      { name: 'identity-link', identifier: 'u1' },
    ])
  })

  it('links, from the mail to the provider’s callback', async () => {
    const start = as('u1', { provider: 'apple', proof: await mailedProof() })
    await linkStart(start)
    const event = fakeEvent({
      method: 'POST',
      cookies: { [IDENTITY_LINK_COOKIE]: start.set[IDENTITY_LINK_COOKIE]!.value },
    })
    expect(
      await callback.finishOAuth(event as never, { profile: appleProfile, emailVerified: false }),
    ).toEqual({ redirect: '/account?linked=apple' })
    expect(await findIdentityOwner(db, 'apple', 'apple-001')).toBe('u1')
  })
})

describe('POST /api/account/identities/confirm', () => {
  it('mails the address on the account, and leaves no live token when the mail fails', async () => {
    sendEmail.mockResolvedValue({ sent: false })
    await expect(askForMail(as('u1', { provider: 'apple' }))).rejects.toMatchObject({
      statusCode: 503,
    })
    expect(await db.query.magicLinkTokens.findMany()).toEqual([])
  })

  it('stops at the mailbox’s mail budget', async () => {
    for (let i = 0; i < 5; i++) await askForMail(as('u1', { provider: 'apple' }))
    await expect(askForMail(as('u1', { provider: 'apple' }))).rejects.toMatchObject({
      statusCode: 429,
      data: { code: 'mail_limit' },
    })
    expect(sendEmail).toHaveBeenCalledTimes(5)
  })

  it('mails nothing for a provider that is not configured', async () => {
    await expect(askForMail(as('u1', { provider: 'github' }))).rejects.toMatchObject({
      statusCode: 400,
    })
    expect(sendEmail).not.toHaveBeenCalled()
  })
})

describe('an account whose feature can prove a credential', () => {
  const spend = vi.fn(async (_db: unknown, _scope: unknown, proof: string) => proof === GOOD)
  const GOOD = 'g'.repeat(43)
  const contribute = () =>
    registerLinkProof({
      key: 'test',
      holds: async (_db, userId) => userId === 'u1',
      page: (provider) => `/prove?provider=${provider}`,
      spend,
    })

  it('gives that proof, and is not mailed one', async () => {
    contribute()
    await expect(askForMail(as('u1', { provider: 'apple' }))).rejects.toMatchObject({
      statusCode: 409,
      data: { code: 'confirm_with_credential' },
    })
    await refused(as('u1', { provider: 'apple', proof: 'b'.repeat(43) }))
    await linkStart(as('u1', { provider: 'apple', proof: GOOD }))
    expect(spend).toHaveBeenLastCalledWith(
      expect.anything(),
      { userId: 'u1', provider: 'apple' },
      GOOD,
    )
  })

  it('cannot use a link mailed before it held the credential', async () => {
    const proof = await mailedProof()
    contribute()
    await refused(as('u1', { provider: 'apple', proof }))
  })

  it('changes nothing for an account without one', async () => {
    contribute()
    await linkStart(as('u2', { provider: 'apple', proof: await mailedProof('u2') }))
  })
})

describe('the provider callback', () => {
  it('signs in as usual when no link intent came back', async () => {
    const event = fakeEvent({ method: 'POST' })
    expect(
      await callback.finishOAuth(event as never, { profile: appleProfile, emailVerified: true }),
    ).toBe('signed-in')
    expect(completeOAuthSignIn).toHaveBeenCalledTimes(1)
  })

  it('links to the intent user with no session cookie (Apple), whatever the address', async () => {
    const event = fakeEvent({
      method: 'POST',
      cookies: { [IDENTITY_LINK_COOKIE]: await intentCookie('u1') },
    })
    const result = await callback.finishOAuth(event as never, {
      profile: appleProfile,
      emailVerified: false,
    })
    expect(result).toEqual({ redirect: '/account?linked=apple' })
    expect(completeOAuthSignIn).not.toHaveBeenCalled()
    expect(await findIdentityOwner(db, 'apple', 'apple-001')).toBe('u1')
    expect(event.set[IDENTITY_LINK_COOKIE]?.opts).toMatchObject({ deleted: true })
  })

  it('refuses when the identity already belongs to another account', async () => {
    await linkIdentity(db, 'u2', { provider: 'apple', subject: 'apple-001' })
    const event = fakeEvent({
      method: 'POST',
      cookies: { [IDENTITY_LINK_COOKIE]: await intentCookie('u1') },
    })
    const result = await callback.finishOAuth(event as never, {
      profile: appleProfile,
      emailVerified: true,
    })
    expect(result).toEqual({ redirect: '/account?link_error=taken' })
    expect(await findIdentityOwner(db, 'apple', 'apple-001')).toBe('u2')
  })

  it('reports an expired link as expired, never as a sign-in that would make a second account', async () => {
    const event = fakeEvent({
      method: 'POST',
      cookies: { [IDENTITY_LINK_COOKIE]: await intentCookie('u1', 'apple', -1) },
    })
    const result = await callback.finishOAuth(event as never, {
      profile: appleProfile,
      emailVerified: true,
    })
    expect(result).toEqual({ redirect: '/account?link_error=expired' })
    expect(completeOAuthSignIn).not.toHaveBeenCalled()
    expect(await findIdentityOwner(db, 'apple', 'apple-001')).toBeNull()
    expect(event.set[IDENTITY_LINK_COOKIE]?.opts).toMatchObject({ deleted: true })
  })

  it('treats an intent for a different provider the same way', async () => {
    const event = fakeEvent({
      cookies: { [IDENTITY_LINK_COOKIE]: await intentCookie('u1', 'google') },
    })
    const result = await callback.finishOAuth(event as never, {
      profile: appleProfile,
      emailVerified: true,
    })
    expect(result).toEqual({ redirect: '/account?link_error=expired' })
    expect(completeOAuthSignIn).not.toHaveBeenCalled()
    expect(await findIdentityOwner(db, 'apple', 'apple-001')).toBeNull()
  })

  it('treats a tampered intent cookie the same way', async () => {
    const event = fakeEvent({ cookies: { [IDENTITY_LINK_COOKIE]: 'not-a-signed-intent' } })
    const result = await callback.finishOAuth(event as never, {
      profile: appleProfile,
      emailVerified: true,
    })
    expect(result).toEqual({ redirect: '/account?link_error=expired' })
    expect(completeOAuthSignIn).not.toHaveBeenCalled()
  })

  it('finishes no link from an intent that never had a proof', async () => {
    const now = Math.floor(Date.now() / 1000)
    const unproven = { userId: 'u1', provider: 'apple', issuedAt: now, expiresAt: now + 600 }
    const event = fakeEvent({
      method: 'POST',
      cookies: { [IDENTITY_LINK_COOKIE]: await signLinkIntent(PASSWORD, unproven as never) },
    })
    const result = await callback.finishOAuth(event as never, {
      profile: appleProfile,
      emailVerified: true,
    })
    expect(result).toEqual({ redirect: '/account?link_error=expired' })
    expect(completeOAuthSignIn).not.toHaveBeenCalled()
    expect(await findIdentityOwner(db, 'apple', 'apple-001')).toBeNull()
  })

  it('drops a pending link when a plain sign-in starts, and keeps it for ?link=1', async () => {
    const inner = vi.fn(() => 'started')
    const wrapped = callback.withLinkAwareStart(inner)

    const plain = fakeEvent({ cookies: { [IDENTITY_LINK_COOKIE]: 'x' } })
    wrapped(plain as never)
    expect(plain.cookies[IDENTITY_LINK_COOKIE]).toBeUndefined()

    const link = fakeEvent({ query: { link: '1' }, cookies: { [IDENTITY_LINK_COOKIE]: 'x' } })
    wrapped(link as never)
    expect(link.cookies[IDENTITY_LINK_COOKIE]).toBe('x')
    expect(inner).toHaveBeenCalledTimes(2)
  })
})

describe('Sign in with Apple, from a faked verified id_token', () => {
  it('maps sub, the stringly email_verified claim, and the one-time name', async () => {
    const event = fakeEvent({ method: 'POST' })
    await appleOptions.onSuccess(event, {
      user: JSON.stringify({ name: { firstName: 'Grace', lastName: 'Hopper' } }),
      payload: { sub: 'apple-001', email: appleProfile.email, email_verified: 'true' },
    })
    expect(completeOAuthSignIn.mock.calls[0]?.[1]).toEqual({
      profile: { ...appleProfile, name: 'Grace Hopper', avatarUrl: null },
      emailVerified: true,
    })
  })

  it('treats email_verified "false" as unverified', async () => {
    await appleOptions.onSuccess(fakeEvent({ method: 'POST' }), {
      user: undefined,
      payload: { sub: 'apple-001', email: appleProfile.email, email_verified: 'false' },
    })
    expect(completeOAuthSignIn.mock.calls[0]?.[1]).toMatchObject({ emailVerified: false })
  })
})
