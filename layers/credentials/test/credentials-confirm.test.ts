// Adding a way to sign in takes a proof beyond the session. Driven through the
// real routes and the browser's own ceremony code, with a software authenticator
// and real D1: what is refused, what is spent, and what still works.

import { env } from 'cloudflare:test'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { CeremonyDeps } from '../app/utils/passkey-ceremony'
import {
  confirmWithPasskey,
  createAccountWithPasskey,
  registerPasskey,
} from '../app/utils/passkey-ceremony'
import {
  CONFIRMATION_TTL_SECONDS,
  hasConfirmation,
  issueConfirmation,
  spendConfirmation,
} from '../server/utils/credentials-confirm'
import { registerCredentialsExtensions } from '../server/utils/credentials-extensions'
import { CREDENTIALS_LIMITS } from '../server/utils/credentials-limits'
import { listPasskeys, removePasskey, savePasskey } from '../server/utils/credentials-passkeys'
import {
  hashNewPassword,
  passwordUpsert,
  verifyProofForUser,
} from '../server/utils/credentials-password'
import { startSignUp } from '../server/utils/credentials-signup'
import { CREDENTIAL_TOKEN_TTL_SECONDS } from '../server/utils/credentials-tokens'
import type {
  CredentialsConfirmMethod,
  CredentialsSignInMethod,
} from '../shared/utils/credentials-schemas'
import { linkProofFor } from '#server/utils/link-proof'
import { addUser, db, fakeHasher, KDF, proofOf, resetCredentialTables } from './lib/fixtures'
import { createSoftAuthenticator } from './lib/soft-authenticator'
import type { SoftAuthenticator } from './lib/soft-authenticator'
import { authenticateHandler, ORIGIN, registerHandler, RP_ID } from './lib/webauthn-handlers'
import type { TestEvent } from './lib/webauthn-handlers'

const sendEmail = vi.fn(async (_mail: { to: string; subject: string; text: string }) => ({
  sent: true,
}))
const charged: { name: string; identifier?: string }[] = []

vi.mock('@nuxthub/db', async () => {
  const { drizzle } = await import('drizzle-orm/d1')
  const schema = await import('~~/server/db/schema')
  return { db: drizzle(env.DB, { schema }) }
})
// Only sign-up reaches it here: the account the mailed token names, made on the spot.
vi.mock('#server/utils/auth', () => ({
  establishSession: async (_event: unknown, { profile }: { profile: { email: string } }) => {
    await addUser('new', profile.email)
    return { user: { id: 'new' }, created: true }
  },
}))
vi.mock('#server/utils/email', () => ({ sendEmail }))
vi.mock('#server/utils/rate-limit', () => ({
  rateLimit: async (_event: unknown, limit: { name: string; identifier?: string }) =>
    void charged.push(limit),
}))
vi.mock('#server/utils/request-event', () => ({
  h3Event: (event: unknown) => event,
  requestEvent: (event: unknown) => event,
}))

const hasher = fakeHasher()
type Handler = (event: TestEvent) => Promise<unknown>
const routes: Record<string, Handler> = {}
let layerOn = true
let signedInAs = { id: 'u1', email: 'ada@example.com' }

