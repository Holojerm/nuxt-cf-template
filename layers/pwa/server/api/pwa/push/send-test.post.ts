// POST /api/pwa/push/send-test — one notification to every browser the
// signed-in person turned notifications on in, so they can see push work on a
// real device without waiting for something in the product to cause one.
// Sends only to the caller's own subscriptions; the body is ignored.

import { db } from '@nuxthub/db'

import { rateLimit } from '#server/utils/rate-limit'
import { PUSH_LIMIT, PUSH_TEST_LIMIT, requirePush } from '../../../utils/push'
import { deliverPush } from '../../../utils/push-send'

export default defineEventHandler(async (event) => {
  const keys = requirePush(event)
  await rateLimit(event, PUSH_LIMIT)
  const { user } = await requireUserSession(event)
  // Per account, not per address: each test is a real subrequest to a push
  // service for every browser the person has.
  await rateLimit(event, { ...PUSH_TEST_LIMIT, identifier: user.id })
  const appName = useRuntimeConfig(event).public.appName
  // All zeros means nothing was stored for this account (or what was is gone).
  return deliverPush({ db, keys }, user.id, {
    title: `Test notification from ${appName}`,
    body: 'Notifications work on this device.',
    url: '/settings/device',
  })
})
