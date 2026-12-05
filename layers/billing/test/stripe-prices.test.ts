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
