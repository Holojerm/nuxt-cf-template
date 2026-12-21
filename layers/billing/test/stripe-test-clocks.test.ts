// Subscription lifecycles recorded from Stripe's sandbox with test clocks
// (test/fixtures/test-clocks.ts), replayed through the webhook's own path:
// normalizeStripeEvent → applyBillingEvent → decideNotification, against a
// real D1 inside workerd. Stripe does not promise delivery order, so each
// lifecycle is also replayed in every order its events could arrive in.

import { env } from 'cloudflare:test'
import { drizzle } from 'drizzle-orm/d1'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'

import * as schema from '~~/server/db/schema'
import {
  applyBillingEvent,
  findActiveEntitlement,
  isBillingLive,
  type BillingEventOutcome,
} from '../server/utils/entitlements'
import { priceCatalogue } from '../server/utils/stripe-prices'
import { normalizeStripeEvent, type StripeEvent } from '../server/utils/stripe-events'
import { decideNotification } from '../server/utils/billing-notifications'
import {
  CLOCK_PRICE,
  CLOCK_USER,
  FAILED_RENEWAL,
  PAID_RENEWAL,
  PERIOD_2,
} from './fixtures/test-clocks'

const db = drizzle(env.DB, { schema })
const CATALOGUE = priceCatalogue({ stripePriceMonthly: CLOCK_PRICE })

// Subscription events never look anything up at Stripe.
const deps = {
  lineItems: () => Promise.reject(new Error('unexpected line-item lookup')),
  paymentRefs: () => Promise.reject(new Error('unexpected payment lookup')),
}

/** What the webhook does with one delivery, short of sending the email. */
async function deliver(event: StripeEvent): Promise<BillingEventOutcome | null> {
  const billingEvent = await normalizeStripeEvent(event, deps)
  if (!billingEvent) return null
  return await applyBillingEvent(db, billingEvent, CATALOGUE)
}

function emailFor(outcome: BillingEventOutcome | null): string {
  return outcome ? decideNotification(outcome).email : 'none'
}

const row = (subscriptionId: string) =>
  db.query.entitlements.findFirst({ where: eq(schema.entitlements.billingRef, subscriptionId) })

async function reset() {
  await db.delete(schema.entitlements)
  await db.delete(schema.billingEvents)
}

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items]
  return items.flatMap((item, i) =>
    permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]),
  )
}

beforeEach(async () => {
  await reset()
  await db
    .insert(schema.users)
    .values({ id: CLOCK_USER, email: `${CLOCK_USER}@example.com`, name: CLOCK_USER })
    .onConflictDoNothing()
})

// Every order of five events is 120 replays: under 1s here, over the 5s default on a busy CI runner.
const ALL_ORDERS_TIMEOUT = 30_000

