// Stripe REST API client: the small slice the layer calls server-side, with
// `fetch` and form encoding. No Stripe package: hosted Checkout needs no
// browser script, and these few calls do not earn a dependency.
//
// Needs a secret key in NUXT_STRIPE_SECRET_KEY (a restricted key works: write
// on Checkout Sessions, Customer portal and Subscriptions; read on Invoices,
// and on Prices for an app that calls retrievePrice).
// It is required once billing is on: checkout, the cancel button on /account
// and the webhook's own lookups all call this.
//
// Docs: docs.stripe.com/api

import type { BillingItemLike } from './stripe-prices'

/**
 * The API version every request is pinned to, so a change of the account's
 * default cannot change a response shape under this code. Managed Payments
 * needs `2025-03-31.basil` or later. Create the webhook endpoint on the same
 * version: the event payloads the webhook parses are shaped by the ENDPOINT's
 * version, not by this header.
 */
export const STRIPE_API_VERSION = '2026-11-18.endive'

const STRIPE_API_BASE = 'https://api.stripe.com'
const REQUEST_TIMEOUT_MS = 10_000

/**
 * `override` is NUXT_STRIPE_API_BASE: empty (the default) means Stripe's own
 * host. It exists so the replay script and tests can point the client at a
 * stub; the key is sent wherever it points, so a deployment never sets it.
 */
export function stripeApiBase(override = ''): string {
  return override ? override.replace(/\/+$/, '') : STRIPE_API_BASE
}

/**
 * A failed Stripe call, reduced to what is safe to log: the HTTP status (0 when
 * no response arrived) and Stripe's short snake_case error code (its error type
 * when it sent no code). The response body is never kept, because it can echo
 * customer data, and neither is the key.
 */
export class StripeApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
  ) {
    super(`Stripe API error: status ${status}, code ${code ?? 'none'}`)
    this.name = 'StripeApiError'
  }
}

export interface StripeClientOptions {
  secretKey: string
  apiBase?: string
}

type Params = [key: string, value: string][]

