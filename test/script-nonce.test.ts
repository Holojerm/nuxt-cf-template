// A rendered page's policy and scripts: a nonce in place of 'unsafe-inline', on the
// framework's scripts only. The browser half is in test/csp/csp.spec.ts.

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { newNonce, nonceFrameworkScripts, noncedPolicy } from '../shared/script-nonce'
import { contentSecurityPolicy } from '../shared/security-headers'

const directive = (policy: string, name: string) =>
  new RegExp(`(?:^|; )${name} ([^;]+)`).exec(policy)?.[1] ?? ''

describe("a page's policy", () => {
  const nonce = newNonce()
  const base = contentSecurityPolicy(false)
  const policy = noncedPolicy(base, nonce)

  it("allows inline script by nonce only, never by 'unsafe-inline'", () => {
    const sources = directive(policy, 'script-src').split(' ')
    expect(sources).not.toContain("'unsafe-inline'")
    expect(sources).toEqual([
      ...directive(base, 'script-src')
        .split(' ')
        .filter((source) => source !== "'unsafe-inline'"),
      `'nonce-${nonce}'`,
    ])
  })

  it('changes nothing else in the policy', () => {
    const others = (text: string) => text.split('; ').filter((d) => !d.startsWith('script-src '))
    expect(others(policy)).toEqual(others(base))
    expect(directive(policy, 'style-src')).toBe("'self' 'unsafe-inline'")
  })

  it('is new for every page', () => {
    expect(newNonce()).not.toBe(newNonce())
    expect(newNonce()).toMatch(/^[\w-]{22}$/)
  })
})

describe("a page's scripts", () => {
  it("stamps the framework's scripts and leaves the page's own markup alone", () => {
    const chunks = {
      head: [
        '<script type="importmap">{}</script><script type="module" src="/_nuxt/a.js"></script>',
        '<script>"use strict";(()=>{})()</script><scripted-thing></scripted-thing>',
      ],
      body: ['<div><script>window.injected=1</script></div>'],
      bodyAppend: ['<script>window.__NUXT__={}</script><script nonce="kept">1</script>'],
    }
    nonceFrameworkScripts(chunks, 'n0nce')
    expect(chunks.head.join('')).toBe(
      '<script nonce="n0nce" type="importmap">{}</script>' +
        '<script nonce="n0nce" type="module" src="/_nuxt/a.js"></script>' +
        '<script nonce="n0nce">"use strict";(()=>{})()</script><scripted-thing></scripted-thing>',
    )
    expect(chunks.bodyAppend.join('')).toBe(
      '<script nonce="n0nce">window.__NUXT__={}</script><script nonce="kept">1</script>',
    )
    expect(chunks.body).toEqual(['<div><script>window.injected=1</script></div>'])
  })
})

describe('the policy a response leaves with', () => {
  type Hooks = Record<string, (first: unknown, second: unknown) => void>
  const hooks: Hooks = {}
  const fallback = contentSecurityPolicy(false)
  const policyOf = (res: Response) => res.headers.get('content-security-policy') ?? ''

  beforeAll(async () => {
    vi.stubGlobal('defineNitroPlugin', (fn: unknown) => fn)
    const plugin = (await import('../server/plugins/script-nonce')).default as unknown as (app: {
      hooks: { hook: (name: string, fn: Hooks[string]) => void }
    }) => void
    plugin({ hooks: { hook: (name, fn) => (hooks[name] = fn) } })
  })

  afterAll(() => {
    vi.unstubAllGlobals()
  })

  /** Renders a page for `path` and returns its response, as Nitro hands it to the hook. */
  function render(path: string) {
    const event = { req: new Request(`https://app.example${path}`) }
    const html = { head: ['<script>1</script>'], bodyAppend: [] as string[] }
    hooks['render:html']!(html, { event })
    const res = new Response('', { headers: { 'content-security-policy': fallback } })
    hooks.response!(res, event)
    return { res, nonce: /nonce="([^"]+)"/.exec(html.head[0]!)![1]! }
  }

  it("is the page's own, with no trace of how it got there", () => {
    const { res, nonce } = render('/')
    expect(directive(policyOf(res), 'script-src')).toContain(`'nonce-${nonce}'`)
    expect(res.headers.has('x-script-nonce')).toBe(false)
  })

  it('names the nonce of the error page Nuxt rendered in a request of its own', () => {
    const { res: inner, nonce } = render('/__nuxt_error?status=404')
    // Nuxt's error handler: the inner response's headers, then the route rules' over them.
    const outer = new Response('', { headers: inner.headers })
    outer.headers.set('content-security-policy', fallback)
    hooks.response!(outer, { req: new Request('https://app.example/missing') })

    const scriptSrc = directive(policyOf(outer), 'script-src')
    expect(scriptSrc).toContain(`'nonce-${nonce}'`)
    expect(scriptSrc).not.toContain("'unsafe-inline'")
    expect(outer.headers.has('x-script-nonce')).toBe(false)
  })

  it('is left as it is on a response that is no page', () => {
    const res = new Response('{}', { headers: { 'content-security-policy': fallback } })
    hooks.response!(res, { req: new Request('https://app.example/api/health') })
    expect(policyOf(res)).toBe(fallback)
  })
})
