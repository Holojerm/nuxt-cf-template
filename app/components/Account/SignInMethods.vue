<script setup lang="ts">
// "Sign-in methods" on /account: the email link (always, it is the account's
// address), every linked provider account, and a button for each configured
// provider that could be added. Linking runs through the provider and comes back
// here with `?linked=` or `?link_error=` (server/utils/oauth-callback.ts).
//
// Being signed in is not enough to link (server/utils/link-grant.ts). An account
// with a credential goes to its `confirmPage`; any other is mailed a link that
// opens this page with `#token=…&for=google`, and the button then starts the link.
//
// No unlink: a provider whose address matches the account would be re-linked by
// its next sign-in anyway, and the one case it would mean something (a hidden
// Apple address) is the one where removing it can lock the person out.

const route = useRoute()
const router = useRouter()
const toast = useToast()
const { user } = useUserSession()

const { data } = await useFetch('/api/account/identities')
const pending = ref<string | null>(null)
const failure = ref<string | null>(null)

const LINK_ERRORS: Record<string, string> = {
  taken:
    'That account already signs in to a different account here, so it was not linked. Sign in with it to reach that account.',
  expired: 'Linking took longer than ten minutes, so nothing was linked. Start again from here.',
  provider_error:
    "The provider returned an error, so nothing was linked. That's usually temporary.",
}

const labelFor = (id: string) =>
  data.value?.providers.find((provider) => provider.id === id)?.label ??
  id.charAt(0).toUpperCase() + id.slice(1)

const linkable = computed(() => {
  const linked = new Set(data.value?.identities.map((identity) => identity.provider))
  return data.value?.providers.filter((provider) => !linked.has(provider.id)) ?? []
})

onMounted(() => {
  const { linked, link_error: linkError, ...rest } = route.query
  if (typeof linked === 'string') {
    toast.add({ title: `${labelFor(linked)} is linked`, color: 'success' })
  } else if (typeof linkError === 'string') {
    toast.add({
      title: 'Not linked',
      description: LINK_ERRORS[linkError] ?? LINK_ERRORS.provider_error,
      color: 'error',
    })
  }
  if (linked !== undefined || linkError !== undefined) router.replace({ query: rest })
})

const CONFIRM_ERRORS: Record<string, string> = {
  confirm_required: 'That link has expired or was already used. Ask for a new one.',
  confirm_with_credential:
    'Confirm with your password or passkey instead. Reload this page to see how.',
  no_address: "This account has no email address we can write to, so we can't confirm it's you.",
  mail_limit: 'Too many emails to your address. Wait a few minutes and try again.',
  email_unavailable: "We couldn't send the email just now. Try again in a moment.",
}
const messageFor = (error: unknown) =>
  CONFIRM_ERRORS[authErrorCode(error)] ??
  ((error as { statusCode?: number }).statusCode === 429
    ? 'Too many tries. Wait a few minutes and try again.'
    : 'Something went wrong. Try again.')

// ── The mailed link: #token=…&for=google ─────────────────────────────────────
const { params } = useFragmentParams()
const spentToken = ref<string | null>(null)
const confirmed = computed(() => {
  const token = params.value?.get('token')
  const provider = linkable.value.find(({ id }) => id === params.value?.get('for'))
  return token && token !== spentToken.value && provider ? { token, provider } : null
})
const mailed = ref<{ label: string; devLink?: string } | null>(null)

/** One button each: go and confirm, or ask for the mail. */
async function start(provider: (typeof linkable.value)[number]): Promise<void> {
  if (provider.confirmPage) {
    await navigateTo(provider.confirmPage)
    return
  }
  pending.value = provider.id
  failure.value = null
  try {
    const answer = await $fetch<{ ok: boolean; devLink?: string }>(
      '/api/account/identities/confirm',
      { method: 'POST', body: { provider: provider.id } },
    )
    mailed.value = { label: provider.label, devLink: answer.devLink }
  } catch (error) {
    failure.value = messageFor(error)
  } finally {
    pending.value = null
  }
}

async function link({ token, provider }: NonNullable<typeof confirmed.value>): Promise<void> {
  pending.value = provider.id
  failure.value = null
  try {
    const { url } = await $fetch('/api/account/identities/link', {
      method: 'POST',
      body: { provider: provider.id, proof: token },
    })
    await navigateTo(url, { external: true })
  } catch (error) {
    spentToken.value = token
    pending.value = null
    failure.value = messageFor(error)
  }
}
</script>

<template>
  <UCard>
    <template #header>
      <h2 class="text-xl text-highlighted">Sign-in methods</h2>
    </template>

    <div class="flex flex-col gap-4">
      <ul class="flex flex-col gap-3">
        <li class="flex items-center gap-3">
          <UIcon name="i-lucide-mail" class="size-5 shrink-0 text-muted" />
          <div class="min-w-0">
            <p class="font-medium text-highlighted">Email link</p>
            <p class="truncate text-sm text-muted">{{ user?.email }}</p>
          </div>
        </li>
        <li
          v-for="identity in data?.identities ?? []"
          :key="`${identity.provider}:${identity.linkedAt}`"
          class="flex items-center gap-3"
        >
          <UIcon name="i-lucide-key-round" class="size-5 shrink-0 text-muted" />
          <div class="min-w-0">
            <p class="font-medium text-highlighted">{{ labelFor(identity.provider) }}</p>
            <p v-if="identity.email" class="truncate text-sm text-muted">{{ identity.email }}</p>
          </div>
        </li>
      </ul>

      <UAlert
        v-if="failure"
        color="error"
        variant="subtle"
        icon="i-lucide-circle-alert"
        :description="failure"
      />

      <div v-if="confirmed" class="flex flex-col items-start gap-3">
        <p class="text-sm text-muted">
          Thanks for opening the link. You can link {{ confirmed.provider.label }} now.
        </p>
        <UButton
          :icon="confirmed.provider.icon"
          :loading="pending === confirmed.provider.id"
          @click="link(confirmed)"
        >
          Link {{ confirmed.provider.label }}
        </UButton>
      </div>

      <div v-else-if="linkable.length" class="flex flex-wrap gap-2">
        <UButton
          v-for="provider in linkable"
          :key="provider.id"
          :icon="provider.icon"
          color="neutral"
          variant="outline"
          :loading="pending === provider.id"
          :disabled="pending !== null"
          @click="start(provider)"
        >
          Link {{ provider.label }}
        </UButton>
      </div>

      <p v-if="mailed && !confirmed" class="text-sm text-default" aria-live="polite">
        Check your inbox. Open the link in this browser within 15 minutes to link
        {{ mailed.label }}. It works once.
        <ULink
          v-if="mailed.devLink"
          :to="mailed.devLink"
          external
          class="text-primary underline underline-offset-2"
        >
          Development: open the link
        </ULink>
      </p>

      <p class="text-sm text-muted">
        Linking lets you sign in to this account with that provider too, even when it shares a
        different or hidden email address. We'll ask you to confirm it's you first.
      </p>
    </div>
  </UCard>
</template>
