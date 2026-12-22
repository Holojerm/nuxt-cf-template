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
  <MediaAiLabel :shown="asset.aiLabel">
    <!-- Not NuxtImg: the files are already small WebPs, and its resizer 404s on any zone
         without Image Transformations. -->
    <img
      v-for="variant in variants"
      :key="variant.src"
      v-bind="$attrs"
      :alt="asset.alt"
      :width="asset.width"
      :height="asset.height"
      :loading="eager ? 'eager' : 'lazy'"
      :src="variant.src"
      class="h-auto max-w-full"
      :class="variant.class"
    />
  </MediaAiLabel>
</template>
