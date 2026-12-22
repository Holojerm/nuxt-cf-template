// Runs inside the MCP worker, ahead of the app's own code, in an eval run only.
// scripts/lib/worker.ts writes an entry file that imports this first. Two jobs:
//
//   1. No request leaves the machine. `fetch` to anything but loopback throws, so
//      analytics, email or a third-party API stay untouched even where the key
//      or URL is hardcoded rather than read from a var.
//   2. The worker refuses to start with a var the runner did not set. The
//      generated config already blanks them (scripts/lib/worker-config.ts); this
//      checks what the running worker was really given.

import { isLoopback } from '../scripts/lib/local-url'

/** The line scripts/lib/worker.ts looks for in the worker's log. */
export const BLOCKED = '[evals] blocked a request to '

export function guardFetch(realFetch: typeof fetch): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (isLoopback(url)) return realFetch(input, init)
    console.warn(`${BLOCKED}${url.host}`)
    return Promise.reject(new TypeError(`Blocked by the eval runner: ${url.host}`))
  }) as typeof fetch
}

/** Names of the string vars that hold something other than what the runner set. */
export function leakedVars(env: Record<string, unknown>, set: Record<string, string>): string[] {
  return Object.entries(env)
    .filter(([name, value]) => typeof value === 'string' && value !== (set[name] ?? ''))
    .map(([name]) => name)
}

export function install(env: Record<string, unknown>, set: Record<string, string>): void {
  const leaked = leakedVars(env, set)
  // Names only: the value may be a production key.
  if (leaked.length) throw new Error(`[evals] refusing to start: ${leaked.join(', ')} not blank`)
  globalThis.fetch = guardFetch(globalThis.fetch)
}
