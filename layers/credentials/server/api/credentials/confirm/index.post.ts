// POST /api/credentials/confirm — trade the account's password, or the link
// mailed to an account that has neither password nor passkey, for a confirmation
// that adds one way to sign in (server/utils/credentials-confirm.ts). A password
// also confirms linking an OAuth provider; the mailed link for that is core's.

import { db } from '@nuxthub/db'
import { createError } from 'nuxt/server'
import { z } from 'zod'

import { rateLimit } from '#server/utils/rate-limit'
import {
  credentialsConfirmMethodSchema,
  credentialsProofSchema,
  credentialsSignInMethodSchema,
  credentialsTokenSchema,
} from '../../../../shared/utils/credentials-schemas'
import { requireCredentialsEnabled } from '../../../utils/credentials-config'
import { issueConfirmation, redeemConfirmLink } from '../../../utils/credentials-confirm'
import { CREDENTIALS_LIMITS } from '../../../utils/credentials-limits'
import { requirePasswordProof } from '../../../utils/credentials-proof'

const bodySchema = z.union([
  z.object({ method: credentialsConfirmMethodSchema, proof: credentialsProofSchema }),
  z.object({ method: credentialsSignInMethodSchema, token: credentialsTokenSchema }),
])

export default defineEventHandler(async (event) => {
  requireCredentialsEnabled(event)
  const { user } = await requireUserSession(event)
  // The unlock route's budget, shared: both answer whether a password is right.
  await rateLimit(event, { ...CREDENTIALS_LIMITS.unlock, identifier: user.id })
  const body = await readValidatedBody(event, bodySchema.parse)

  if ('proof' in body) {
    await requirePasswordProof(user.id, body.proof)
    const scope = { userId: user.id, method: body.method }
    return { confirmation: await issueConfirmation(db, scope) }
  }

  const redeemed = await redeemConfirmLink(db, { userId: user.id, method: body.method }, body.token)
  if (!redeemed.ok) {
    throw createError({
      status: 400,
      message: 'That link cannot be used',
      data: { code: `link_${redeemed.reason}` },
    })
  }
  return { confirmation: redeemed.confirmation }
})
