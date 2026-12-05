// Resets the billing state a test file can leave for the next one in the same worker
// (vitest.config.ts runs files without isolation; test/setup.ts covers core). The setters
// go back to the defaults the modules start with, which registerBillingExtensions
// overrides from runtimeConfig in an app.

import { afterAll } from 'vitest'

import { clearUnknownUserExpectationsForTest } from '../server/utils/billing-expectations'
import {
  setBillingNotify,
  setSkipUndeliverableRecipients,
} from '../server/utils/billing-notifications'
import { clearCheckoutCompletedHandlersForTest } from '../server/utils/checkout-completed'
import { setPassDays, setStackAtBilled } from '../server/utils/entitlements'

afterAll(() => {
  clearUnknownUserExpectationsForTest()
  clearCheckoutCompletedHandlersForTest()
  setPassDays(30)
  setStackAtBilled(false)
  setBillingNotify(true)
  setSkipUndeliverableRecipients(false)
})
