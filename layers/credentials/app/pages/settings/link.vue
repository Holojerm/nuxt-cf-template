<script setup lang="ts">
// Confirm it's you, then link an OAuth provider: where core's "Sign-in methods"
// sends an account that has a password or passkey (server/utils/link-proof.ts).
// An account with neither, or a provider it cannot link, belongs on /account.

import type { PasskeyRow } from '../../composables/usePasskeys'

interface Linkable {
  identities: { provider: string }[]
  providers: { id: string; label: string; icon: string; confirmPage: string | null }[]
}

definePageMeta({ layout: 'default', middleware: ['credentials', 'auth'] })

const wanted = String(useRoute().query.provider ?? '')
// Untyped URLs: a fork that signs in with this layer alone has no such route.
const [{ data: methods }, { data: me }, { data: listed }] = await Promise.all([
  useFetch<Linkable>('/api/account/identities' as string),
  useFetch('/api/credentials/me'),
  useFetch<{ passkeys: PasskeyRow[] }>('/api/credentials/passkeys'),
])
const provider = methods.value?.providers.find(({ id }) => id === wanted)
if (
  !provider?.confirmPage ||
  methods.value?.identities.some((identity) => identity.provider === wanted)
) {
  await navigateTo('/account', { replace: true })
}

const confirm = useSignInConfirmation(credentialsLinkMethod(wanted), () => ({
  hasPassword: Boolean(me.value?.hasPassword),
  hasPasskey: Boolean(listed.value?.passkeys.length),
}))

const pending = ref(false)
const failure = ref<string | null>(null)

async function link() {
  pending.value = true
  failure.value = null
  try {
    await confirm.run(async (proof) => {
      const { url } = await ($fetch as (url: string, opts: object) => Promise<{ url: string }>)(
        '/api/account/identities/link',
        { method: 'POST', body: { provider: wanted, proof } },
      )
      await navigateTo(url, { external: true })
    })
  } catch (error) {
    failure.value = credentialsErrorMessage(error)
    pending.value = false
  }
}

const label = provider?.label ?? 'account'
useSeo({
  title: `Link ${label}`,
  description: 'Confirm it’s you, then add another way to sign in.',
  noindex: true,
})
</script>

<template>
  <div class="mx-auto flex max-w-3xl flex-col gap-8 py-12">
    <h1 class="text-3xl text-highlighted">Link {{ label }}</h1>

    <UCard v-if="provider">
      <form class="flex max-w-md flex-col gap-4" @submit.prevent="link">
        <p class="text-sm text-muted">
          Once it's linked, you can sign in to this account with {{ label }} too.
        </p>
        <CredentialsConfirmFields :confirm="confirm" />
        <UAlert
          v-if="failure"
          color="error"
          variant="subtle"
          icon="i-lucide-circle-alert"
          :description="failure"
        />
        <div class="flex flex-wrap gap-2">
          <UButton
            type="submit"
            :icon="provider.icon"
            :loading="pending"
            :disabled="confirm.way === 'password' && !confirm.password"
          >
            Link {{ label }}
          </UButton>
          <UButton to="/account" color="neutral" variant="ghost">Cancel</UButton>
        </div>
      </form>
    </UCard>
  </div>
</template>
