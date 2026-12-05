// Spec 3 — cancel → lose access.
//
// The mirror image of Spec 2: a subscription that was genuinely granting
// access stops, through the same real webhook path a Stripe cancellation
// takes, and every surface that promises access has to agree it's gone —
// the gate (layers/billing/app/middleware/subscription.ts), the account page, and
// GET /api/billing/entitlement. Plus the case that isn't a cancellation at
// all: a failed payment (`past_due`), which layers/billing/server/utils/billing-state.ts
// treats as recoverable dunning rather than an ended plan, and which
// subscription.ts routes to /account (where the fix — update the card —
// lives) instead of /pricing (where it would look like re-selling something
// already being paid for).
//
// Each case signs in as its own fresh user and buys its own subscription
// first, rather than reusing one from purchase-access.spec.ts: Playwright
// runs spec files across workers with no ordering guarantee, so the only
// dependable way to reach "a subscription that was granting access" is to
// put it there in this file, through the same buy step Spec 2 proves works.

import {
  billingE2e,
  DAY_MS,
  expect,
  expectAccess,
  expectBounced,
  expectUnlocked,
  expectWebhookAccepted,
  subscriptionEvent,
  test,
  uniqueEmail,
  uniqueStripeRef,
  watchForViolations,
} from './fixtures'

test.describe('cancel → lose access', () => {
  test('canceling a subscription revokes dashboard access', async ({
    signInAs,
    sendStripeEvent,
  }) => {
    const email = uniqueEmail('cancel-subscription')
    const { userId, page, context } = await signInAs(email, 'Canceling Subscriber')
    const violations = watchForViolations(page)

    const subscriptionId = uniqueStripeRef('sub_', 'cancel-subscription')
    await expectWebhookAccepted(
      await sendStripeEvent(
        subscriptionEvent({
          eventType: 'customer.subscription.created',
          userId,
          subscriptionId,
          status: 'active',
          currentPeriodEndsAt: new Date(Date.now() + 30 * DAY_MS),
        }),
      ),
    )

    // Access really was granted before it's taken away — otherwise a
    // passing redirect assertion below could just mean the buy step silently
    // failed rather than that the cancellation worked.
    await expectUnlocked(page)

    await expectWebhookAccepted(
      await sendStripeEvent(
        subscriptionEvent({
          eventType: 'customer.subscription.deleted',
          userId,
          subscriptionId,
          status: 'canceled',
          currentPeriodEndsAt: new Date(),
        }),
      ),
    )

    if (billingE2e.gatedPath) await expectBounced(page, billingE2e.upsellPathPrefix)

    if (billingE2e.accountPlan) {
      await page.goto('/account')
      await expect(page.getByText("You don't have an active plan.")).toBeVisible()
    }

    const entitlement = await context.request.get('/api/billing/entitlement')
    const body = (await entitlement.json()) as {
      active: boolean
      state: string
    }
    expect(body.active).toBe(false)
    expect(body.state).toBe('inactive')
    await expectAccess({ page, request: context.request }, 'denied')

    await violations.assertClean()
  })

  test('a past_due subscription routes the gated page to /account, not /pricing', async ({
    signInAs,
    sendStripeEvent,
  }) => {
    const email = uniqueEmail('past-due-subscription')
    const { userId, page, context } = await signInAs(email, 'Dunning Subscriber')
    const violations = watchForViolations(page)

    const subscriptionId = uniqueStripeRef('sub_', 'past-due-subscription')
    await expectWebhookAccepted(
      await sendStripeEvent(
        subscriptionEvent({
          eventType: 'customer.subscription.created',
          userId,
          subscriptionId,
          status: 'active',
          currentPeriodEndsAt: new Date(Date.now() + 30 * DAY_MS),
        }),
      ),
    )

    await expectWebhookAccepted(
      await sendStripeEvent(
        subscriptionEvent({
          eventType: 'customer.subscription.updated',
          userId,
          subscriptionId,
          status: 'past_due',
          currentPeriodEndsAt: new Date(),
        }),
      ),
    )

    // Not /pricing: layers/billing/app/middleware/subscription.ts sends a past_due account
    // to /account specifically, because /pricing would read as "buy the
    // thing you're already paying for" to someone mid-dunning.
    if (billingE2e.gatedPath) await expectBounced(page, '/account')
    else if (billingE2e.accountPlan) await page.goto('/account')

    // layers/billing/app/components/Billing/PastDueAlert.vue — shared between the layout
    // banner and this page specifically so the two can't tell two different
    // stories about the same failed payment.
    if (billingE2e.gatedPath || billingE2e.accountPlan) {
      await expect(page.getByText("Your last payment didn't go through")).toBeVisible()
    }

    const entitlement = await context.request.get('/api/billing/entitlement')
    const body = (await entitlement.json()) as {
      active: boolean
      state: string
    }
    expect(body.active).toBe(false)
    expect(body.state).toBe('past_due')
    await expectAccess({ page, request: context.request }, 'denied')

    await violations.assertClean()
  })
})
