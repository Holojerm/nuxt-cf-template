// The one rule that keeps an eval off production: every URL the runner connects
// to, or hands to the model, is on this machine.

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

export function isLoopback(url: URL): boolean {
  return (url.protocol === 'http:' || url.protocol === 'https:') && LOOPBACK.has(url.hostname)
}

/** The parsed URL, or a refusal. Call it before the request, not after. */
export function assertLocalUrl(value: string): URL {
  const url = URL.canParse(value) ? new URL(value) : null
  if (!url || !isLoopback(url))
    throw new Error(`Evals only run against a worker on this machine, not ${value}`)
  return url
}
