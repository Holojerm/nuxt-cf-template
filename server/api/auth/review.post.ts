// POST /api/auth/review — the directory reviewer's password sign-in.
//
// Off unless NUXT_REVIEW_LOGIN_EMAIL and NUXT_REVIEW_LOGIN_PASSWORD are both
// set (a 404, like any route that does not exist). Why it exists, and why it is
// one fixed account rather than a password system: server/utils/review-login.ts.

import { z } from 'zod'

import { matchesReviewLogin, reviewLoginEmail } from '../../utils/review-login'

const bodySchema = z.object({
  email: z.string().email().max(320),
  password: z.string().min(1).max(256),
})

export default defineEventHandler(async (event) => {
  const config = useRuntimeConfig().reviewLogin
  const email = reviewLoginEmail(config)
  if (!email) throw createError({ statusCode: 404, message: 'Not found' })

  // Per IP. One account and one password, so this is the whole defence against
  // guessing; the length floor in reviewLoginEmail() does the rest.
  await rateLimit(event, { name: 'auth-review', limit: 10, windowSeconds: 300 })

  const input = await readValidatedBody(event, bodySchema.parse)
  if (!(await matchesReviewLogin(config, input))) {
    logEvent('warn', 'auth_review_refused')
    throw createError({
      statusCode: 401,
      message: 'Wrong email or password',
      data: { code: 'bad_review_login' },
    })
  }

  const { user, created } = await establishSession(event, {
    profile: { provider: 'review', email, name: 'App reviewer', avatarUrl: null },
    // The owner chose this address and holds both secrets; there is no
    // provider to ask. Point it only at an address nobody else signs in with.
    emailVerified: true,
  })

  // JSON, like the dev route: the login page navigates client-side.
  return { ok: true, created, user: { id: user.id, email: user.email, name: user.name } }
})
