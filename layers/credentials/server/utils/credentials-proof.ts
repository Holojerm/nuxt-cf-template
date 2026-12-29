// Refuse a request whose password proof is not the signed-in account's own.

import { db } from '@nuxthub/db'

import { scryptProofHasher } from './credentials-config'
import { verifyProofForUser } from './credentials-password'

/** Charge `CREDENTIALS_LIMITS.unlock` for the account first: this answers whether a password is right. */
export async function requirePasswordProof(userId: string, proof: string): Promise<void> {
  const verdict = await verifyProofForUser(db, scryptProofHasher, userId, proof)
  if (verdict === 'ok') return
  // 403, not 401: the session is fine, and a 401 reads as "signed out".
  throw createError({
    statusCode: verdict === 'wrong' ? 403 : 409,
    message: verdict === 'wrong' ? 'Wrong password' : 'This account has no password',
    data: { code: verdict === 'wrong' ? 'wrong_password' : 'no_password' },
  })
}
