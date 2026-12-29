// POST /api/credentials/confirm/passkey — trade an assertion from one of the
// account's own passkeys for a confirmation that adds one way to sign in,
// through nuxt-auth-utils' WebAuthn handler (options, then the assertion).

import { db } from '@nuxthub/db'
import type { WebAuthnCredential } from '#auth-utils'
import { createError } from 'nuxt/server'
import type { RequestEvent } from 'nuxt/server'
import { z } from 'zod'

import { rateLimit } from '#server/utils/rate-limit'
import { h3Event, requestEvent } from '#server/utils/request-event'
import { credentialsConfirmMethodSchema } from '../../../../shared/utils/credentials-schemas'
import { requireCredentialsEnabled } from '../../../utils/credentials-config'
import { confirmChallengeId, issueConfirmation } from '../../../utils/credentials-confirm'
import type { ConfirmationScope } from '../../../utils/credentials-confirm'
import { CREDENTIALS_LIMITS } from '../../../utils/credentials-limits'
import {
  findPasskey,
  listPasskeys,
  passkeyCeremonyFailed,
  storePasskeyChallenge,
  takePasskeyChallenge,
  touchPasskey,
} from '../../../utils/credentials-passkeys'

const bodySchema = z.object({ method: credentialsConfirmMethodSchema })

const refuse = (code: string) =>
  createError({ status: 400, message: 'That passkey cannot be used', data: { code } })

const transportsOf = (passkey: { transports: string[] | null }) =>
  (passkey.transports ?? undefined) as WebAuthnCredential['transports']

/** Where the wrapper leaves who is asking and what for, and onSuccess the confirmation. */
const SCOPE = 'credentialsConfirmScope'
const CONFIRMATION = 'credentialsConfirmation'
const scopeOf = (event: RequestEvent) => h3Event(event).context[SCOPE] as ConfirmationScope

const confirm = defineWebAuthnAuthenticateEventHandler<WebAuthnCredential>({
  // Stored under this account and method, so the answer to a sign-in challenge,
  // or to another account's, finds nothing to verify against.
  storeChallenge: (event, challenge, attemptId) =>
    storePasskeyChallenge(db, confirmChallengeId(scopeOf(event), attemptId), challenge),
  async getChallenge(event, attemptId) {
    const challenge = await takePasskeyChallenge(db, confirmChallengeId(scopeOf(event), attemptId))
    if (!challenge) throw refuse('passkey_expired')
    return challenge
  },
  async getOptions(event) {
    const passkeys = await listPasskeys(db, scopeOf(event).userId)
    return {
      allowCredentials: passkeys.map((passkey) => ({
        id: passkey.id,
        transports: transportsOf(passkey),
      })),
    }
  },
  async getCredential(event, credentialId) {
    const passkey = await findPasskey(db, credentialId)
    if (passkey?.userId !== scopeOf(event).userId) throw refuse('passkey_unknown')
    return {
      id: passkey.id,
      publicKey: passkey.publicKey,
      counter: passkey.counter,
      backedUp: passkey.backedUp,
      transports: transportsOf(passkey),
    }
  },
  async onSuccess(event, { credential, authenticationInfo }) {
    await touchPasskey(db, credential.id, authenticationInfo.newCounter)
    h3Event(event).context[CONFIRMATION] = await issueConfirmation(db, scopeOf(event))
  },
  onError: passkeyCeremonyFailed,
})

export default defineEventHandler(async (event) => {
  requireCredentialsEnabled(event)
  const { user } = await requireUserSession(event)
  await rateLimit(event, { ...CREDENTIALS_LIMITS.confirmPasskey, identifier: user.id })
  const { method } = await readValidatedBody(event, bodySchema.parse)
  event.context[SCOPE] = { userId: user.id, method } satisfies ConfirmationScope
  const answer = await confirm(requestEvent(event))
  // The first call returns the request options; only the second confirms.
  const confirmation = event.context[CONFIRMATION] as string | undefined
  return confirmation ? { confirmation } : answer
})
