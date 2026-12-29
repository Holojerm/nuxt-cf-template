// POST /api/account/identities/link — start linking a provider to the signed-in
// account. Spends a proof that it is them (server/utils/link-grant.ts), sets the
// signed link-intent cookie and answers with the provider's start URL for the page
// to navigate to (server/utils/identity-link.ts).
//
// A POST behind the session, never a GET: the session cookie is SameSite=Lax,
// so another site can neither start this nor choose which user it names.

import { z } from 'zod'
import { availableProvider } from '../../../utils/auth-providers'
import { setLinkIntentCookie } from '../../../utils/identity-link'
import { spendLinkProof } from '../../../utils/link-grant'
import { LINK_START_PARAM } from '../../../utils/oauth-callback'
import { rateLimit } from '../../../utils/rate-limit'

const bodySchema = z.object({
  provider: z.string().min(1).max(32),
  proof: z.string().max(128).optional(),
})

export default defineEventHandler(async (event) => {
  const session = await requireUserSession(event)
  await rateLimit(event, {
    name: 'identity-link',
    limit: 10,
    windowSeconds: 60,
    identifier: session.user.id,
  })
  const { provider, proof } = await readValidatedBody(event, bodySchema.parse)

  const config = useRuntimeConfig(event)
  if (!availableProvider(config.oauth, provider)) {
    throw createError({
      statusCode: 400,
      message: 'That sign-in method is not available.',
      data: { code: 'provider_unavailable' },
    })
  }
  if (!config.sessionPassword) {
    // The intent is signed with it; unsigned, it would name whoever it was edited to.
    throw createError({ statusCode: 503, message: 'Linking is not configured.' })
  }

  // Last, so nothing above can refuse after a proof is spent.
  const grant = await spendLinkProof(db, { userId: session.user.id, provider }, proof)
  if (!grant) {
    // 403, not 401: the session is fine, and a 401 reads as "signed out".
    throw createError({
      statusCode: 403,
      message: 'Confirm it is you first',
      data: { code: 'confirm_required' },
    })
  }
  await setLinkIntentCookie(event, config.sessionPassword, grant, session.issuedAt)

  return { url: `/api/auth/${provider}?${LINK_START_PARAM}=1` }
})
