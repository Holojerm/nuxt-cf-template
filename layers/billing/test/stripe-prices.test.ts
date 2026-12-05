// The yearly price and the config that chooses how Checkout sells. The rest of
// the catalogue is pinned through the events that read it
// (stripe-events.test.ts, entitlements.test.ts).

import { describe, expect, it } from 'vitest'

import {
  checkoutOptionsFromConfig,
  priceCatalogue,
  priceForPlan,
} from '../server/utils/stripe-prices'

const config = {
  stripePriceMonthly: 'price_m',
  stripePriceYearly: 'price_y',
  stripePricePass: 'price_p',
}

describe('the yearly price', () => {
  it('is a subscription in the catalogue, so its events are granted', () => {
    expect(priceCatalogue(config)).toEqual({
      price_m: { kind: 'subscription', productKey: 'default' },
      price_y: { kind: 'subscription', productKey: 'default' },
      price_p: { kind: 'pass', productKey: 'default' },
    })
  })

  it('is what the yearly plan sells, and nothing when it is not configured', () => {
    expect(priceForPlan(config, 'yearly')).toEqual({ priceId: 'price_y', kind: 'subscription' })
    expect(priceForPlan({ stripePriceMonthly: 'price_m' }, 'yearly')).toBeNull()
    expect(priceForPlan(config, 'monthly')).toEqual({ priceId: 'price_m', kind: 'subscription' })
    expect(priceForPlan(config, 'pass')).toEqual({ priceId: 'price_p', kind: 'pass' })
  })
})

describe('a second price for the same plan', () => {
  // The shape of an app's `runtimeConfig.public`: its own suffixed keys beside
  // the layer's, and other public config the catalogue must not read.
  const app = {
    ...config,
    stripePriceMonthlyFurther: 'price_m2',
    stripePriceYearlyFurther: 'price_y2',
    stripePricePassGift: 'price_p2',
    stripePriceYearlyUnset: '',
    stripePriceMonthlyish: 'price_not_a_plan',
    stripePriceWeekly: 'price_no_such_plan',
    appUrl: 'https://example.test',
    turnstile: { siteKey: 'price_nested' },
  }

  it('is in the catalogue, so its events are granted', () => {
    expect(priceCatalogue(app)).toEqual({
      price_m: { kind: 'subscription', productKey: 'default' },
      price_y: { kind: 'subscription', productKey: 'default' },
      price_p: { kind: 'pass', productKey: 'default' },
      price_m2: { kind: 'subscription', productKey: 'default' },
      price_y2: { kind: 'subscription', productKey: 'default' },
      price_p2: { kind: 'pass', productKey: 'default' },
    })
  })

  it('is sold by naming the variant, and the plain plan still sells the plain price', () => {
    expect(priceForPlan(app, 'monthly', 'further')).toEqual({
      priceId: 'price_m2',
      kind: 'subscription',
    })
    expect(priceForPlan(app, 'yearly', 'Further')).toEqual({
      priceId: 'price_y2',
      kind: 'subscription',
    })
    expect(priceForPlan(app, 'pass', 'gift')).toEqual({ priceId: 'price_p2', kind: 'pass' })
    expect(priceForPlan(app, 'monthly')).toEqual({ priceId: 'price_m', kind: 'subscription' })
  })

  it('is nothing when the variant is not configured: no fall back to the plain price', () => {
    expect(priceForPlan(app, 'yearly', 'unset')).toBeNull()
    expect(priceForPlan(app, 'monthly', 'gift')).toBeNull()
    expect(priceForPlan(config, 'monthly', 'further')).toBeNull()
    expect(priceForPlan(app, 'monthly', 'ish')).toBeNull()
    expect(priceForPlan(app, 'monthly', '-further')).toBeNull()
  })
})

describe('checkoutOptionsFromConfig', () => {
  it('keeps Managed Payments, with no shipping address, for a config that says nothing', () => {
    expect(checkoutOptionsFromConfig({})).toEqual({
      managed: true,
      automaticTax: true,
      shippingCountries: [],
    })
  })

  it('reads ordinary Checkout and the countries from their env-shaped values', () => {
    expect(
      checkoutOptionsFromConfig({
        managedPayments: false,
        automaticTax: false,
        shippingCountries: ' us, CA ,,usa,',
      }),
    ).toEqual({ managed: false, automaticTax: false, shippingCountries: ['US', 'CA'] })
  })
})