describe('case 1: the card declines at renewal', () => {
  const f = FAILED_RENEWAL

  it('in the order Stripe sent it: active, renewed, past_due, canceled', async () => {
    // created{incomplete}: the first payment has not landed, so nothing is written.
    expect(await deliver(f.created)).toBeNull()
    expect(await row(f.subscriptionId)).toBeUndefined()

    const paid = await deliver(f.paid)
    expect(paid).toMatchObject({
      kind: 'subscription',
      status: 'active',
      previousStatus: null,
      firstTransactionId: f.firstInvoice,
    })
    expect(emailFor(paid)).toBe('purchase')
    expect(await findActiveEntitlement(db, CLOCK_USER)).not.toBeNull()

    // The period rolls over before the charge is tried: still active, no email.
    const renewed = await deliver(f.renewed)
    expect(renewed).toMatchObject({ status: 'active', previousStatus: 'active' })
    expect(emailFor(renewed)).toBe('none')
    expect((await row(f.subscriptionId))?.currentPeriodEnd?.getTime()).toBe(PERIOD_2.end * 1000)

    // The decline: access stops at once, one email, and Stripe will still retry.
    const declined = await deliver(f.declined)
    expect(declined).toMatchObject({ status: 'past_due', previousStatus: 'active' })
    expect(emailFor(declined)).toBe('payment_failed')
    expect(await findActiveEntitlement(db, CLOCK_USER)).toBeNull()
    expect(isBillingLive(await row(f.subscriptionId).then((r) => r!))).toBe(true)

    // Retries exhausted: Stripe cancels, one more email, nothing left to bill.
    const canceled = await deliver(f.canceled)
    expect(canceled).toMatchObject({ status: 'canceled', previousStatus: 'past_due' })
    expect(emailFor(canceled)).toBe('access_ended')
    expect(await findActiveEntitlement(db, CLOCK_USER)).toBeNull()
    const final = await row(f.subscriptionId)
    expect(isBillingLive(final!)).toBe(false)
    expect(final?.firstTransactionId).toBe(f.firstInvoice)
  })

  it(
    'ends canceled, with the first invoice recorded, in every delivery order',
    async () => {
      const events = [f.created, f.paid, f.renewed, f.declined, f.canceled]
      for (const order of permutations(events)) {
        await reset()
        for (const event of order) await deliver(event)
        const label = order.map((e) => e.id).join(' → ')
        const final = await row(f.subscriptionId)
        expect(final?.status, label).toBe('canceled')
        expect(final?.firstTransactionId, label).toBe(f.firstInvoice)
        expect(await findActiveEntitlement(db, CLOCK_USER), label).toBeNull()
      }
    },
    ALL_ORDERS_TIMEOUT,
  )

  it('sends the access-ended email even when the decline was never delivered', async () => {
    await deliver(f.paid)
    await deliver(f.renewed)
    expect(emailFor(await deliver(f.canceled))).toBe('access_ended')
    // The late decline is older than the cancel: refused, so no second email.
    expect(await deliver(f.declined)).toEqual({ kind: 'ignored', reason: 'stale_event' })
  })
})

describe('case 2: customer.subscription.created arrives after other events', () => {
  it('a late created{incomplete}, as Stripe sends it, changes nothing', async () => {
    const f = FAILED_RENEWAL
    for (const event of [f.paid, f.renewed, f.declined]) await deliver(event)
    expect(await deliver(f.created)).toBeNull()
    expect(await row(f.subscriptionId)).toMatchObject({
      status: 'past_due',
      firstTransactionId: f.firstInvoice,
    })
  })

  it('a late created{active} cannot undo a declined renewal', async () => {
    // The same created, had the subscription started active (a card charged
    // when it was created): status is the only field changed from the record.
    const f = FAILED_RENEWAL
    const createdActive: StripeEvent = {
      ...f.created,
      data: { object: { ...f.created.data.object, status: 'active' } },
    }
    for (const event of [f.paid, f.renewed, f.declined]) await deliver(event)
    expect(await deliver(createdActive)).toEqual({ kind: 'ignored', reason: 'stale_event' })
    expect(await row(f.subscriptionId)).toMatchObject({ status: 'past_due' })
    expect(await findActiveEntitlement(db, CLOCK_USER)).toBeNull()
  })

  it('the renewal arriving first creates the row; the late paid update still records the first invoice', async () => {
    const f = PAID_RENEWAL
    const renewed = await deliver(f.renewed)
    expect(renewed).toMatchObject({
      kind: 'subscription',
      status: 'active',
      previousStatus: null,
      firstTransactionId: null,
    })

    expect(await deliver(f.paid)).toEqual({ kind: 'ignored', reason: 'stale_event' })
    expect(await deliver(f.created)).toBeNull()
    const final = await row(f.subscriptionId)
    expect(final).toMatchObject({ status: 'active', firstTransactionId: f.firstInvoice })
    expect(final?.currentPeriodEnd?.getTime()).toBe(PERIOD_2.end * 1000)
  })

  it(
    'ends active on the renewed period, with the first invoice recorded, in every delivery order',
    async () => {
      const f = PAID_RENEWAL
      for (const order of permutations([f.created, f.paid, f.renewed])) {
        await reset()
        for (const event of order) await deliver(event)
        const label = order.map((e) => e.id).join(' → ')
        const final = await row(f.subscriptionId)
        expect(final?.status, label).toBe('active')
        expect(final?.currentPeriodEnd?.getTime(), label).toBe(PERIOD_2.end * 1000)
        expect(final?.firstTransactionId, label).toBe(f.firstInvoice)
      }
    },
    ALL_ORDERS_TIMEOUT,
  )
})
