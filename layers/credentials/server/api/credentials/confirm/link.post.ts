// POST /api/credentials/confirm/link — mail a confirmation link to the signed-in
// account's address, for an account with neither password nor passkey to prove.

import { db } from '@nuxthub/db'
import { createError } from 'nuxt/server'
import { z } from 'zod'

import { logEvent } from '#server/utils/log'
import { rateLimit } from '#server/utils/rate-limit'
import { credentialsSignInMethodSchema } from '../../../../shared/utils/credentials-schemas'
import { requireCredentialsEnabled } from '../../../utils/credentials-config'
import { requestConfirmLink } from '../../../utils/credentials-confirm'
import { CREDENTIALS_LIMITS } from '../../../utils/credentials-limits'
import { sendCredentialLink } from '../../../utils/credentials-mail'

const bodySchema = z.object({ method: credentialsSignInMethodSchema })

const refuse = (status: number, message: string, code: string) =>
  createError({ status, message, data: { code } })

export default defineEventHandler(async (event) => {
  requireCredentialsEnabled(event)
  const { user } = await requireUserSession(event)
  await rateLimit(event, { ...CREDENTIALS_LIMITS.confirmLink, identifier: user.id })
  const { method } = await readValidatedBody(event, bodySchema.parse)

  const request = await requestConfirmLink(db, { userId: user.id, method })
  if (!request.ok) {
    throw request.reason === 'has_credential'
      ? refuse(409, 'Confirm with your password or passkey', 'confirm_with_credential')
      : refuse(409, 'This account has no address to mail', 'email_unavailable')
  }
  // Said plainly, unlike on the public routes: this is the account's own session.
  if (!request.withinBudget) {
    logEvent('warn', 'credentials_mail_budget_exhausted', { purpose: 'confirm' })
    throw refuse(429, 'Too many emails', 'mail_limit')
  }
  const outcome = await sendCredentialLink(request.record.purpose, {
    to: request.record.email,
    token: request.token,
    recordId: request.record.id,
  })
  if (!outcome.delivered) throw refuse(503, 'Mail is unavailable', 'email_unavailable')
  return { ok: true, devLink: outcome.devLink }
})
