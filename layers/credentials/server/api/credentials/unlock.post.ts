// POST /api/credentials/unlock — is this the account's password? Changes
// nothing. The browser asks before handing the unlock key it derived to the
// app, so a typo is caught here instead of failing to decrypt something later.

import { z } from 'zod'

import { rateLimit } from '#server/utils/rate-limit'
import { credentialsProofSchema } from '../../../shared/utils/credentials-schemas'
import { requireCredentialsEnabled } from '../../utils/credentials-config'
import { CREDENTIALS_LIMITS } from '../../utils/credentials-limits'
import { requirePasswordProof } from '../../utils/credentials-proof'

const bodySchema = z.object({ proof: credentialsProofSchema })

export default defineEventHandler(async (event) => {
  requireCredentialsEnabled(event)
  const { user } = await requireUserSession(event)
  // Per account: the session is known here, and it is the account being guessed at.
  await rateLimit(event, { ...CREDENTIALS_LIMITS.unlock, identifier: user.id })
  const { proof } = await readValidatedBody(event, bodySchema.parse)
  await requirePasswordProof(user.id, proof)
  return { ok: true }
})
