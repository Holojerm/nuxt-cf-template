// The layer's emails. The markup is core's (emails/templates/verify-email,
// password-reset and note): email:build compiles one directory.

import { noteEmail } from '#server/utils/email-notes'
import { composeEmail } from '#server/utils/email-templates'
import type { Branding, EmailContent } from '#server/utils/email-templates'
import type { CredentialsSignInMethod } from '../../shared/utils/credentials-schemas'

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

/** The link that lets an account with neither password nor passkey add its first. */
export function confirmMethodEmail(
  brand: Branding,
  method: CredentialsSignInMethod,
  opts: CredentialLinkEmail,
): EmailContent {
  return noteEmail(brand, {
    subject: `Confirm it’s you to add a ${method} to ${brand.appName}`,
    heading: 'Confirm it’s you',
    paragraphs: [
      `Someone signed in to your account asked to add a ${method}. If that was you, open this link in the browser where you’re signed in.`,
      `It works once and expires in ${opts.expiresMinutes} minutes.`,
      'If it wasn’t you, don’t open it. Sign in and choose “Sign out everywhere” on your account page.',
    ],
    button: { label: `Add a ${method}`, url: opts.url },
    footnote: `You’re receiving this because someone asked to change how you sign in to ${brand.appName}.`,
  })
}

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
export function signInMethodAddedEmail(
  brand: Branding,
  method: CredentialsSignInMethod,
): EmailContent {
  const copy = METHOD_ADDED[method]
  return noteEmail(brand, {
    subject: copy.subject(brand.appName),
    heading: copy.heading,
    paragraphs: [copy.added, 'If that was you, there is nothing to do.', copy.undo],
    button: { label: 'Review sign-in and security', url: `${brand.appUrl}/settings/security` },
    footnote: `You’re receiving this because the way you sign in to ${brand.appName} changed.`,
  })
}
