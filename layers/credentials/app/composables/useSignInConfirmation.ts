// "Confirm it's you" on the security page: which proof this account can give for
// adding a passkey or a first password, and the confirmation it buys.
//
// Two WebAuthn prompts can sit behind one click (an old passkey, then the new
// one), and a browser may refuse the second. So the confirmation is held until
// it is spent: dismissing a prompt and clicking again picks up where it stopped.

import type { CredentialsConfirmMethod } from '../../shared/utils/credentials-schemas'

interface HeldCredentials {
  hasPassword: boolean
  hasPasskey: boolean
}

export function useSignInConfirmation(
  method: CredentialsConfirmMethod,
  held: () => HeldCredentials,
) {
  const { confirmWithPassword, confirmWithLink, mailConfirmLink } = useCredentials()
  const passkeys = usePasskeys()

  // The mailed link, for this method: /settings/security#token=…&for=passkey
  const { params } = useFragmentParams()
  const linkSpent = ref(false)
  const linkToken = computed(() =>
    params.value?.get('for') === method ? params.value.get('token') : null,
  )
  watch(linkToken, () => {
    linkSpent.value = false
  })

  const password = ref('')
  const preferPasskey = ref(false)
  const way = computed<'password' | 'passkey' | 'link' | 'mail'>(() => {
    const { hasPassword, hasPasskey } = held()
    if (hasPassword && !(hasPasskey && preferPasskey.value)) return 'password'
    if (hasPasskey) return 'passkey'
    return linkToken.value && !linkSpent.value ? 'link' : 'mail'
  })

  let confirmation: string | null = null

  function prove(): Promise<string> {
    if (way.value === 'password') return confirmWithPassword(method, password.value)
    if (way.value === 'link') return confirmWithLink(method, linkToken.value ?? '')
    return passkeys.confirm(method)
  }

  /** Confirm if this has not been done yet, then add the method with it. */
  async function run(add: (confirmation: string) => Promise<unknown>): Promise<void> {
    try {
      confirmation ??= await prove()
      await add(confirmation)
      confirmation = null
      password.value = ''
      linkSpent.value = true
    } catch (error) {
      const code = credentialsErrorCode(error)
      if (code !== 'passkey_cancelled') {
        // Traded or refused: either way the link has nothing left to give.
        if (confirmation || code.startsWith('link_')) linkSpent.value = true
        confirmation = null
      }
      throw error
    }
  }

  const mailed = ref(false)
  const devLink = ref<string | null>(null)
  async function mail(): Promise<void> {
    const answer = await mailConfirmLink(method)
    devLink.value = answer.devLink ?? null
    mailed.value = true
  }

  return reactive({
    method,
    way,
    password,
    preferPasskey,
    canSwitch: computed(() => held().hasPassword && held().hasPasskey),
    device: passkeys.device,
    mailed,
    devLink,
    mail,
    run,
  })
}

export type SignInConfirmation = ReturnType<typeof useSignInConfirmation>
