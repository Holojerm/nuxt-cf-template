// Every rendered page gets its own script nonce and a policy naming it, in place of
// 'unsafe-inline' (shared/script-nonce.ts says why).
//
// The header is set on the finished Response, not from `render:html`: Nitro 3 applies
// the `/**` route-rule headers after the page renders, so a header set during render
// is overwritten by the un-nonced policy and the page falls back to 'unsafe-inline'.
//
// An error page is rendered by a second, internal request for ERROR_PAGE. Nuxt copies that
// response's headers onto the real one, except where the route rules set the same name, so
// the nonce travels in a header of its own and is taken off before the response leaves.

import { newNonce, nonceFrameworkScripts, noncedPolicy } from '~~/shared/script-nonce'
import { contentSecurityPolicy } from '~~/shared/security-headers'

const ERROR_PAGE = '/__nuxt_error'
const NONCE_HEADER = 'x-script-nonce'

// Keyed by the Request, which both hooks' events carry.
const nonces = new WeakMap<Request, string>()

export default defineNitroPlugin((nitroApp) => {
  const policy = contentSecurityPolicy(import.meta.dev)
  nitroApp.hooks.hook('render:html', (html, { event }) => {
    const nonce = newNonce()
    nonceFrameworkScripts(html, nonce)
    nonces.set(event.req, nonce)
  })
  nitroApp.hooks.hook('response', (res, event) => {
    const nonce = nonces.get(event.req) ?? res.headers.get(NONCE_HEADER)
    if (!nonce) return
    res.headers.set('Content-Security-Policy', noncedPolicy(policy, nonce))
    if (new URL(event.req.url).pathname.endsWith(ERROR_PAGE)) res.headers.set(NONCE_HEADER, nonce)
    else res.headers.delete(NONCE_HEADER)
  })
})
