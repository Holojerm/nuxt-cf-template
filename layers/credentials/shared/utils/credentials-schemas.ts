// Request shapes, shared by the forms and the routes so the two cannot disagree.

import { z } from 'zod'

import { CREDENTIALS_MAX_ITERATIONS, CREDENTIALS_MIN_ITERATIONS } from './credentials-kdf'

/** The server never sees a password, so its length is enforced in the form only. */
export const CREDENTIALS_MIN_PASSWORD_LENGTH = 10

export const credentialsEmailSchema = z.string().trim().email().max(254)

/** 32 bytes, base64url without padding. */
export const credentialsProofSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/)

/** 16 bytes, base64url without padding. */
export const credentialsSaltSchema = z.string().regex(/^[A-Za-z0-9_-]{22}$/)

export const credentialsIterationsSchema = z
  .number()
  .int()
  .min(CREDENTIALS_MIN_ITERATIONS)
  .max(CREDENTIALS_MAX_ITERATIONS)

export const credentialsTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{32,128}$/)

/** A new password as the server stores it: the proof and how it was derived. */
export const credentialsNewPasswordSchema = z.object({
  salt: credentialsSaltSchema,
  iterations: credentialsIterationsSchema,
  proof: credentialsProofSchema,
})

export type CredentialsNewPassword = z.infer<typeof credentialsNewPasswordSchema>

export const credentialsPasswordFieldSchema = z
  .string()
  .min(
    CREDENTIALS_MIN_PASSWORD_LENGTH,
    `Use at least ${CREDENTIALS_MIN_PASSWORD_LENGTH} characters`,
  )
  .max(1024)

/** A way to sign in that an account can add from its settings. */
export const credentialsSignInMethodSchema = z.enum(['passkey', 'password'])

export type CredentialsSignInMethod = z.infer<typeof credentialsSignInMethodSchema>

/** What a password or passkey can confirm: one of those, or linking one OAuth provider. */
export const credentialsConfirmMethodSchema = z.union([
  credentialsSignInMethodSchema,
  z.templateLiteral(['link-', z.string().regex(/^[a-z0-9-]{1,32}$/)]),
])

export type CredentialsConfirmMethod = CredentialsSignInMethod | `link-${string}`

export const credentialsLinkMethod = (provider: string): CredentialsConfirmMethod =>
  `link-${provider}`

export const credentialsPasskeyLabelSchema = z.string().trim().min(1).max(60)