async function stripeRequest<T>(
  opts: StripeClientOptions,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  params: Params = [],
): Promise<T> {
  const encoded = new URLSearchParams(params).toString()
  const url = `${stripeApiBase(opts.apiBase)}${path}${method === 'GET' && encoded ? `?${encoded}` : ''}`
  let res: Response
  try {
    res = await fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${opts.secretKey}`,
        'stripe-version': STRIPE_API_VERSION,
        ...(method === 'POST' ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
      },
      ...(method === 'POST' ? { body: encoded } : {}),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch {
    throw new StripeApiError(0, 'network_error')
  }
  if (res.ok) return (await res.json()) as T

  let code: string | null = null
  try {
    const error = ((await res.json()) as { error?: { code?: unknown; type?: unknown } }).error
    const raw = error?.code ?? error?.type
    if (typeof raw === 'string' && /^[a-z0-9_]{1,64}$/.test(raw)) code = raw
  } catch {
    // Not JSON (a gateway page): status alone is the signal.
  }
  throw new StripeApiError(res.status, code)
}

export interface CheckoutSessionInput extends StripeClientOptions {
  /** `subscription` for the monthly plan, `payment` for the one-time pass. */
  mode: 'subscription' | 'payment'
  priceId: string
  /** The signed-in account. Set by this server, never by the browser. */
  userId: string
  /** An existing Stripe customer (`cus_…`) to reuse; wins over `customerEmail`. */
  customerId?: string | null
  customerEmail?: string | null
  successUrl: string
  cancelUrl: string
  /**
   * Sell through Managed Payments (the default) or, with `false`, through
   * ordinary Checkout with this account as the seller. Physical goods need
   * `false`: Managed Payments sells digital products only.
   */
  managed?: boolean
  /** Ordinary Checkout only: have Stripe Tax work out the tax. Default true. */
  automaticTax?: boolean
  /**
   * Ordinary Checkout only: ISO country codes Checkout may post to. Any entry
   * makes Checkout ask for a shipping address.
   */
  shippingCountries?: readonly string[]
  /**
   * Ordinary Checkout only: a line under the pay button, for what the button
   * cannot say (that a plan will not renew).
   */
  submitMessage?: string
  /**
   * More metadata, on the session and on the subscription or payment. It finds
   * things for the app (registerCheckoutCompletedHandler); it never decides
   * what was bought. `userId` cannot be set here.
   */
  metadata?: Readonly<Record<string, string>>
  /**
   * Subscriptions only: take the card now and the first charge at this moment
   * (Unix seconds). Stripe calls the wait a trial: the subscription is
   * `trialing` until then, which grants access like `active`, so an app that
   * must not grant early checks for itself. Stripe refuses a moment less than
   * 48 hours ahead, counted when the session is made, or more than 730 days.
   * Never with `metadata.renew = off`, which would end it when the wait does.
   */
  trialEnd?: number
}

/** Stripe refuses a submit message longer than this. */
export const SUBMIT_MESSAGE_MAX = 1200

/**
 * Create a hosted Checkout Session.
 *
 * By default it is sold through Stripe Managed Payments (Stripe, as Link, is
 * the merchant of record and owns tax, fraud and disputes). Managed Payments
 * works only on hosted Checkout, takes no `automatic_tax`, shipping, custom
 * text, `payment_method_types` or statement-descriptor parameters, and needs
 * an eligible tax code on the product.
 *
 * `managed: false` is ordinary Checkout: this account is the seller, Stripe
 * Tax works out the tax (it needs a head office address under Settings › Tax,
 * and a tax code on the product), and Checkout can collect the address goods
 * are posted to. The parameter is always sent, because an account can have
 * Managed Payments on by default.
 *
 * The account travels three ways because each event reads a different object:
 * the session (`client_reference_id`, `metadata`), the subscription
 * (`subscription_data.metadata`) and the payment (`payment_intent_data.metadata`).
 */
export async function createCheckoutSession(
  input: CheckoutSessionInput,
): Promise<{ id: string; url: string }> {
  const managed = input.managed !== false
  const extra = Object.entries(input.metadata ?? {}).filter(([key]) => key !== 'userId')
  const params: Params = [
    ['mode', input.mode],
    ['managed_payments[enabled]', String(managed)],
    ['line_items[0][price]', input.priceId],
    ['line_items[0][quantity]', '1'],
    ['success_url', input.successUrl],
    ['cancel_url', input.cancelUrl],
    ['client_reference_id', input.userId],
    ['metadata[userId]', input.userId],
  ]
  for (const [key, value] of extra) params.push([`metadata[${key}]`, value])
  const carried = input.mode === 'subscription' ? 'subscription_data' : 'payment_intent_data'
  params.push([`${carried}[metadata][userId]`, input.userId])
  for (const [key, value] of extra) params.push([`${carried}[metadata][${key}]`, value])
  if (input.mode === 'subscription') {
    // Flexible billing mode: accepted with Managed Payments (checked in test
    // mode 2026-11-22). A scheduled cancel then reads as `cancel_at` alone,
    // which stripe-events.ts handles.
    params.push(['subscription_data[billing_mode][type]', 'flexible'])
    if (input.trialEnd) {
      params.push(['subscription_data[trial_end]', String(Math.floor(input.trialEnd))])
    }
  }
  if (!managed) {
    if (input.automaticTax !== false) params.push(['automatic_tax[enabled]', 'true'])
    const countries = input.shippingCountries ?? []
    countries.forEach((country, i) =>
      params.push([`shipping_address_collection[allowed_countries][${i}]`, country]),
    )
    if (input.submitMessage) {
      params.push([
        'custom_text[submit][message]',
        input.submitMessage.slice(0, SUBMIT_MESSAGE_MAX),
      ])
    }
    // A returning customer: let Checkout save the address it collects, which
    // Stripe Tax and a shipping address both require of an existing customer.
    if (input.customerId) {
      if (input.automaticTax !== false) params.push(['customer_update[address]', 'auto'])
      if (countries.length) params.push(['customer_update[shipping]', 'auto'])
    }
  }
  // Stripe refuses a session that names both.
  if (input.customerId) params.push(['customer', input.customerId])
  else if (input.customerEmail) params.push(['customer_email', input.customerEmail])

  const session = await stripeRequest<{ id?: string; url?: string | null }>(
    input,
    'POST',
    '/v1/checkout/sessions',
    params,
  )
  if (!session.id || !session.url) throw new StripeApiError(200, 'no_checkout_url')
  return { id: session.id, url: session.url }
}

export interface PortalLinks {
  overviewUrl: string
  cancelUrl: string | null
  updatePaymentMethodUrl: string | null
}

async function portalSession(
  opts: StripeClientOptions,
  customerId: string,
  returnUrl: string,
  flow: Params = [],
): Promise<string> {
  const session = await stripeRequest<{ url?: string }>(
    opts,
    'POST',
    '/v1/billing_portal/sessions',
    [['customer', customerId], ['return_url', returnUrl], ...flow],
  )
  if (!session.url) throw new StripeApiError(200, 'no_portal_url')
  return session.url
}

/**
 * Mint customer-portal links. Each URL is a short-lived session that logs the
 * customer straight in, so they must never be cached or shared: mint per click.
 *
 * With `subscriptionId` (the customer's live subscription) the result also
 * carries deep links to "cancel this subscription" and "update the payment
 * method". Whether a cancel ends the subscription now or at the period end is
 * the portal's own setting (Dashboard › Settings › Billing › Customer portal);
 * the layer expects "at the end of the billing period".
 */
export async function createPortalLinks(
  opts: StripeClientOptions & {
    customerId: string
    returnUrl: string
    subscriptionId?: string | null
  },
): Promise<PortalLinks> {
  const { customerId, returnUrl, subscriptionId } = opts
  const [overviewUrl, cancelUrl, updatePaymentMethodUrl] = await Promise.all([
    portalSession(opts, customerId, returnUrl),
    subscriptionId
      ? portalSession(opts, customerId, returnUrl, [
          ['flow_data[type]', 'subscription_cancel'],
          ['flow_data[subscription_cancel][subscription]', subscriptionId],
        ])
      : null,
    subscriptionId
      ? portalSession(opts, customerId, returnUrl, [['flow_data[type]', 'payment_method_update']])
      : null,
  ])
  return { overviewUrl, cancelUrl, updatePaymentMethodUrl }
}

/**
 * Cancel a subscription immediately: `DELETE /v1/subscriptions/{id}`.
 *
 * Resolves `'already_canceled'` when Stripe refuses but the subscription reads
 * back as canceled (or is gone): that state is final, so the goal (it will not
 * bill again) holds. Every other failure throws a StripeApiError.
 */
export async function cancelSubscription(
  opts: StripeClientOptions & { subscriptionId: string },
): Promise<'canceled' | 'already_canceled'> {
  const path = `/v1/subscriptions/${encodeURIComponent(opts.subscriptionId)}`
  try {
    await stripeRequest(opts, 'DELETE', path)
    return 'canceled'
  } catch (error) {
    if (!(error instanceof StripeApiError) || error.status < 400 || error.status >= 500) throw error
    if (error.status === 401 || error.status === 403) throw error
    try {
      const current = await stripeRequest<{ status?: string }>(opts, 'GET', path)
      if (current.status === 'canceled') return 'already_canceled'
    } catch (lookup) {
      if (lookup instanceof StripeApiError && lookup.status === 404) return 'already_canceled'
    }
    throw error
  }
}

/**
 * Turn a subscription's renewal off (it ends at the period already paid for)
 * or back on. `cancel_at_period_end` is the one switch, in classic and
 * flexible billing mode alike (checked in test mode 2026-12-05); the change
 * comes back as `customer.subscription.updated`, which is what moves the row.
 */
export async function setSubscriptionRenewal(
  opts: StripeClientOptions & { subscriptionId: string; renew: boolean },
): Promise<void> {
  await stripeRequest(
    opts,
    'POST',
    `/v1/subscriptions/${encodeURIComponent(opts.subscriptionId)}`,
    [['cancel_at_period_end', String(!opts.renew)]],
  )
}

/** `metadata.renew` on a subscription whose buyer chose not to renew. */
export const RENEW_OFF = 'off'

/**
 * Honour "do not renew" chosen at checkout. Stripe cannot create a Checkout
 * subscription that already ends, so the checkout route marks it
 * (`metadata.renew = off`) and the webhook calls this once it exists.
 *
 * The mark is cleared in the same request that schedules the end, and nothing
 * is sent when it is already gone: a redelivered event cannot switch renewal
 * off again after the customer has turned it on.
 */
export async function applyRenewalChoice(
  opts: StripeClientOptions & { subscriptionId: string },
): Promise<'switched_off' | 'unmarked'> {
  const path = `/v1/subscriptions/${encodeURIComponent(opts.subscriptionId)}`
  const current = await stripeRequest<{
    metadata?: Record<string, string> | null
  }>(opts, 'GET', path)
  if (current.metadata?.renew !== RENEW_OFF) return 'unmarked'
  await stripeRequest(opts, 'POST', path, [
    ['cancel_at_period_end', 'true'],
    ['metadata[renew]', ''],
  ])
  return 'switched_off'
}

export interface PriceDetails {
  id: string
  /** Lowercase ISO 4217, as Stripe sends it. */
  currency: string
  /** In the currency's smallest unit; null for a price with no fixed amount. */
  unitAmount: number | null
  /** How often it bills; null for a one-time price. */
  interval: 'day' | 'week' | 'month' | 'year' | null
  active: boolean
}

/**
 * What a price charges, so a page can show the amount Checkout will ask for
 * rather than a copy kept in config. Needs read on Prices.
 */
export async function retrievePrice(
  opts: StripeClientOptions & { priceId: string },
): Promise<PriceDetails> {
  const price = await stripeRequest<{
    id?: string
    currency?: string
    unit_amount?: number | null
    active?: boolean
    recurring?: { interval?: PriceDetails['interval'] } | null
  }>(opts, 'GET', `/v1/prices/${encodeURIComponent(opts.priceId)}`)
  if (!price.id || !price.currency) throw new StripeApiError(200, 'no_price')
  return {
    id: price.id,
    currency: price.currency,
    unitAmount: price.unit_amount ?? null,
    interval: price.recurring?.interval ?? null,
    active: price.active !== false,
  }
}

interface LineItemList {
  data?: { price?: { id?: string; product?: string | { id?: string } | null } | null }[]
}

/**
 * What a Checkout Session actually sold. The `checkout.session.completed`
 * payload carries no line items, and the price is the one thing that may decide
 * what a purchase grants (see stripe-prices.ts), so the webhook asks.
 */
export async function listCheckoutLineItems(
  opts: StripeClientOptions & { sessionId: string },
): Promise<BillingItemLike[]> {
  const list = await stripeRequest<LineItemList>(
    opts,
    'GET',
    `/v1/checkout/sessions/${encodeURIComponent(opts.sessionId)}/line_items`,
    [['limit', '20']],
  )
  return (list.data ?? []).map((item) => {
    const product = item.price?.product
    return {
      price: item.price?.id
        ? {
            id: item.price.id,
            product_id: typeof product === 'string' ? product : (product?.id ?? null),
          }
        : null,
    }
  })
}

export interface PaymentRefs {
  /** The invoice the payment settled (`in_…`). Managed Payments writes one for a one-time payment too. */
  invoiceId: string | null
  /** The subscription that invoice belongs to (`sub_…`); null for a one-time payment. */
  subscriptionId: string | null
}

interface InvoicePaymentList {
  data?: {
    invoice?:
      | string
      | {
          id?: string
          parent?: {
            subscription_details?: { subscription?: string | { id?: string } | null } | null
          } | null
        }
      | null
  }[]
}

/**
 * Which invoice and subscription a payment belongs to, or null for a payment
 * with no invoice. A refund or dispute names only the charge and its
 * PaymentIntent, and a subscription's entitlement is keyed on the
 * subscription, so the webhook asks. Under Managed Payments a one-time pass
 * has an invoice as well, with no subscription on it.
 */
export async function findPaymentRefs(
  opts: StripeClientOptions & { paymentIntentId: string },
): Promise<PaymentRefs | null> {
  const list = await stripeRequest<InvoicePaymentList>(opts, 'GET', '/v1/invoice_payments', [
    ['payment[type]', 'payment_intent'],
    ['payment[payment_intent]', opts.paymentIntentId],
    ['expand[]', 'data.invoice'],
    ['limit', '1'],
  ])
  const invoice = list.data?.[0]?.invoice
  if (!invoice) return null
  if (typeof invoice === 'string') return { invoiceId: invoice, subscriptionId: null }
  const subscription = invoice.parent?.subscription_details?.subscription
  return {
    invoiceId: invoice.id ?? null,
    subscriptionId: typeof subscription === 'string' ? subscription : (subscription?.id ?? null),
  }
}
