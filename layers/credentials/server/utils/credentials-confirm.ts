// "Confirm it is you": what adding a way to sign in takes beyond a session.
//
// A session alone can be stolen, and a passkey or password added from a stolen
// one would outlive "sign out everywhere". So the routes that add one
// (passkeys/register, password/first, and core's OAuth linking through
// server/utils/link-proof.ts) spend a confirmation: a random token, good once, for
// one account, for one method, for ten minutes. It is issued for
// the account's password, an assertion from one of its passkeys or, only when it
// has neither, a link mailed to its address.
//
// Not a recent sign-in instead of the link: "sign out everywhere" re-dates the
// session that asks for it, so whoever holds a stolen one could make it recent.
//
// Confirmations and the challenges of the passkey assertion live in
// `credential_challenges`, under an id that carries account and method: another
// account's, or one for the other method, is simply not found.

import { and, eq, gt } from 'drizzle-orm'
import { createError } from 'nuxt/server'

import * as tables from '../db/schema'
import type { ExtensionDb } from '#server/utils/extensions'
import { sha256Hex } from '#server/utils/hash'
import { findUserById, isUndeliverableAddress } from '#server/utils/users'
import type {
  CredentialsConfirmMethod,
  CredentialsSignInMethod,
} from '../../shared/utils/credentials-schemas'
import {
  consumeCredentialToken,
  generateCredentialToken,
  mintCredentialToken,
  peekCredentialToken,
} from './credentials-tokens'
import type { CredentialTokenFailure, MintCredentialTokenResult } from './credentials-tokens'

/** Long enough to make a passkey after confirming, short enough not to outlive the visit. */
export const CONFIRMATION_TTL_SECONDS = 10 * 60

/** Who is confirming, and what for. */
export interface ConfirmationScope {
  userId: string
  method: CredentialsConfirmMethod
}

/** The mailed link confirms this layer's own methods. Core mails its own for a link. */
interface MailedScope extends ConfirmationScope {
  method: CredentialsSignInMethod
}

/** The stored id of a passkey challenge asked for by this account, for this method. */
export const confirmChallengeId = (scope: ConfirmationScope, attemptId: string): string =>
  `confirm-challenge:${scope.method}:${scope.userId}:${attemptId}`

const confirmationId = async (scope: ConfirmationScope, token: string): Promise<string> =>
  `confirmation:${scope.method}:${scope.userId}:${await sha256Hex(`credentials-confirmation:${token}`)}`

/** Issue a confirmation. Only after a proof has been checked. */
export async function issueConfirmation(
  db: ExtensionDb,
  scope: ConfirmationScope,
  now: number = Date.now(),
): Promise<string> {
  const token = generateCredentialToken()
  await db.insert(tables.credentialChallenges).values({
    attemptId: await confirmationId(scope, token),
    // Never read. Random, so this row could not pass for a challenge anyone can answer.
    challenge: generateCredentialToken(),
    expiresAt: new Date(now + CONFIRMATION_TTL_SECONDS * 1000),
  })
  return token
}

/** Is this confirmation good, without spending it? For the first call of a passkey ceremony. */
export async function hasConfirmation(
  db: ExtensionDb,
  scope: ConfirmationScope,
  token: string | undefined,
  now: number = Date.now(),
): Promise<boolean> {
  if (!token) return false
  const row = await db.query.credentialChallenges.findFirst({
    where: and(
      eq(tables.credentialChallenges.attemptId, await confirmationId(scope, token)),
      gt(tables.credentialChallenges.expiresAt, new Date(now)),
    ),
    columns: { attemptId: true },
  })
  return Boolean(row)
}

/** Spend a confirmation. One DELETE, so of two requests carrying it one gets true. */
export async function spendConfirmation(
  db: ExtensionDb,
  scope: ConfirmationScope,
  token: string | undefined,
  now: number = Date.now(),
): Promise<boolean> {
  if (!token) return false
  const rows = await db
    .delete(tables.credentialChallenges)
    .where(
      and(
        eq(tables.credentialChallenges.attemptId, await confirmationId(scope, token)),
        gt(tables.credentialChallenges.expiresAt, new Date(now)),
      ),
    )
    .returning({ attemptId: tables.credentialChallenges.attemptId })
  return rows.length > 0
}

/** 403, not 401: the session is fine. `nuxt/server`'s, so a WebAuthn callback may throw it. */
export const confirmationRequired = () =>
  createError({
    status: 403,
    message: 'Confirm it is you first',
    data: { code: 'confirm_required' },
  })

/** Does this account already sign in with this layer, by password or passkey? */
export async function hasCredential(db: ExtensionDb, userId: string): Promise<boolean> {
  const [[password], [passkey]] = await db.batch([
    db
      .select({ userId: tables.credentialPasswords.userId })
      .from(tables.credentialPasswords)
      .where(eq(tables.credentialPasswords.userId, userId))
      .limit(1),
    db
      .select({ id: tables.credentialPasskeys.id })
      .from(tables.credentialPasskeys)
      .where(eq(tables.credentialPasskeys.userId, userId))
      .limit(1),
  ])
  return Boolean(password ?? passkey)
}

export type ConfirmLinkRequest =
  | ({ ok: true } & MintCredentialTokenResult)
  | { ok: false; reason: 'has_credential' | 'no_address' }

/**
 * Mint the link for an account with neither password nor passkey (it came from a
 * magic link or OAuth), so it can add its first. An account that has one proves
 * that instead; whoever lost both kinds has the password reset.
 */
export async function requestConfirmLink(
  db: ExtensionDb,
  { userId, method }: MailedScope,
  now?: number,
): Promise<ConfirmLinkRequest> {
  if (await hasCredential(db, userId)) return { ok: false, reason: 'has_credential' }
  // The address on the account now, not the one sealed in the session.
  const user = await findUserById(db, userId)
  if (!user || isUndeliverableAddress(user.email)) return { ok: false, reason: 'no_address' }
  const minted = await mintCredentialToken(db, {
    purpose: `confirm-${method}`,
    email: user.email,
    payload: { userId },
    now,
  })
  return { ok: true, ...minted }
}

export type RedeemConfirmLinkResult =
  | { ok: true; confirmation: string }
  | { ok: false; reason: CredentialTokenFailure }

/**
 * Trade the mailed token for a confirmation. Another account's link is unknown
 * here and stays unspent. A link asked for before the account gained a password
 * or passkey is dead: from then on that is the proof.
 */
export async function redeemConfirmLink(
  db: ExtensionDb,
  scope: MailedScope,
  token: string,
  now: number = Date.now(),
): Promise<RedeemConfirmLinkResult> {
  const purpose = `confirm-${scope.method}` as const
  const peeked = await peekCredentialToken(db, purpose, token, now)
  if (!peeked.ok) return peeked
  if (peeked.record.payload?.userId !== scope.userId || (await hasCredential(db, scope.userId))) {
    return { ok: false, reason: 'invalid' }
  }
  const consumed = await consumeCredentialToken(db, purpose, token, now)
  if (!consumed.ok) return consumed
  return { ok: true, confirmation: await issueConfirmation(db, scope, now) }
}
