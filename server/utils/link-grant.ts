// "Confirm it is you": what linking a provider account takes beyond a session.
//
// A session alone can be stolen, and a provider account linked from a stolen one
// would outlive "sign out everywhere". So a link starts only with a LinkGrant,
// which spendLinkProof() makes from a one-time proof given for this account and
// this provider, and setLinkIntentCookie() (server/utils/identity-link.ts) takes
// nothing else.
//
// ── Which proof ──────────────────────────────────────────────────────────────
// A feature that lets an account hold a credential registers how to prove it
// (server/utils/link-proof.ts); an account that holds one must use it. Every other
// account proves its mailbox: a link to the address on the account, good once,
// for fifteen minutes. That address already opens the account wherever sign-in
// matches by email, so the link grants nothing new and asks for nothing the
// person may have lost.
//
// Not a recent sign-in: "sign out everywhere" re-dates the session that asks for
// it, so whoever holds a stolen one could make it recent.
//
// The mailed token is a `magic_link_tokens` row hashed under its own scope, so it
// can never sign anyone in. Reusing the table brings single use, the mailbox's
// mail budget, the nightly purge and account deletion with it.

import type { ExtensionDb } from './extensions'
import { noteEmail } from './email-notes'
import type { Branding, EmailContent } from './email-templates'
import { linkProofFor } from './link-proof'
import type { LinkScope } from './link-proof'
import {
  consumeMagicLinkToken,
  createMagicLinkToken,
  MAGIC_LINK_TOKEN_PATTERN,
  MAGIC_LINK_TTL_SECONDS,
} from './magic-link'
import type { CreateMagicLinkTokenResult } from './magic-link'
import { findUserById, isUndeliverableAddress } from './users'

declare const granted: unique symbol
/** Permission to link one provider to one account. Only spendLinkProof() makes one. */
export interface LinkGrant extends Readonly<LinkScope> {
  readonly [granted]: true
}

const mailScope = ({ userId, provider }: LinkScope) => `identity-link:${provider}:${userId}`

export type LinkMailRequest =
  | ({ ok: true; email: string } & CreateMagicLinkTokenResult)
  | { ok: false; reason: 'has_credential' | 'no_address' }

/** Mint the mailed proof, for an account that holds no credential. */
export async function requestLinkMail(
  db: ExtensionDb,
  scope: LinkScope,
  now?: Date,
): Promise<LinkMailRequest> {
  if (await linkProofFor(db, scope.userId)) return { ok: false, reason: 'has_credential' }
  // The address on the account now, not the one sealed in the session.
  const user = await findUserById(db, scope.userId)
  if (!user || isUndeliverableAddress(user.email)) return { ok: false, reason: 'no_address' }
  const minted = await createMagicLinkToken(db, { email: user.email, scope: mailScope(scope) }, now)
  return { ok: true, email: user.email, ...minted }
}

/**
 * Trade a proof for the grant, once. Null for none, a wrong or spent one, and one
 * given for another account or provider: those are simply not found. A mailed link
 * asked for before the account held a credential is refused with them.
 */
export async function spendLinkProof(
  db: ExtensionDb,
  { userId, provider }: LinkScope,
  proof: string | undefined,
  now?: Date,
): Promise<LinkGrant | null> {
  if (!proof || !MAGIC_LINK_TOKEN_PATTERN.test(proof)) return null
  const scope = { userId, provider }
  const contributor = await linkProofFor(db, userId)
  const spent = contributor
    ? await contributor.spend(db, scope, proof)
    : (await consumeMagicLinkToken(db, proof, now, mailScope(scope))).ok
  return spent ? (scope as LinkGrant) : null
}

/** The mailed proof. `url` opens /account, whose button spends it. */
export function linkProofEmail(
  brand: Branding,
  { label, url }: { label: string; url: string },
): EmailContent {
  return noteEmail(brand, {
    subject: `Confirm it’s you to link ${label} to ${brand.appName}`,
    heading: 'Confirm it’s you',
    paragraphs: [
      `Someone signed in to your account asked to add ${label} as a way to sign in. If that was you, open this link in the browser where you’re signed in.`,
      `It works once and expires in ${MAGIC_LINK_TTL_SECONDS / 60} minutes.`,
      'If it wasn’t you, don’t open it. Sign in and choose “Sign out everywhere” on your account page.',
    ],
    button: { label: `Link ${label}`, url },
    footnote: `You’re receiving this because someone asked to change how you sign in to ${brand.appName}.`,
  })
}
