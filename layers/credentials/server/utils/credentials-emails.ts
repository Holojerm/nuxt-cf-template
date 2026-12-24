// The layer's emails. The markup is core's (emails/templates/verify-email,
// password-reset and note): email:build compiles one directory.

import { noteEmail } from '#server/utils/email-notes'
import { composeEmail } from '#server/utils/email-templates'
import type { Branding, EmailContent } from '#server/utils/email-templates'

export interface CredentialLinkEmail {
  url: string
  expiresMinutes: number
}

export function verifyEmailEmail(brand: Branding, opts: CredentialLinkEmail): EmailContent {
  return composeEmail('verify-email', `Finish creating your ${brand.appName} account`, brand, {
    url: opts.url,
    expiresMinutes: opts.expiresMinutes,
  })
}

export function passwordResetEmail(brand: Branding, opts: CredentialLinkEmail): EmailContent {
  return composeEmail('password-reset', `Reset your ${brand.appName} password`, brand, {
    url: opts.url,
    expiresMinutes: opts.expiresMinutes,
  })
}

/** A way into an account that a signed-in session can add without proving anything else. */
export type SignInMethod = 'passkey' | 'password'

const METHOD_ADDED = {
  passkey: {
    subject: (app: string) => `A passkey was added to your ${app} account`,
    heading: 'New passkey on your account',
    added: 'A passkey was just added to your account. Whoever holds it can sign in as you.',
    undo: 'If it wasn’t you, remove the passkey, then sign out your other devices.',
  },
  password: {
    subject: (app: string) => `A password was set on your ${app} account`,
    heading: 'New password on your account',
    added: 'A password was just set on your account. Whoever knows it can sign in as you.',
    undo: 'If it wasn’t you, reset the password. That signs out every device.',
  },
} as const

/**
 * Tells the account holder about a new way in. It never repeats the passkey's
 * name: whoever added it chose that text.
 */
export function signInMethodAddedEmail(brand: Branding, method: SignInMethod): EmailContent {
  const copy = METHOD_ADDED[method]
  return noteEmail(brand, {
    subject: copy.subject(brand.appName),
    heading: copy.heading,
    paragraphs: [copy.added, 'If that was you, there is nothing to do.', copy.undo],
    button: { label: 'Review sign-in and security', url: `${brand.appUrl}/settings/security` },
    footnote: `You’re receiving this because the way you sign in to ${brand.appName} changed.`,
  })
}
