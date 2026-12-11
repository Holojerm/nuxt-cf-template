// The directory reviewer's sign-in: off by default, on only with a real
// password, and matched on both fields at once.

import { describe, expect, it } from 'vitest'

import {
  matchesReviewLogin,
  REVIEW_PASSWORD_MIN_LENGTH,
  reviewLoginEmail,
} from '../server/utils/review-login'

const PASSWORD = 'correct horse battery staple'
const CONFIG = { email: ' Review@Notes.Example ', password: PASSWORD }

describe('reviewLoginEmail', () => {
  it('is off until both secrets are set', () => {
    expect(reviewLoginEmail(undefined)).toBeNull()
    expect(reviewLoginEmail({ email: '', password: '' })).toBeNull()
    expect(reviewLoginEmail({ email: 'review@notes.example', password: '' })).toBeNull()
    expect(reviewLoginEmail({ email: '', password: PASSWORD })).toBeNull()
  })

  it('stays off with a password short enough to guess', () => {
    const short = 'x'.repeat(REVIEW_PASSWORD_MIN_LENGTH - 1)
    expect(reviewLoginEmail({ email: 'review@notes.example', password: short })).toBeNull()
  })

  it('names the account in its normalized form', () => {
    expect(reviewLoginEmail(CONFIG)).toBe('review@notes.example')
  })
})

describe('matchesReviewLogin', () => {
  it('accepts the configured address, in any case, with its password', async () => {
    expect(
      await matchesReviewLogin(CONFIG, { email: 'REVIEW@notes.example', password: PASSWORD }),
    ).toBe(true)
  })

  it('refuses a wrong password, a wrong address, and everything while off', async () => {
    const email = 'review@notes.example'
    expect(await matchesReviewLogin(CONFIG, { email, password: `${PASSWORD}!` })).toBe(false)
    expect(
      await matchesReviewLogin(CONFIG, { email: 'someone@notes.example', password: PASSWORD }),
    ).toBe(false)
    expect(await matchesReviewLogin({ email, password: '' }, { email, password: '' })).toBe(false)
  })
})
