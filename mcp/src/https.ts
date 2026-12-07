// The OAuth provider is built per origin (index.ts), and 1.x refuses an
// `http://` resource URI outside loopback by throwing. A custom domain still
// answers plain http, so every scanner hitting it raised a Worker exception
// (a 500 and an error in the logs) before this redirect.

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

/** A redirect to https for a plain-http request off loopback, else null. */
export function httpsRedirect(request: Request): Response | null {
  const url = new URL(request.url)
  if (url.protocol !== 'http:' || LOOPBACK.has(url.hostname)) return null
  url.protocol = 'https:'
  return new Response(null, { status: 308, headers: { Location: url.toString() } })
}
