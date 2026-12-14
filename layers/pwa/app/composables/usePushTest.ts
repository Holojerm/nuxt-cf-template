// "Send me a test notification": the one way to see push arrive on a device
// without waiting for the product to cause one. The outcome is kept as a
// state, not a toast, so it is still on screen when the person comes back from
// the notification.

interface PushTestResult {
  sent: number
  removed: number
  failed: number
}

export type PushTestState =
  | { kind: 'idle' }
  | { kind: 'sending' }
  /** Accepted by the push service for this many browsers. */
  | { kind: 'sent'; count: number }
  /** Nothing stored for this account, or what was stored has expired. */
  | { kind: 'none' }
  | { kind: 'limited'; retryAfterSeconds: number }
  | { kind: 'failed' }

/** Reads `retryAfter` off a 429 from `rateLimit()`, or null for any other error. */
function retryAfter(error: unknown): number | null {
  if (typeof error !== 'object' || error === null) return null
  const { statusCode, data } = error as { statusCode?: number; data?: { data?: unknown } }
  if (statusCode !== 429) return null
  const inner = data?.data
  const seconds =
    typeof inner === 'object' && inner !== null && 'retryAfter' in inner
      ? Number(inner.retryAfter)
      : NaN
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 60 * 60
}

export function usePushTest() {
  const state = ref<PushTestState>({ kind: 'idle' })

  async function send(): Promise<void> {
    state.value = { kind: 'sending' }
    try {
      const result = await $fetch<PushTestResult>('/api/pwa/push/send-test', { method: 'POST' })
      if (result.sent > 0) state.value = { kind: 'sent', count: result.sent }
      else if (result.failed > 0) state.value = { kind: 'failed' }
      else state.value = { kind: 'none' }
    } catch (error) {
      const seconds = retryAfter(error)
      state.value = seconds ? { kind: 'limited', retryAfterSeconds: seconds } : { kind: 'failed' }
    }
  }

  function reset(): void {
    state.value = { kind: 'idle' }
  }

  return { state: readonly(state), send, reset }
}
