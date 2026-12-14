// The directory reviewer's sign-in: one address, one password, both secrets.
//
// ChatGPT's app review signs in as a test account, and its reviewers cannot use
// what this template signs people in with: a magic link or an emailed code
// needs their inbox, and an OAuth button needs an account at Google or GitHub
// that belongs to you. They need an address and a password they can type.
//
// So this is deliberately not a password system. There is no sign-up, no
// stored hash, no reset: the owner sets NUXT_REVIEW_LOGIN_EMAIL and
// NUXT_REVIEW_LOGIN_PASSWORD as Worker secrets while a review is open, and
// deletes them after. With either unset, the route 404s and the login page
// shows nothing. An app that wants real passwords enables the credentials
// layer instead (.claude/docs/credentials.md).
//
// Pure functions of config, so test/review-login.test.ts can drive them
// without Nitro.

import { sha256Hex, timingSafeEqual } from './hash'
import { normalizeEmail } from './users'

/** Shorter than this and the route stays off: a reviewer password is typed once. */
export const REVIEW_PASSWORD_MIN_LENGTH = 16

export interface ReviewLoginConfig {
  email?: string
  password?: string
}

/** The configured review account's address, or null while review sign-in is off. */
export function reviewLoginEmail(config: ReviewLoginConfig | undefined): string | null {
  const email = normalizeEmail(config?.email ?? '')
  const password = config?.password ?? ''
  if (!email.includes('@') || password.length < REVIEW_PASSWORD_MIN_LENGTH) return null
  return email
}

/**
 * Does this address and password match the configured review account?
 *
 * Both sides are hashed before the compare, so the compare is fixed-length and
 * constant-time whatever was typed, and a wrong address costs the same as a
 * wrong password.
 */
export async function matchesReviewLogin(
  config: ReviewLoginConfig | undefined,
  input: { email: string; password: string },
): Promise<boolean> {
  const email = reviewLoginEmail(config)
  if (!email) return false
  const [expected, given] = await Promise.all([
    sha256Hex(`${email}\n${config?.password ?? ''}`),
    sha256Hex(`${normalizeEmail(input.email)}\n${input.password}`),
  ])
  return timingSafeEqual(expected, given)
}
