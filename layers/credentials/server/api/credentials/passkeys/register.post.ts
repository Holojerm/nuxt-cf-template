// POST /api/credentials/passkeys/register — add a passkey to the signed-in
// account, through nuxt-auth-utils' WebAuthn handler (options, then the
// attestation). Under /api/credentials/, so the session guard has already run.
//
// A session is not enough: it takes a confirmation (credentials-confirm.ts). The
// first call reads it, so nobody makes a passkey that will be refused; the second
// spends it, once the attestation has verified.

import { db } from '@nuxthub/db'
import type { WebAuthnCredential } from '#auth-utils'
import { createError } from 'nuxt/server'
import { z } from 'zod'

import { rateLimit } from '#server/utils/rate-limit'
import { h3Event, requestEvent } from '#server/utils/request-event'
import {
  credentialsPasskeyLabelSchema,
  credentialsTokenSchema,
} from '../../../../shared/utils/credentials-schemas'
import { requireCredentialsEnabled } from '../../../utils/credentials-config'
import {
  confirmationRequired,
  hasConfirmation,
  spendConfirmation,
} from '../../../utils/credentials-confirm'
import { CREDENTIALS_LIMITS } from '../../../utils/credentials-limits'
import { notifySignInMethodAdded } from '../../../utils/credentials-mail'
import {
  listPasskeys,
  passkeyCeremonyFailed,
  savePasskey,
  storePasskeyChallenge,
  takePasskeyChallenge,
} from '../../../utils/credentials-passkeys'

const userSchema = z.object({
  userName: z.string().min(1).max(254),
  displayName: z.string().max(100).optional(),
  label: credentialsPasskeyLabelSchema,
  /** What the browser saw the authenticator report. Display only. */
  prfCapable: z.boolean().default(false),
  confirmation: credentialsTokenSchema.optional(),
})

/** What the wrapper reads before the handler does. */
const confirmationSchema = z.object({ user: userSchema.pick({ confirmation: true }) })

const register = defineWebAuthnRegisterEventHandler<z.infer<typeof userSchema>>({
  // The handler takes the account from the request body; the session decides.
  async validateUser(body, event) {
    const { user } = await requireUserSession(event)
    const parsed = userSchema.parse(body)
    if (parsed.userName !== user.email) {
      throw createError({ status: 403, message: 'Not your account' })
    }
    return parsed
  },
  storeChallenge: (_event, challenge, attemptId) => storePasskeyChallenge(db, attemptId, challenge),
  async getChallenge(_event, attemptId) {
    const challenge = await takePasskeyChallenge(db, attemptId)
    if (!challenge) {
      throw createError({
        status: 400,
        message: 'That took too long. Try again.',
        data: { code: 'passkey_expired' },
      })
    }
    return challenge
  },
  getOptions: (event) => ({
    rpName: useRuntimeConfig(h3Event(event)).public.appName,
    // Discoverable, so sign-in needs no address typed first.
    authenticatorSelection: { residentKey: 'required', userVerification: 'preferred' },
  }),
  async excludeCredentials(event) {
    const { user } = await requireUserSession(event)
    const passkeys = await listPasskeys(db, user.id)
    return passkeys.map((passkey) => ({
      id: passkey.id,
      transports: (passkey.transports ?? undefined) as WebAuthnCredential['transports'],
    }))
  },
  async onSuccess(event, { user, credential }) {
    const session = await requireUserSession(event)
    const scope = { userId: session.user.id, method: 'passkey' } as const
    if (!(await spendConfirmation(db, scope, user.confirmation))) throw confirmationRequired()
    const saved = await savePasskey(db, session.user.id, credential, {
      name: user.label,
      prfCapable: user.prfCapable,
    })
    if (saved === 'limit_reached') {
      throw createError({
        status: 409,
        message: 'Remove a passkey before adding another',
        data: { code: 'passkey_limit' },
      })
    }
    await notifySignInMethodAdded(session.user.id, 'passkey')
  },
  onError: passkeyCeremonyFailed,
})

export default defineEventHandler(async (event) => {
  requireCredentialsEnabled(event)
  await rateLimit(event, CREDENTIALS_LIMITS.passkeyRegister)
  const { user } = await requireUserSession(event)
  const body = await readValidatedBody(event, confirmationSchema.parse)
  const scope = { userId: user.id, method: 'passkey' } as const
  if (!(await hasConfirmation(db, scope, body.user.confirmation))) throw confirmationRequired()
  return register(requestEvent(event))
})
