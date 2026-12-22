<script setup lang="ts">
// A still from media.json, by name. Size and alt come from the manifest, so the page reserves
// the space before the file arrives and no caller can forget the description.
//
// With a dark variant both files are in the markup and CSS shows one, which follows the
// reader's colour mode with no script and no shift. A lazy image that is not displayed is not
// fetched, so `eager` costs a second download when there is a dark variant.
import { mediaImages, type MediaImageAsset, type MediaImageName } from '#build/media'

defineOptions({ inheritAttrs: false })

const { name, eager = false } = defineProps<{
  name: MediaImageName
  /** How wide it renders, e.g. `sm:100vw lg:512px` (breakpoints: nuxt.config.ts › image.screens). */
  sizes?: string
  /** For an image visible without scrolling. */
  eager?: boolean
}>()

const asset = computed(() => {
  // Widened: with no images listed the name is `never`, and so would everything below be.
  const found = (mediaImages as Partial<Record<string, MediaImageAsset>>)[name]
  if (!found) throw new Error(`<MediaImage>: no image named "${String(name)}" in media.json`)
  return found
})

const variants = computed(() => {
  const { src, dark } = asset.value
  return dark
    ? [
        { src, class: 'dark:hidden' },
        { src: dark, class: 'not-dark:hidden' },
      ]
    : [{ src, class: undefined }]
})
</script>

<template>
  <!-- Without `sizes` the file is already at its display size: a 2x candidate would only upscale it. -->
  <NuxtImg
    v-for="variant in variants"
    :key="variant.src"
    v-slot="{ src, imgAttrs }"
    custom
    v-bind="$attrs"
    :src="variant.src"
    :alt="asset.alt"
    :width="asset.width"
    :height="asset.height"
    :sizes="sizes"
    format="auto"
    :densities="sizes ? undefined : '1x'"
    :loading="eager ? 'eager' : 'lazy'"
    :class="variant.class"
  >
    <!-- `custom` only to drop the inline onerror NuxtImg renders on the server, which the CSP
         blocks and reports on every page load. -->
    <img v-bind="{ ...imgAttrs, onerror: undefined }" :src="src" :alt="asset.alt" />
  </NuxtImg>
</template>
