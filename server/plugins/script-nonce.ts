// Every rendered page gets its own script nonce and a policy naming it, in place of
// 'unsafe-inline' (shared/script-nonce.ts says why).
//
// The header is set on the finished Response, not from `render:html`: Nitro 3 applies
// the `/**` route-rule headers after the page renders, so a header set during render
// is overwritten by the un-nonced policy and the page falls back to 'unsafe-inline'.

import { newNonce, nonceFrameworkScripts, noncedPolicy } from '~~/shared/script-nonce'
import { contentSecurityPolicy } from '~~/shared/security-headers'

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
    const nonce = nonces.get(event.req)
    if (nonce) res.headers.set('Content-Security-Policy', noncedPolicy(policy, nonce))
  })
})
