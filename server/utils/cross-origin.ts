// Did another origin's page send this write?
//
// A signed-in write belongs to the app's own pages. SameSite=Lax holds that line between
// sites, and this holds it between origins, sibling subdomains included. The middleware
// (server/middleware/auth.ts) asks only about a request that carries a session: the
// callers that do come from elsewhere never do (webhooks, Apple's form_post callback,
// one-click unsubscribe, bearer tokens).
//
// `Sec-Fetch-Site` decides when it is there. The browser sets it, a page cannot, and it
// holds behind a proxy that rewrites the host or the scheme. Browsers without it still
// send `Origin` on a cross-origin write, compared by host alone for the same reason. A
// client that sends neither is not a browser, so no page is driving it.

const READS = new Set(['GET', 'HEAD', 'OPTIONS'])

export function isCrossOriginWrite(request: Request): boolean {
  if (READS.has(request.method.toUpperCase())) return false

  const site = request.headers.get('sec-fetch-site')
  // `none` is the person's own doing: a typed address, a bookmark, a reload.
  if (site) return site !== 'same-origin' && site !== 'none'

  const origin = request.headers.get('origin')
  if (!origin) return false
  const host = request.headers.get('host') ?? new URL(request.url).host
  // `Origin: null` (a sandboxed frame, a no-referrer form) parses to no host: refused.
  return !URL.canParse(origin) || new URL(origin).host !== host.toLowerCase()
}
