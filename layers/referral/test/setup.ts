// Resets the referral state a test file can leave for the next one in the same worker
// (vitest.config.ts runs files without isolation; test/setup.ts covers core).

import { afterAll } from 'vitest'

import { clearWelcomeLedgerForTest } from '../server/utils/referral-ledger'

afterAll(() => {
  clearWelcomeLedgerForTest()
})
