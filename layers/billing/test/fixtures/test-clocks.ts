// Subscription webhooks recorded from Stripe's sandbox with test clocks on
// 2026-12-13 (API version 2026-11-18.endive), in the order Stripe created them.
// Objects are trimmed to the fields stripe-events.ts reads plus a few that
// explain the story (`canceled_at`, `cancellation_details`); ids are renamed,
// timestamps are as recorded. `created` is wall-clock time, while the periods
// are on the test clock, which is why they sit a month apart.
//
// Both subscriptions were created `default_incomplete` and then paid, so each
// starts `created{incomplete}` → `updated{active}`. Only `customer.subscription.*`
// events are kept: the layer subscribes to no `invoice.*` event.

import type { StripeEvent } from '../../server/utils/stripe-events'

export const CLOCK_USER = 'user-clock'
export const CLOCK_PRICE = 'price_monthly'

/** The first period, and the one the declined renewal would have paid for. */
export const PERIOD_1 = { start: 1797208469, end: 1799886869 }
export const PERIOD_2 = { start: 1799886869, end: 1802565269 }

interface SubscriptionFields {
  status: string
  latestInvoice: string
  period: { start: number; end: number }
  canceledAt?: number
  cancellationReason?: string
}

function subscriptionEvent(
  id: string,
  type: string,
  created: number,
  sub: string,
  fields: SubscriptionFields,
  previousAttributes?: Record<string, unknown>,
): StripeEvent {
  return {
    id,
    type,
    created,
    data: {
      object: {
        id: sub,
        status: fields.status,
        customer: sub.replace('sub_', 'cus_'),
        metadata: { userId: CLOCK_USER },
        cancel_at_period_end: false,
        cancel_at: null,
        canceled_at: fields.canceledAt ?? null,
        ended_at: fields.canceledAt ?? null,
        cancellation_details: { reason: fields.cancellationReason ?? null },
        latest_invoice: fields.latestInvoice,
        items: {
          data: [
            {
              current_period_start: fields.period.start,
              current_period_end: fields.period.end,
              price: { id: CLOCK_PRICE, product: 'prod_clock' },
            },
          ],
        },
      },
      ...(previousAttributes ? { previous_attributes: previousAttributes } : {}),
    },
  }
}

/**
 * Case 1: the card declines at renewal. The renewal invoice was retried eight
 * times over three weeks (Smart Retries, the sandbox's default), then Stripe
 * canceled the subscription. The `invoice.payment_failed` events in between
 * change nothing on the subscription, so no `customer.subscription.*` fires.
 */
export const FAILED_RENEWAL = (() => {
  const sub = 'sub_clock_renewal'
  const first = 'in_clock_first'
  const renewal = 'in_clock_renewal'
  return {
    subscriptionId: sub,
    firstInvoice: first,
    created: subscriptionEvent('evt_renewal_1', 'customer.subscription.created', 1797208472, sub, {
      status: 'incomplete',
      latestInvoice: first,
      period: PERIOD_1,
    }),
    paid: subscriptionEvent(
      'evt_renewal_2',
      'customer.subscription.updated',
      1797208474,
      sub,
      { status: 'active', latestInvoice: first, period: PERIOD_1 },
      { status: 'incomplete' },
    ),
    // The period rolls over when the renewal invoice is drafted, before any charge.
    renewed: subscriptionEvent(
      'evt_renewal_3',
      'customer.subscription.updated',
      1797208483,
      sub,
      { status: 'active', latestInvoice: renewal, period: PERIOD_2 },
      {
        items: {
          data: [{ current_period_start: PERIOD_1.start, current_period_end: PERIOD_1.end }],
        },
        latest_invoice: first,
      },
    ),
    declined: subscriptionEvent(
      'evt_renewal_4',
      'customer.subscription.updated',
      1797208488,
      sub,
      { status: 'past_due', latestInvoice: renewal, period: PERIOD_2 },
      { status: 'active' },
    ),
    canceled: subscriptionEvent('evt_renewal_5', 'customer.subscription.deleted', 1797208537, sub, {
      status: 'canceled',
      latestInvoice: renewal,
      period: PERIOD_2,
      canceledAt: 1801100172,
      cancellationReason: 'payment_failed',
    }),
  }
})()

/** Case 2's subscription: a sign-up, then one renewal that the card paid. */
export const PAID_RENEWAL = (() => {
  const sub = 'sub_clock_paid'
  const first = 'in_clock_paid_first'
  const renewal = 'in_clock_paid_renewal'
  return {
    subscriptionId: sub,
    firstInvoice: first,
    created: subscriptionEvent('evt_paid_1', 'customer.subscription.created', 1797208548, sub, {
      status: 'incomplete',
      latestInvoice: first,
      period: PERIOD_1,
    }),
    paid: subscriptionEvent(
      'evt_paid_2',
      'customer.subscription.updated',
      1797208550,
      sub,
      { status: 'active', latestInvoice: first, period: PERIOD_1 },
      { status: 'incomplete' },
    ),
    renewed: subscriptionEvent(
      'evt_paid_3',
      'customer.subscription.updated',
      1797208553,
      sub,
      { status: 'active', latestInvoice: renewal, period: PERIOD_2 },
      {
        items: {
          data: [{ current_period_start: PERIOD_1.start, current_period_end: PERIOD_1.end }],
        },
        latest_invoice: first,
      },
    ),
  }
})()
