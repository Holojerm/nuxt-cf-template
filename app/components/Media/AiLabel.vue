<script setup lang="ts">
// The visible caption under generated b-roll. <MediaImage> and <MediaVideo> pass `shown` from
// media.json, so a page can neither forget it nor turn it off.
const { shown = false } = defineProps<{ shown?: boolean }>()
</script>

<template>
  <figure v-if="shown">
    <slot />
    <figcaption class="mt-1 text-xs text-muted">AI-generated</figcaption>
  </figure>
  <slot v-else />
</template>
