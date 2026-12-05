// Which Stripe price grants what. Built from runtime config, used by the
// checkout route to pick the price for a plan and by the webhook before any
// entitlement row is created.
//
// The price id is the one thing on an event Stripe sets from what was actually
// paid for, so the price decides the kind of grant and the product it unlocks.
// Metadata names the account and nothing else. A price not in this table grants
// nothing: the event is acknowledged and logged, never applied. That covers a
// payment link or a dashboard-made subscription for something the app does not
// sell, on the same Stripe account.

export type PriceKind = 'subscription' | 'pass'

export interface PriceEntry {
  kind: PriceKind
  productKey: string
}

export type PriceCatalogue = Readonly<Record<string, PriceEntry>>

/**
 * The `NUXT_PUBLIC_STRIPE_PRICE_*` ids. layers/billing/app/utils/plans.ts renders
 * the monthly plan and the pass; yearly is for an app whose owner has made an
 * exception to "monthly only", and the template shows no card for it.
 *
 * An app that sells the same product at a second price (a lower one for a
 * further household, say) declares its own key in `runtimeConfig.public`, named
 * after the plan with a suffix: `stripePriceMonthlyFurther`, which Nuxt fills
 * from the env var of the same name in NUXT_PUBLIC_ form. Every such key is in
 * the catalogue, and `priceForPlan(config, 'monthly', 'further')` picks it.
 */
export interface PriceConfig {
  stripePriceMonthly?: string
  stripePriceYearly?: string
  stripePricePass?: string
}

export type PlanId = 'monthly' | 'yearly' | 'pass'

const PLAN_KEY: Record<PlanId, string> = {
  monthly: 'stripePriceMonthly',
  yearly: 'stripePriceYearly',
  pass: 'stripePricePass',
}
// `stripePriceMonthly`, or that plus a suffix that starts a new word:
// `stripePriceMonthlyFurther` is a monthly price, `stripePriceMonthlyish` is not.
const PRICE_KEY = /^stripePrice(Monthly|Yearly|Pass)(?:[A-Z0-9][A-Za-z0-9]*)?$/
const KIND: Record<string, PriceKind> = {
  Monthly: 'subscription',
  Yearly: 'subscription',
  Pass: 'pass',
}

/**
 * Monthly and yearly are subscriptions, the pass is a one-time charge; that
 * split mirrors `recurring` on the plans in layers/billing/app/utils/plans.ts. Every price
 * unlocks the one `productKey`: a second price for the same product is a
 * suffixed key (see PriceConfig); a fork selling a second product adds a
 * config key and a row here, not a branch on metadata.
 */
export function priceCatalogue(config: PriceConfig, productKey = 'default'): PriceCatalogue {
  const catalogue: Record<string, PriceEntry> = {}
  for (const [key, id] of Object.entries(config)) {
    const plan = PRICE_KEY.exec(key)?.[1]
    if (plan && typeof id === 'string' && id) catalogue[id] = { kind: KIND[plan]!, productKey }
  }
  return catalogue
}

/**
 * The price a plan sells, or null when it is not configured. `variant` names a
 * suffixed key: `priceForPlan(config, 'yearly', 'further')` reads
 * `stripePriceYearlyFurther`, and never falls back to the plain price.
 */
export function priceForPlan(
  config: PriceConfig,
  plan: PlanId,
  variant = '',
): { priceId: string; kind: PriceKind } | null {
  const key = PLAN_KEY[plan] + variant.charAt(0).toUpperCase() + variant.slice(1)
  if (!PRICE_KEY.test(key)) return null
  const priceId = (config as Record<string, unknown>)[key]
  if (typeof priceId !== 'string' || !priceId) return null
  return { priceId, kind: plan === 'pass' ? 'pass' : 'subscription' }
}

/** One priced item of a purchase: the price id and the product it belongs to. */
export interface BillingItemLike {
  price?: { id: string; product_id?: string | null } | null
}

export type PriceResolution =
  | { ok: true; entry: PriceEntry }
  | { ok: false; reason: 'no_items' | 'unknown_price' | 'wrong_kind'; priceIds: string[] }

/**
 * The single entry a purchase resolves to.
 *
 * Every item must be a configured price of the expected kind for the same
 * product. One stranger in the basket rejects the whole event rather than
 * granting on the items we do recognise.
 */
export function resolvePrice(
  items: BillingItemLike[] | null | undefined,
  expected: PriceKind,
  catalogue: PriceCatalogue,
): PriceResolution {
  const priceIds = (items ?? [])
    .map((item) => item.price?.id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0)
  if (priceIds.length === 0) return { ok: false, reason: 'no_items', priceIds }

  const entries: PriceEntry[] = []
  for (const id of priceIds) {
    const entry = catalogue[id]
    if (!entry) return { ok: false, reason: 'unknown_price', priceIds }
    entries.push(entry)
  }
  const first = entries[0]!
  const consistent = entries.every(
    (entry) => entry.kind === expected && entry.productKey === first.productKey,
  )
  if (!consistent) return { ok: false, reason: 'wrong_kind', priceIds }
  return { ok: true, entry: first }
}

/**
 * True when every item is a price on a product other than `productId`.
 *
 * One Stripe account sells several apps, and an endpoint receives every event
 * on the account, so a sibling app's purchase reaches this webhook too. It
 * still grants nothing (resolvePrice has already said no); this only decides it
 * is not worth an alert. Unset `productId`, or any item without a product,
 * keeps the alert.
 */
export function isForeignProduct(
  items: BillingItemLike[] | null | undefined,
  productId: string | undefined,
): boolean {
  if (!productId || !items?.length) return false
  return items.every((item) => {
    const owner = item.price?.product_id
    return typeof owner === 'string' && owner.length > 0 && owner !== productId
  })
}

/** The `runtimeConfig.billing` keys that choose how Checkout sells. */
export interface CheckoutConfig {
  managedPayments?: boolean
  automaticTax?: boolean
  shippingCountries?: string
}

/**
 * How this app's Checkout sells, as createCheckoutSession takes it. Only an
 * explicit `false` leaves Managed Payments, so a config without the key keeps
 * selling as before. `shippingCountries` is a comma-separated list of ISO
 * codes ("US" or "US,CA"), because an env var cannot hold an array.
 */
export function checkoutOptionsFromConfig(config: CheckoutConfig): {
  managed: boolean
  automaticTax: boolean
  shippingCountries: string[]
} {
  return {
    managed: config.managedPayments !== false,
    automaticTax: config.automaticTax !== false,
    shippingCountries: (config.shippingCountries ?? '')
      .split(',')
      .map((code) => code.trim().toUpperCase())
      .filter((code) => /^[A-Z]{2}$/.test(code)),
  }
}
