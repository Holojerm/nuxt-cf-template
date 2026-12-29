// The budget one account has for calls that need its session.
//
// Access checks keep a stolen cookie inside its owner's data; this bounds how
// fast it can copy that data, and says so when it tries. Counted per account,
// not per address, because a scraper changes address and the cookie does not.

import { db } from '@nuxthub/db'
import type { H3Event } from 'nitro/h3'

import { pathForLog } from './log'
import { recordUnauthenticatedOpsEvent } from './ops'
import { rateLimit } from './rate-limit'

/** Well above what a person clicking through the app reaches, uploads and thumbnails included. */
export const SIGNED_IN_LIMITER = { name: 'signed-in', limit: 1500, windowSeconds: 600 }

function isRateLimited(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && 'statusCode' in error && error.statusCode === 429
  )
}

/** Count one gated call against `userId`, or throw 429 and tell the fleet dashboard. */
export async function limitSignedIn(event: H3Event, userId: string): Promise<void> {
  try {
    await rateLimit(event, { ...SIGNED_IN_LIMITER, identifier: userId })
  } catch (error) {
    // The throttled writer, since a blocked script keeps calling.
    if (isRateLimited(error)) {
      await recordUnauthenticatedOpsEvent(db, {
        kind: 'signed_in_rate_limited',
        detail: `Account ${userId} passed ${SIGNED_IN_LIMITER.limit} calls in ${SIGNED_IN_LIMITER.windowSeconds / 60} minutes`,
        path: pathForLog(event.path),
      })
    }
    throw error
  }
}
