// POST /api/account/identities/confirm — mail the signed-in account the link that
// proves it is them, before a provider is linked (server/utils/link-grant.ts). For
// an account with no credential to prove; one that has it is sent to its own page.

import { z } from 'zod'

import { availableProvider } from '../../../utils/auth-providers'
import { sendEmail } from '../../../utils/email'
import { emailBranding } from '../../../utils/email-templates'
import { linkProofEmail, requestLinkMail } from '../../../utils/link-grant'
import { logEvent } from '../../../utils/log'
import { discardMagicLinkToken } from '../../../utils/magic-link'
import { rateLimit } from '../../../utils/rate-limit'

const bodySchema = z.object({ provider: z.string().min(1).max(32) })

const refuse = (statusCode: number, message: string, code: string) =>
  createError({ statusCode, message, data: { code } })

export default defineEventHandler(async (event) => {
  const { user } = await requireUserSession(event)
  // Fewer than the mailbox's five, which sign-in links share, so that asking
  // here does not by itself use up the owner's way in.
  await rateLimit(event, {
    name: 'identity-link-mail',
    limit: 3,
    windowSeconds: 15 * 60,
    identifier: user.id,
  })
  const body = await readValidatedBody(event, bodySchema.parse)
  const provider = availableProvider(useRuntimeConfig(event).oauth, body.provider)
  if (!provider) throw refuse(400, 'That sign-in method is not available.', 'provider_unavailable')

  const request = await requestLinkMail(db, { userId: user.id, provider: provider.id })
  if (!request.ok) {
    throw request.reason === 'has_credential'
      ? refuse(409, 'Confirm with your password or passkey', 'confirm_with_credential')
      : refuse(409, 'This account has no address to mail', 'no_address')
  }
  if (!request.withinBudget) {
    logEvent('warn', 'identity_link_mail_budget_exhausted')
    throw refuse(429, 'Too many emails', 'mail_limit')
  }

  const brand = emailBranding()
  // In the fragment, so the token reaches no log and no Referer.
  const url = `${brand.appUrl}/account#token=${encodeURIComponent(request.token)}&for=${provider.id}`
  const result = await sendEmail({
    to: request.email,
    // Not queued: a queued send cannot say that it failed.
    inline: true,
    ...linkProofEmail(brand, { label: provider.label, url }),
  })
  if (result.sent) return { ok: true }

  if (import.meta.dev && process.env.NODE_ENV !== 'production') {
    logEvent('info', 'identity_link_mail_dev', { reason: result.reason, url })
    return { ok: true, devLink: url }
  }
  // Nobody will ever hold this token; do not leave it spendable.
  await discardMagicLinkToken(db, request.record.id)
  logEvent('error', 'identity_link_mail_undeliverable', { reason: result.reason })
  throw refuse(503, 'Could not send the email', 'email_unavailable')
})