beforeAll(async () => {
  vi.stubGlobal('defineEventHandler', (fn: Handler) => fn)
  vi.stubGlobal('defineWebAuthnAuthenticateEventHandler', authenticateHandler)
  vi.stubGlobal('defineWebAuthnRegisterEventHandler', registerHandler)
  vi.stubGlobal('requireUserSession', async () => ({ user: signedInAs }))
  vi.stubGlobal('readValidatedBody', async (event: TestEvent, parse: (v: unknown) => unknown) =>
    parse(event.body),
  )
  vi.stubGlobal('createError', (input: { statusCode: number }) =>
    Object.assign(new Error(String(input.statusCode)), input),
  )
  vi.stubGlobal('useRuntimeConfig', () => ({
    public: {
      appName: 'My App',
      appUrl: 'https://app.example/',
      credentials: { enabled: layerOn, primary: false, prf: false, iterations: 600_000 },
    },
  }))
  vi.stubGlobal('hashPassword', hasher.hash)
  vi.stubGlobal('verifyPassword', hasher.verify)
  vi.resetModules()
  const load = async (path: string, module: Promise<{ default: unknown }>) => {
    routes[path] = (await module).default as Handler
  }
  await load(
    '/api/credentials/confirm',
    import('../server/api/credentials/confirm/index.post') as never,
  )
  await load(CONFIRM_PASSKEY, import('../server/api/credentials/confirm/passkey.post') as never)
  await load(
    '/api/credentials/confirm/link',
    import('../server/api/credentials/confirm/link.post') as never,
  )
  await load(REGISTER, import('../server/api/credentials/passkeys/register.post') as never)
  await load(
    '/api/credentials/password/first',
    import('../server/api/credentials/password/first.post') as never,
  )
  await load(SIGN_UP, import('../server/api/auth/credentials/verify-passkey.post') as never)
  await load(SIGN_IN, import('../server/api/auth/credentials/passkey.post') as never)
})

