// The seam where a feature says how an account proves it is itself before an OAuth
// provider is linked to it. The credentials layer registers password and passkey;
// with nothing registered every account proves its mailbox, which core does itself.
//
// Apart from the grant, and with no import but the registry, so a feature can
// register in an app that has neither OAuth nor magic links.

import type { ExtensionDb } from './extensions'
import { createRegistry } from './registry'

export interface LinkScope {
  userId: string
  /** A provider id from server/api/auth/<provider>. */
  provider: string
}

export interface LinkProofContributor {
  key: string
  /** Does this account hold a credential it can prove? Then the mailed link is not accepted. */
  holds: (db: ExtensionDb, userId: string) => Promise<boolean>
  /** The page where it proves it and starts the link. */
  page: (provider: string) => string
  /** Spend a proof made for exactly this scope. True once, for one of any two callers. */
  spend: (db: ExtensionDb, scope: LinkScope, proof: string) => Promise<boolean>
}

const contributors = createRegistry<LinkProofContributor>()

export const registerLinkProof = (c: LinkProofContributor): void => contributors.set(c.key, c)

/** The feature this account must prove itself to; null when it proves its mailbox. */
export async function linkProofFor(
  db: ExtensionDb,
  userId: string,
): Promise<LinkProofContributor | null> {
  for (const contributor of contributors.values()) {
    if (await contributor.holds(db, userId)) return contributor
  }
  return null
}

/** Test-only: forget every contributor, to exercise core with no features. */
export const clearLinkProofForTest = (): void => contributors.clear()
