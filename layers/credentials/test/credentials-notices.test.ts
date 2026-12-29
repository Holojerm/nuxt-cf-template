// The account holder is told when their account gains a way to sign in: a passkey
// or a first password. Driven through the two routes that add one, with core's
// sendEmail() replaced, so what is under test is who is mailed, when, and that a
// failing mailer changes nothing for the person at the form.

import { env } from 'cloudflare:test'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { issueConfirmation } from '../server/utils/credentials-confirm'
import { listPasskeys } from '../server/utils/credentials-passkeys'
import { hashNewPassword, setFirstPassword } from '../server/utils/credentials-password'
import { addUser, db, fakeHasher, KDF, proofOf, resetCredentialTables } from './lib/fixtures'

const sendEmail = vi.fn(async (_mail: { to: string; subject: string; text: string }) => ({
  sent: true,
}))

vi.mock('@nuxthub/db', async () => {
  const { drizzle } = await import('drizzle-orm/d1')
  const schema = await import('~~/server/db/schema')
  return { db: drizzle(env.DB, { schema }) }
})
vi.mock('#server/utils/email', () => ({ sendEmail }))
vi.mock('#server/utils/rate-limit', () => ({ rateLimit: async () => {} }))
vi.mock('#server/utils/request-event', () => ({
  h3Event: (event: unknown) => event,
  requestEvent: (event: unknown) => event,
}))

type Handler = (event: { body?: unknown }) => Promise<unknown>
interface RegisterOptions {
  onSuccess: (event: unknown, input: { user: unknown; credential: unknown }) => Promise<void>
}
let setPassword: Handler
let register: RegisterOptions
const hasher = fakeHasher()

beforeAll(async () => {
  vi.stubGlobal('defineEventHandler', (fn: Handler) => fn)
  vi.stubGlobal('defineWebAuthnRegisterEventHandler', (options: RegisterOptions) => {
    register = options
    return () => {}
  })
  // The session still names the address the account had when it signed in.
  vi.stubGlobal('requireUserSession', async () => ({
    user: { id: 'u1', email: 'old@example.com' },
  }))
  vi.stubGlobal(
    'readValidatedBody',
    async (event: { body: unknown }, parse: (v: unknown) => unknown) => parse(event.body),
  )
  vi.stubGlobal('createError', (input: { statusCode: number }) =>
    Object.assign(new Error(String(input.statusCode)), input),
  )
  vi.stubGlobal('useRuntimeConfig', () => ({
    public: {
      appName: 'My App',
      appUrl: 'https://app.example/',
      credentials: { enabled: true, primary: false, prf: false, iterations: 600_000 },
    },
  }))
  vi.stubGlobal('hashPassword', hasher.hash)
  vi.stubGlobal('verifyPassword', hasher.verify)
  // Other files mock these modules too, and share this module graph.
  vi.resetModules()
  setPassword = (await import('../server/api/credentials/password/first.post'))
    .default as unknown as Handler
  await import('../server/api/credentials/passkeys/register.post')
})

afterAll(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

beforeEach(async () => {
  await resetCredentialTables()
  await addUser('u1', 'ada@example.com')
  sendEmail.mockReset().mockResolvedValue({ sent: true })
})

// The proof both routes ask for is credentials-confirm.test.ts's subject; here it is given.
const confirmed = (method: 'passkey' | 'password') =>
  issueConfirmation(db, { userId: 'u1', method })
const addPassword = async () =>
  setPassword({
    body: { ...KDF, proof: proofOf('p'), confirmation: await confirmed('password') },
  })
const addPasskey = async (id = 'pk-1') =>
  register.onSuccess(
    {},
    {
      user: {
        label: 'Call 555-0100 now',
        prfCapable: false,
        confirmation: await confirmed('passkey'),
      },
      credential: { id, publicKey: 'key', counter: 0, backedUp: false },
    },
  )

describe('a new way in', () => {
  it.each([
    ['passkey', addPasskey, 'A passkey was added to your My App account'],
    ['password', addPassword, 'A password was set on your My App account'],
  ] as const)('mails the account address about a %s', async (_method, add, subject) => {
    await add()
    expect(sendEmail).toHaveBeenCalledTimes(1)
    const mail = sendEmail.mock.calls[0]![0]
    expect(mail).toMatchObject({ to: 'ada@example.com', subject })
    expect(mail.text).toContain('If it wasn’t you')
    expect(mail.text).toContain('https://app.example/settings/security')
    // The passkey's name is whatever the person who added it typed.
    expect(mail.text).not.toContain('555-0100')
  })

  it('is added all the same when the mail fails', async () => {
    const line = vi.spyOn(console, 'error').mockImplementation(() => {})
    sendEmail.mockRejectedValue(new Error('mail is down'))
    await expect(addPasskey()).resolves.toBeUndefined()
    await expect(addPassword()).resolves.toEqual({ ok: true })
    expect(await listPasskeys(db, 'u1')).toHaveLength(1)
    expect(line).toHaveBeenCalledTimes(2)
    line.mockRestore()
  })

  it('sends nothing when nothing was added', async () => {
    await setFirstPassword(db, 'u1', await hashNewPassword(hasher, { ...KDF, proof: proofOf('p') }))
    await expect(addPassword()).rejects.toMatchObject({ statusCode: 409 })
    expect(sendEmail).not.toHaveBeenCalled()
  })
})