afterAll(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

const CONFIRM_PASSKEY = '/api/credentials/confirm/passkey'
const REGISTER = '/api/credentials/passkeys/register'
const SIGN_UP = '/api/auth/credentials/verify-passkey'
const SIGN_IN = '/api/auth/credentials/passkey'
const NOW = Date.parse('2026-12-29T12:00:00Z')

const post = <T>(url: string, body: Record<string, unknown>) =>
  routes[url]!({ body, context: {} }) as Promise<T>

const depsFor = (authenticator: SoftAuthenticator): CeremonyDeps => ({
  post,
  startRegistration: authenticator.startRegistration,
  startAuthentication: authenticator.startAuthentication,
  rpId: RP_ID,
})

/** What `$fetch` would show the page: the status and the code, whichever createError made it. */
async function refusal(work: Promise<unknown>) {
  const error = (await work.then(
    () => {
      throw new Error('expected a refusal')
    },
    (thrown) => thrown,
  )) as { status?: number; statusCode?: number; data?: { code?: string } }
  return { status: error.statusCode ?? error.status, code: error.data?.code }
}
const NOT_CONFIRMED = { status: 403, code: 'confirm_required' }

const addPasskey = async (confirmation: string, authenticator?: SoftAuthenticator) => {
  const device = authenticator ?? (await createSoftAuthenticator({ origin: ORIGIN, rpId: RP_ID }))
  return registerPasskey(depsFor(device), {
    endpoint: REGISTER,
    user: { userName: signedInAs.email, label: 'New one', confirmation },
    prf: false,
  })
}
const addPassword = (confirmation?: string) =>
  post('/api/credentials/password/first', { ...KDF, proof: proofOf('n'), confirmation })

const confirmWithPassword = async (method: CredentialsConfirmMethod, proof = proofOf('p')) =>
  (await post<{ confirmation: string }>('/api/credentials/confirm', { method, proof })).confirmation

/** Give an account a passkey the way an earlier visit would have. */
async function ownPasskey(userId = 'u1') {
  const authenticator = await createSoftAuthenticator({ origin: ORIGIN, rpId: RP_ID })
  const confirmation = await issueConfirmation(db, { userId, method: 'passkey' })
  await addPasskey(confirmation, authenticator)
  return authenticator
}
const givePassword = async (userId = 'u1') =>
  passwordUpsert(db, userId, await hashNewPassword(hasher, { ...KDF, proof: proofOf('p') }))

/** Ask for the mailed link and read the token out of the mail. */
async function mailedToken(method: CredentialsSignInMethod): Promise<string> {
  await post('/api/credentials/confirm/link', { method })
  const { text } = sendEmail.mock.calls.at(-1)![0]
  const link = text.match(/#token=([\w-]+)&(?:amp;)?for=(\w+)/)!
  expect(link[2]).toBe(method)
  return link[1]!
}

const passwordOf = (userId: string, proof: string) => verifyProofForUser(db, hasher, userId, proof)

beforeEach(async () => {
  await resetCredentialTables()
  await addUser('u1', 'ada@example.com')
  await addUser('u2', 'grace@example.com')
  signedInAs = { id: 'u1', email: 'ada@example.com' }
  layerOn = true
  sendEmail.mockReset().mockResolvedValue({ sent: true })
  charged.length = 0
})

const as = async <T>(id: string, email: string, work: () => Promise<T>): Promise<T> => {
  const before = signedInAs
  signedInAs = { id, email }
  try {
    return await work()
  } finally {
    signedInAs = before
  }
}

describe('a session alone', () => {
  it('adds nothing, whatever the account already has', async () => {
    const check = async () => {
      const count = (await listPasskeys(db, 'u1')).length
      expect(await refusal(addPasskey(''.padEnd(43, 'x')))).toEqual(NOT_CONFIRMED)
      const bare = { userName: 'ada@example.com', label: 'x' }
      for (const verify of [false, true]) {
        const body = { user: bare, verify, attemptId: 'a', response: {} }
        expect(await refusal(post(REGISTER, body))).toEqual(NOT_CONFIRMED)
      }
      expect(await refusal(addPassword())).toEqual(NOT_CONFIRMED)
      expect(await listPasskeys(db, 'u1')).toHaveLength(count)
    }
    await check()
    await ownPasskey()
    await check()
    expect(await passwordOf('u1', proofOf('n'))).toBe('no_password')
    await givePassword()
    await check()
    expect(sendEmail).toHaveBeenCalledTimes(1) // ownPasskey()'s own notice
  })

  it('is refused before the authenticator is asked, so no orphan passkey is made', async () => {
    const device = await createSoftAuthenticator({ origin: ORIGIN, rpId: RP_ID })
    expect(await refusal(addPasskey(proofOf('x'), device))).toEqual(NOT_CONFIRMED)
    expect(device.seen).toEqual([])
  })
})

describe('the current password', () => {
  beforeEach(() => givePassword())

  it('adds a passkey, once', async () => {
    const confirmation = await confirmWithPassword('passkey')
    await addPasskey(confirmation)
    expect(await listPasskeys(db, 'u1')).toHaveLength(1)
    expect(await refusal(addPasskey(confirmation))).toEqual(NOT_CONFIRMED)
    expect(await listPasskeys(db, 'u1')).toHaveLength(1)
  })

  it('is refused when wrong, and charges the budget the unlock route charges', async () => {
    expect(await refusal(confirmWithPassword('passkey', proofOf('w')))).toEqual({
      status: 403,
      code: 'wrong_password',
    })
    expect(charged).toEqual([{ ...CREDENTIALS_LIMITS.unlock, identifier: 'u1' }])
  })

  it('confirms for its own account only', async () => {
    const confirmation = await confirmWithPassword('passkey')
    await as('u2', 'grace@example.com', async () => {
      expect(await refusal(addPasskey(confirmation))).toEqual(NOT_CONFIRMED)
    })
    expect(await listPasskeys(db, 'u2')).toEqual([])
    // The other account's try did not spend it.
    await addPasskey(confirmation)
  })

  it('leaves the confirmation unspent when the new passkey is never made', async () => {
    const confirmation = await confirmWithPassword('passkey')
    const device = await createSoftAuthenticator({ origin: ORIGIN, rpId: RP_ID })
    const dismissed = {
      ...device,
      startRegistration: async () => {
        throw Object.assign(new Error('dismissed'), { name: 'NotAllowedError' })
      },
    }
    await expect(addPasskey(confirmation, dismissed)).rejects.toThrow('dismissed')
    await addPasskey(confirmation, device)
    expect(await listPasskeys(db, 'u1')).toHaveLength(1)
  })
})

describe('a passkey the account has', () => {
  it('adds a first password', async () => {
    const device = await ownPasskey()
    const confirmation = await confirmWithPasskey(depsFor(device), {
      endpoint: CONFIRM_PASSKEY,
      method: 'password',
    })
    expect(await addPassword(confirmation)).toEqual({ ok: true })
    expect(await passwordOf('u1', proofOf('n'))).toBe('ok')
  })

  it('adds another passkey', async () => {
    const device = await ownPasskey()
    const confirmation = await confirmWithPasskey(depsFor(device), {
      endpoint: CONFIRM_PASSKEY,
      method: 'passkey',
    })
    await addPasskey(confirmation)
    expect(await listPasskeys(db, 'u1')).toHaveLength(2)
  })

  it('confirms for the method it was asked for, and no other', async () => {
    const device = await ownPasskey()
    const confirmation = await confirmWithPasskey(depsFor(device), {
      endpoint: CONFIRM_PASSKEY,
      method: 'passkey',
    })
    expect(await refusal(addPassword(confirmation))).toEqual(NOT_CONFIRMED)
  })

  it('is refused when it is another account’s', async () => {
    await ownPasskey()
    const theirs = await as('u2', 'grace@example.com', () => ownPasskey('u2'))
    // The browser would not offer it: the server's list names u1's passkeys only.
    const forced = {
      ...theirs,
      startAuthentication: ({ optionsJSON }: { optionsJSON: never }) =>
        theirs.startAuthentication({
          optionsJSON: { ...(optionsJSON as object), allowCredentials: undefined } as never,
        }),
    }
    expect(
      await refusal(
        confirmWithPasskey(depsFor(forced), { endpoint: CONFIRM_PASSKEY, method: 'password' }),
      ),
    ).toEqual({ status: 400, code: 'passkey_unknown' })
  })

  it('answers each challenge once, and only one asked for by this account and method', async () => {
    const device = await ownPasskey()
    interface Asked {
      attemptId: string
      requestOptions: never
    }
    const answer = async (asked: Asked) => ({
      verify: true,
      attemptId: asked.attemptId,
      response: await device.startAuthentication({ optionsJSON: asked.requestOptions }),
    })
    const ask = (method: string) => post<Asked>(CONFIRM_PASSKEY, { method, verify: false })
    const expired = { status: 400, code: 'passkey_expired' }

    // Replayed.
    const used = await answer(await ask('password'))
    await post(CONFIRM_PASSKEY, { ...used, method: 'password' })
    expect(await refusal(post(CONFIRM_PASSKEY, { ...used, method: 'password' }))).toEqual(expired)

    // Asked for one method, sent for the other.
    const other = await answer(await ask('passkey'))
    expect(await refusal(post(CONFIRM_PASSKEY, { ...other, method: 'password' }))).toEqual(expired)

    // An answer to a sign-in challenge, which anyone may ask for.
    const signIn = await answer(await post<Asked>(SIGN_IN, { verify: false }))
    expect(await refusal(post(CONFIRM_PASSKEY, { ...signIn, method: 'password' }))).toEqual(expired)

    // Asked for by another session.
    const theirs = await as('u2', 'grace@example.com', () => ask('password'))
    const crossed = await answer({
      ...theirs,
      requestOptions: {
        ...(theirs.requestOptions as object),
        allowCredentials: undefined,
      } as never,
    })
    expect(await refusal(post(CONFIRM_PASSKEY, { ...crossed, method: 'password' }))).toEqual(
      expired,
    )
  })
})

describe('an account with neither', () => {
  it.each(['passkey', 'password'] as const)(
    'adds its first %s with a mailed link',
    async (method) => {
      const token = await mailedToken(method)
      expect(sendEmail.mock.calls[0]![0]).toMatchObject({
        to: 'ada@example.com',
        subject: `Confirm it’s you to add a ${method} to My App`,
      })
      const { confirmation } = await post<{ confirmation: string }>('/api/credentials/confirm', {
        method,
        token,
      })
      if (method === 'passkey') await addPasskey(confirmation)
      else await addPassword(confirmation)
      expect(await listPasskeys(db, 'u1')).toHaveLength(method === 'passkey' ? 1 : 0)
      expect(await passwordOf('u1', proofOf('n'))).toBe(
        method === 'password' ? 'ok' : 'no_password',
      )

      // The link is spent, and the account now proves what it has instead.
      expect(await refusal(post('/api/credentials/confirm', { method, token }))).toMatchObject({
        status: 400,
      })
      expect(await refusal(post('/api/credentials/confirm/link', { method }))).toEqual({
        status: 409,
        code: 'confirm_with_credential',
      })
    },
  )

  it('mails the address on the account now, not the one in the session', async () => {
    signedInAs = { id: 'u1', email: 'old@example.com' }
    await mailedToken('password')
    expect(sendEmail.mock.calls[0]![0].to).toBe('ada@example.com')
  })

  it('cannot use a link for the other method, or one mailed to another account', async () => {
    const link = (method: string, token: string) =>
      refusal(post('/api/credentials/confirm', { method, token }))
    const token = await mailedToken('password')
    const invalid = { status: 400, code: 'link_invalid' }
    expect(await link('passkey', token)).toEqual(invalid)
    await as('u2', 'grace@example.com', async () => {
      expect(await link('password', token)).toEqual(invalid)
    })
    // Neither try spent it.
    await post('/api/credentials/confirm', { method: 'password', token })
    expect(await link('password', token)).toEqual({ status: 400, code: 'link_used' })
  })

  it('cannot use a link asked for before it had a password', async () => {
    const token = await mailedToken('passkey')
    await givePassword()
    expect(await refusal(post('/api/credentials/confirm', { method: 'passkey', token }))).toEqual({
      status: 400,
      code: 'link_invalid',
    })
  })

  it('is not reached by removing the passkeys: the mailbox is still asked', async () => {
    const device = await ownPasskey()
    await removePasskey(db, 'u1', device.credentialId)
    expect(await refusal(addPassword())).toEqual(NOT_CONFIRMED)
  })

  it('stops at the mailbox’s mail budget, and says so', async () => {
    for (let i = 0; i < 5; i++) await post('/api/credentials/confirm/link', { method: 'passkey' })
    expect(await refusal(post('/api/credentials/confirm/link', { method: 'passkey' }))).toEqual({
      status: 429,
      code: 'mail_limit',
    })
    expect(sendEmail).toHaveBeenCalledTimes(5)
  })

  it('expires the link sooner than a reset link', () => {
    expect(CREDENTIAL_TOKEN_TTL_SECONDS['confirm-passkey']).toBeLessThan(
      CREDENTIAL_TOKEN_TTL_SECONDS.reset,
    )
  })
})

// The layer's half: the proof core's link route asks for (test/oauth-callback.test.ts).
describe('linking an OAuth provider', () => {
  const google = { userId: 'u1', provider: 'google' }
  const spend = async (scope: typeof google, proof: string) =>
    (await linkProofFor(db, scope.userId))!.spend(db, scope, proof)

  beforeEach(() => registerCredentialsExtensions())

  it('takes the current password, once, for the provider and account it was given for', async () => {
    await givePassword()
    await givePassword('u2')
    expect((await linkProofFor(db, 'u1'))?.page('google')).toBe('/settings/link?provider=google')
    expect(await refusal(confirmWithPassword('link-google', proofOf('w')))).toEqual({
      status: 403,
      code: 'wrong_password',
    })
    const proof = await confirmWithPassword('link-google')
    expect(await spend(google, proofOf('x'))).toBe(false)
    expect(await spend({ ...google, provider: 'apple' }, proof)).toBe(false)
    expect(await spend({ ...google, userId: 'u2' }, proof)).toBe(false)
    expect(await spend(google, proof)).toBe(true)
    expect(await spend(google, proof)).toBe(false)
  })

  it('takes a passkey, and a confirmation for one thing does not do for the other', async () => {
    const device = await ownPasskey()
    const confirm = (method: CredentialsConfirmMethod) =>
      confirmWithPasskey(depsFor(device), { endpoint: CONFIRM_PASSKEY, method })
    expect(await spend(google, await confirm('password'))).toBe(false)
    expect(await refusal(addPassword(await confirm('link-google')))).toEqual(NOT_CONFIRMED)
    expect(await spend(google, await confirm('link-google'))).toBe(true)
  })

  it('leaves the mailbox to an account with neither, and to everyone while the layer is off', async () => {
    expect(await linkProofFor(db, 'u1')).toBeNull()
    await givePassword()
    expect(await linkProofFor(db, 'u1')).not.toBeNull()
    layerOn = false
    expect(await linkProofFor(db, 'u1')).toBeNull()
  })

  it('has no mailed link of this layer’s: core mails its own', async () => {
    const body = { method: 'link-google' }
    await expect(post('/api/credentials/confirm/link', body)).rejects.toThrow()
    await expect(
      post('/api/credentials/confirm', { ...body, token: proofOf('t') }),
    ).rejects.toThrow()
    await expect(
      post('/api/credentials/confirm', { method: 'link-a:b', proof: proofOf('p') }),
    ).rejects.toThrow()
    expect(sendEmail).not.toHaveBeenCalled()
  })
})

describe('sign-up', () => {
  it('still makes the first passkey on the mailed link alone', async () => {
    const { token } = await startSignUp(db, { email: 'new@example.com', attribution: null })
    const device = await createSoftAuthenticator({ origin: ORIGIN, rpId: RP_ID })
    const created = await createAccountWithPasskey(depsFor(device), {
      endpoint: SIGN_UP,
      user: { token, label: 'iPhone' },
      prf: false,
      requirePrf: false,
    })
    expect(created.userId).toBe('new')
    expect(await listPasskeys(db, 'new')).toHaveLength(1)
  })
})

describe('a confirmation', () => {
  const scope = { userId: 'u1', method: 'passkey' } as const

  it('is stored hashed, and is no challenge a passkey could answer', async () => {
    const token = await issueConfirmation(db, scope, NOW)
    const [row] = await db.query.credentialChallenges.findMany()
    expect(row!.attemptId).toMatch(/^confirmation:passkey:u1:[0-9a-f]{64}$/)
    expect(JSON.stringify(row)).not.toContain(token)
  })

  it('expires', async () => {
    const token = await issueConfirmation(db, scope, NOW)
    const late = NOW + CONFIRMATION_TTL_SECONDS * 1000
    expect(await hasConfirmation(db, scope, token, late - 1000)).toBe(true)
    expect(await hasConfirmation(db, scope, token, late)).toBe(false)
    expect(await spendConfirmation(db, scope, token, late)).toBe(false)
  })

  it('goes to exactly one of two requests that arrive together', async () => {
    const token = await issueConfirmation(db, scope)
    const spent = await Promise.all([
      spendConfirmation(db, scope, token),
      spendConfirmation(db, scope, token),
    ])
    expect(spent.filter(Boolean)).toHaveLength(1)
  })

  it('is spent even when the passkey ceiling then refuses, so it cannot be tried again', async () => {
    for (let i = 0; i < 20; i++) {
      const credential = { id: `c${i}`, publicKey: 'pk', counter: 0, backedUp: true }
      await savePasskey(db, 'u1', credential, { name: `k${i}`, prfCapable: false })
    }
    const token = await issueConfirmation(db, scope)
    expect(await refusal(addPasskey(token))).toEqual({ status: 409, code: 'passkey_limit' })
    expect(await hasConfirmation(db, scope, token)).toBe(false)
  })
})
