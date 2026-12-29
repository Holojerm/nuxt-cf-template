// POST /api/credentials/password/first — give an account that has no password
// its first, from its session and a confirmation (credentials-confirm.ts): one of
// its passkeys, or a mailed link when it has none. The account holder is mailed
// that it happened. Replacing a password that exists stays behind the old one or
// a mailed token.

import { db } from '@nuxthub/db'

import { rateLimit } from '#server/utils/rate-limit'
import {
  credentialsNewPasswordSchema,
  credentialsTokenSchema,
} from '../../../../shared/utils/credentials-schemas'
import {
  requireCredentialsEnabled,
  requireKdfStrength,
  scryptProofHasher,
} from '../../../utils/credentials-config'
import { confirmationRequired, spendConfirmation } from '../../../utils/credentials-confirm'
import { CREDENTIALS_LIMITS } from '../../../utils/credentials-limits'
import { notifySignInMethodAdded } from '../../../utils/credentials-mail'
import { hashNewPassword, setFirstPassword } from '../../../utils/credentials-password'

const bodySchema = credentialsNewPasswordSchema.extend({
  confirmation: credentialsTokenSchema.optional(),
})

export default defineEventHandler(async (event) => {
  const options = requireCredentialsEnabled(event)
  const { user } = await requireUserSession(event)
  await rateLimit(event, { ...CREDENTIALS_LIMITS.passwordChange, identifier: user.id })
  const body = await readValidatedBody(event, bodySchema.parse)
  requireKdfStrength(options, body.iterations)
  const scope = { userId: user.id, method: 'password' } as const
  if (!(await spendConfirmation(db, scope, body.confirmation))) throw confirmationRequired()

  const stored = await hashNewPassword(scryptProofHasher, body)
  if (!(await setFirstPassword(db, user.id, stored))) {
    throw createError({
      statusCode: 409,
      message: 'This account already has a password',
      data: { code: 'password_exists' },
    })
  }
  await notifySignInMethodAdded(user.id, 'password')
  return { ok: true }
})
