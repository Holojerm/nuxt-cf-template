// Credentials must never reach the analytics warehouse.
//
// This is the last of four layers (see app/utils/analytics-privacy.ts), and the
// only one that can catch what autocapture reads straight out of
// `window.location.href`. The inputs below are the real property shapes
// posthog-js emits — `$current_url`, `$referrer`, and the `$set_once` bag that
// pins `$initial_current_url` to a person profile permanently rather than to
// one event.

import { describe, expect, it } from 'vitest'

import {
  ANALYTICS_PRIVACY_OPTIONS,
  REDACTED,
  sanitizeAnalyticsProperties,
  scrubAnalyticsEvent,
  scrubUrl,
} from '../app/utils/analytics-privacy'

// The plugin's own text. Vite resolves `?raw` at transform time, which is what
// makes this readable from inside workerd, where there is no filesystem — the
// same trick test/turnstile.test.ts uses for the mint route's call ordering.
import PLUGIN_SOURCE from '../app/plugins/posthog.client.ts?raw'

/** 43 base64url characters — the real shape of a magic-link token. */
const TOKEN = 'RVZuBk3ZbgpqJcT-nBcmLfU0TnUUxBCGblIsSLBPxB8'

describe('scrubUrl', () => {
  it('redacts a sign-in token in the query string', () => {
    const scrubbed = scrubUrl(`https://app.example.com/auth/verify?token=${TOKEN}`)
    expect(scrubbed).not.toContain(TOKEN)
    expect(scrubbed).toBe(`https://app.example.com/auth/verify?token=${REDACTED}`)
  })

  it('redacts a sign-in token in the fragment, which is where real links put it', () => {
    // `location.href` includes the fragment, and autocapture sends exactly that.
    const scrubbed = scrubUrl(`https://app.example.com/auth/verify#token=${TOKEN}`)
    expect(scrubbed).not.toContain(TOKEN)
    expect(scrubbed).toBe(`https://app.example.com/auth/verify#token=${REDACTED}`)
  })

  it('redacts every unsubscribe parameter', () => {
    const scrubbed = scrubUrl('/unsubscribe#u=user-1&e=welcome&t=signed-token-value')
    expect(scrubbed).not.toContain('signed-token-value')
    expect(scrubbed).not.toContain('user-1')
    expect(scrubbed).toBe(`/unsubscribe#u=${REDACTED}&e=${REDACTED}&t=${REDACTED}`)
  })

  it('works on a bare path, not just an absolute URL', () => {
    // `$pathname` and hand-built properties arrive relative; a scrubber built on
    // `new URL()` would throw on these and pass them through untouched.
    expect(scrubUrl(`/auth/verify?token=${TOKEN}`)).toBe(`/auth/verify?token=${REDACTED}`)
  })

  it('leaves innocent URLs exactly as they were', () => {
    // Over-redaction costs analytics for nothing, so the sanitizer has to be
    // boring on the 99% of URLs that carry no credential.
    expect(scrubUrl('https://app.example.com/pricing')).toBe('https://app.example.com/pricing')
    expect(scrubUrl('https://app.example.com/pricing?plan=yearly&ref=blog')).toBe(
      'https://app.example.com/pricing?plan=yearly&ref=blog',
    )
  })

  it('leaves a plain anchor alone rather than mangling it into a parameter', () => {
    expect(scrubUrl('https://app.example.com/pricing#faq')).toBe(
      'https://app.example.com/pricing#faq',
    )
  })

  it('redacts only the sensitive parameter, keeping the rest readable', () => {
    const scrubbed = scrubUrl(`/auth/verify?utm_source=email&token=${TOKEN}`)
    expect(scrubbed).toContain('utm_source=email')
    expect(scrubbed).not.toContain(TOKEN)
  })

  it('never throws on input that is not a URL at all', () => {
    expect(scrubUrl('')).toBe('')
    expect(scrubUrl('not a url')).toBe('not a url')
    expect(scrubUrl('#')).toBe('#')
    expect(scrubUrl('?')).toBe('?')
  })
})

