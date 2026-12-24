// Log lines must not contain credentials.
//
// Two routes in this app carry one in their query string because the specs they
// implement require it there: RFC 8058's one-click unsubscribe URL, and a
// legacy or hand-assembled /auth/verify link. `event.path` includes the query,
// and the error plugin writes it to Cloudflare Logs and to PostHog's
// `$exception` — at the one moment the token is both logged and unspent.

import { describe, expect, it, vi } from 'vitest'

import { logEvent, pathForLog, withoutParams } from '../server/utils/log'

describe('pathForLog', () => {
  it('drops a signed unsubscribe token', () => {
    expect(pathForLog('/api/email/unsubscribe?u=user-1&e=welcome&t=signed-token')).toBe(
      '/api/email/unsubscribe',
    )
  })

  it('drops a sign-in token', () => {
    expect(pathForLog('/auth/verify?token=RVZuBk3ZbgpqJcT-nBcmLfU0TnUUxBCGblIsSLBPxB8')).toBe(
      '/auth/verify',
    )
  })

  it('drops a fragment too', () => {
    // The fragment is where real sign-in links put the token. A server rarely
    // sees one — but `event.path` is a string from a request line, and a
    // handful of clients do send it.
    expect(pathForLog('/auth/verify#token=abc')).toBe('/auth/verify')
    expect(pathForLog('/auth/verify?a=1#token=abc')).toBe('/auth/verify')
  })

  it('leaves an ordinary path alone, because that is the whole diagnostic value', () => {
    expect(pathForLog('/api/billing/entitlement')).toBe('/api/billing/entitlement')
    expect(pathForLog('/')).toBe('/')
  })

  it('passes undefined straight through for a JSON payload', () => {
    expect(pathForLog(undefined)).toBeUndefined()
    expect(pathForLog('')).toBeUndefined()
  })
})

describe('a failed query in a log line', () => {
  const words = 'Dear Mom,\n   at last,3 Elm St'
  const failed = `Failed query: insert into "notes" ("words") values (?)\nparams: ${words}`

  it('says which query, and none of its values', () => {
    expect(withoutParams(failed)).toBe(
      'Failed query: insert into "notes" ("words") values (?)\nparams: [left out]',
    )
    const stack = `Error: ${failed}\n    at one (a.js:1)\n    at two (b.js:2)`
    expect(withoutParams(stack)).not.toMatch(/Mom|Elm|last/)
    expect(withoutParams(stack)).toContain('\n    at one (a.js:1)\n    at two (b.js:2)')
  })

  it('is cut wherever it is in the line, nested causes included', () => {
    const line = vi.spyOn(console, 'error').mockImplementation(() => {})
    logEvent('error', 'x', {
      error: String(new Error(failed)),
      more: { stack: `Error: ${failed}\n    at one (a.js:1)`, causes: [failed] },
    })
    const written = String(line.mock.calls[0]![0])
    line.mockRestore()
    expect(written).not.toMatch(/Mom|Elm/)
    expect(written.match(/\[left out\]/g)).toHaveLength(3)
  })

  it('leaves every other text alone', () => {
    expect(withoutParams('D1_ERROR: no such table')).toBe('D1_ERROR: no such table')
  })
})
