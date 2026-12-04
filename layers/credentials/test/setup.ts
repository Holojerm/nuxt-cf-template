// Resets the credentials state a test file can leave for the next one in the same worker
// (vitest.config.ts runs files without isolation; test/setup.ts covers core).

import { afterAll } from 'vitest'

import { clearCredentialsHooksForTest } from '../server/utils/credentials-hooks'

afterAll(() => {
  clearCredentialsHooksForTest()
})