describe('sanitizeAnalyticsProperties', () => {
  it('scrubs the properties autocapture attaches to every single event', () => {
    // This is the actual leak: not $pageview (which we already capture as a bare
    // path) but every click, change, and dead-click autocapture records, each
    // carrying window.location.href.
    const sanitized = sanitizeAnalyticsProperties({
      $current_url: `https://app.example.com/auth/verify#token=${TOKEN}`,
      $pathname: '/auth/verify',
      $referrer: `https://app.example.com/auth/verify?token=${TOKEN}`,
      $event_type: 'click',
    })

    expect(JSON.stringify(sanitized)).not.toContain(TOKEN)
    expect(sanitized.$pathname).toBe('/auth/verify')
    // Non-URL properties are the whole point of the event and must survive.
    expect(sanitized.$event_type).toBe('click')
  })

  it('reaches into $set_once, where a token would stick to a person forever', () => {
    // An event property is one row. `$initial_current_url` is written onto the
    // person profile and stays there.
    const sanitized = sanitizeAnalyticsProperties({
      $set_once: { $initial_current_url: `https://app.example.com/auth/verify#token=${TOKEN}` },
      $set: { $current_url: `/unsubscribe#t=${TOKEN}` },
    })

    expect(JSON.stringify(sanitized)).not.toContain(TOKEN)
  })

  it('does not mutate the object posthog-js handed over', () => {
    const original = { $current_url: `/auth/verify#token=${TOKEN}` }
    sanitizeAnalyticsProperties(original)
    expect(original.$current_url).toContain(TOKEN)
  })

  it('leaves a properties bag with no URLs in it untouched', () => {
    const properties = { plan: 'yearly', amount: 120, $event_type: 'submit' }
    expect(sanitizeAnalyticsProperties(properties)).toEqual(properties)
  })
})

describe('scrubAnalyticsEvent', () => {
  it('scrubs properties and the top-level person bags before_send receives', () => {
    // posthog-js puts `$set` / `$set_once` beside `properties` on the event,
    // not inside it, by the time before_send runs.
    const scrubbed = scrubAnalyticsEvent({
      uuid: 'u1',
      event: '$autocapture',
      properties: { $current_url: `/auth/verify#token=${TOKEN}`, $event_type: 'click' },
      $set: { $current_url: `/unsubscribe#t=${TOKEN}` },
      $set_once: { $initial_current_url: `/auth/verify?token=${TOKEN}` },
    })

    expect(JSON.stringify(scrubbed)).not.toContain(TOKEN)
    expect(scrubbed?.uuid).toBe('u1')
    expect(scrubbed?.properties.$event_type).toBe('click')
  })

  it('adds no person bags the event did not carry', () => {
    const scrubbed = scrubAnalyticsEvent({ uuid: 'u1', event: 'x', properties: {} })
    expect(scrubbed).not.toHaveProperty('$set')
    expect(scrubbed).not.toHaveProperty('$set_once')
  })
})

// ── The init options, because a missing flag is silent ──────────────────────
// A cookie that sneaks back in, or a replay that starts recording, looks fine
// from inside the app. So the options are a value that can be asserted rather
// than a literal buried in a plugin.

/** Options that would store something in the browser or record the screen. */
const STORAGE_OR_REPLAY =
  /^\s*(persistence|cookieless_mode|session_recording|disable_session_recording|enable_recording_console_log|disable_persistence)\s*:/m

describe('ANALYTICS_PRIVACY_OPTIONS', () => {
  it('stores nothing in the browser, so no app needs a consent banner', () => {
    expect(ANALYTICS_PRIVACY_OPTIONS.cookieless_mode).toBe('always')
  })

  it('never records a session replay', () => {
    expect(ANALYTICS_PRIVACY_OPTIONS.disable_session_recording).toBe(true)
  })

  it('keeps credentials out of captured URLs', () => {
    // The fragment is where the magic-link token lives.
    expect(ANALYTICS_PRIVACY_OPTIONS.disable_capture_url_hashes).toBe(true)
    expect(ANALYTICS_PRIVACY_OPTIONS.before_send).toBe(scrubAnalyticsEvent)
    // Deprecated in posthog-js, which logs an error on every event while set.
    expect(ANALYTICS_PRIVACY_OPTIONS).not.toHaveProperty('sanitize_properties')
  })

  it('is spread into posthog.init, and nothing in the plugin overrides it', () => {
    // The plugin cannot be imported here (it calls Nuxt composables at module
    // scope), so its source is the witness. A storage or replay key written
    // into the plugin itself would override the spread.
    expect(PLUGIN_SOURCE).toContain('...ANALYTICS_PRIVACY_OPTIONS')
    expect(PLUGIN_SOURCE).not.toMatch(STORAGE_OR_REPLAY)
  })
})

describe('the PostHog plugin', () => {
  it('drops dev traffic in before_send, since cookieless mode ignores opt-out', () => {
    expect(PLUGIN_SOURCE).toContain('before_send: () => null')
    expect(PLUGIN_SOURCE).not.toMatch(/\.opt_out_capturing\(/)
  })
})
