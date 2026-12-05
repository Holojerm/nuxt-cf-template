// A finished Checkout Session, handed to whoever in the app needs it.
//
// Entitlements never read this: a subscription is granted from its own
// `customer.subscription.*` events and a pass from the payment. But the session
// is the only place two things appear: the address Checkout collected for
// posted goods, and whatever metadata the app put on it to find its own record
// (createCheckoutSession › `metadata`). An app that sells something posted
// registers here:
//
//   registerCheckoutCompletedHandler('household', async ({ db, checkout }) => { … })
//
// Handlers run for a session that has been paid for (or needed no payment), in
// registration order, before the event is applied to entitlements. So the
// subscription's row may not exist yet: key what you store on
// `checkout.subscriptionId`, not on the row. Like the outcome handlers
// (core's server/utils/billing-outcome.ts) they must be idempotent, and a
// failure is logged and spooled as an ops event, never rethrown: the money
// event must still be applied. Nothing from the session is logged here.

import { z } from 'zod'
import type { ExtensionDb } from '#server/utils/extensions'
import { logEvent } from '#server/utils/log'
import { recordOpsEvent } from '#server/utils/ops'
import { createRegistry } from '#server/utils/registry'
import type { StripeEvent } from './stripe-events'

const ref = z.union([z.string(), z.object({ id: z.string() })]).nullish()
const idOf = (value: z.infer<typeof ref>): string | null =>
  !value ? null : typeof value === 'string' ? value : value.id

const text = z.string().nullish()
const shippingSchema = z
  .object({
    name: text,
    address: z
      .object({
        line1: text,
        line2: text,
        city: text,
        state: text,
        postal_code: text,
        country: text,
      })
      .nullish(),
  })
  .nullish()

const completedSessionSchema = z.object({
  id: z.string(),
  mode: z.string(),
  payment_status: z.string().nullish(),
  subscription: ref,
  payment_intent: ref,
  customer: ref,
  client_reference_id: z.string().max(200).nullish(),
  metadata: z.record(z.string(), z.string()).nullish(),
  // `collected_information` since `2025-03-31.basil`; top-level before it.
  collected_information: z.object({ shipping_details: shippingSchema }).nullish(),
  shipping_details: shippingSchema,
})

export interface CheckoutShipping {
  name: string | null
  line1: string | null
  line2: string | null
  city: string | null
  state: string | null
  postalCode: string | null
  country: string | null
}

export interface CompletedCheckout {
  sessionId: string
  mode: string
  /** False while a delayed payment method (a bank debit) has not settled. */
  paid: boolean
  /** The account the checkout route stamped; null for a session it did not make. */
  userId: string | null
  customerId: string | null
  subscriptionId: string | null
  paymentIntentId: string | null
  metadata: Readonly<Record<string, string>>
  /** Null unless Checkout collected an address (createCheckoutSession › `shippingCountries`). */
  shipping: CheckoutShipping | null
}

const COMPLETED_TYPES = ['checkout.session.completed', 'checkout.session.async_payment_succeeded']

/**
 * The session of a `checkout.session.completed` or `.async_payment_succeeded`
 * event, or null for any other event and for one whose object cannot be read
 * (stripe-events.ts then refuses it with its own error).
 */
export function readCompletedCheckout(event: StripeEvent): CompletedCheckout | null {
  if (!COMPLETED_TYPES.includes(event.type)) return null
  const parsed = completedSessionSchema.safeParse(event.data.object)
  if (!parsed.success) return null
  const session = parsed.data
  const shipping = session.collected_information?.shipping_details ?? session.shipping_details
  const address = shipping?.address
  return {
    sessionId: session.id,
    mode: session.mode,
    paid:
      event.type === 'checkout.session.async_payment_succeeded' ||
      session.payment_status !== 'unpaid',
    userId: session.metadata?.userId ?? session.client_reference_id ?? null,
    customerId: idOf(session.customer),
    subscriptionId: idOf(session.subscription),
    paymentIntentId: idOf(session.payment_intent),
    metadata: session.metadata ?? {},
    shipping: address
      ? {
          name: shipping?.name ?? null,
          line1: address.line1 ?? null,
          line2: address.line2 ?? null,
          city: address.city ?? null,
          state: address.state ?? null,
          postalCode: address.postal_code ?? null,
          country: address.country ?? null,
        }
      : null,
  }
}

export interface CheckoutCompletedContext {
  db: ExtensionDb
  checkout: CompletedCheckout
}

export type CheckoutCompletedHandler = (context: CheckoutCompletedContext) => Promise<void>

const handlers = createRegistry<CheckoutCompletedHandler>()

export const registerCheckoutCompletedHandler = (
  key: string,
  handler: CheckoutCompletedHandler,
): void => handlers.set(key, handler)

/** Run every handler for a paid session. Never throws. */
export async function runCheckoutCompletedHandlers(
  context: CheckoutCompletedContext,
  path?: string,
): Promise<void> {
  if (!context.checkout.paid) return
  for (const [key, handler] of handlers.entries()) {
    try {
      await handler(context)
    } catch (error) {
      logEvent('error', 'checkout_completed_handler_failed', {
        handler: key,
        error: String(error),
      })
      await recordOpsEvent(context.db, {
        kind: 'checkout_completed_handler_failed',
        detail: `handler "${key}" failed for ${context.checkout.sessionId}: what it stores for this purchase is missing`,
        path,
      })
    }
  }
}

/** Test-only: forget every handler. */
export const clearCheckoutCompletedHandlersForTest = (): void => handlers.clear()
