<script setup lang="ts">
// A clip from media.json, by name.
//
// By default: the poster, and the browser's own player with captions once someone presses play.
// Nothing but the poster downloads before that. `loop` is for a short silent clip that stands in
// for a still: it plays while on screen, always with a pause button (WCAG 2.2.2), and stays on
// its poster for anyone who prefers reduced motion until they press play themselves.
import { mediaVideos, type MediaVideoAsset, type MediaVideoName } from '#build/media'

// A page's classes belong to the clip, not to the label under it.
defineOptions({ inheritAttrs: false })

const { name, loop = false } = defineProps<{
  name: MediaVideoName
  loop?: boolean
}>()

const asset = computed(() => {
  // Widened: with no videos listed the name is `never`, and so would everything below be.
  const found = (mediaVideos as Partial<Record<string, MediaVideoAsset>>)[name]
  if (!found) throw new Error(`<MediaVideo>: no video named "${String(name)}" in media.json`)
  return found
})

const video = useTemplateRef('video')
const playing = ref(false)
/** The reader's own choice, which scrolling must not override. Null until they make one. */
const wanted = ref<boolean | null>(null)

function play() {
  // Refused in iOS Low Power Mode, for one. The poster stays, and so does the play button.
  video.value?.play().catch(() => {})
}

function toggle() {
  wanted.value = !playing.value
  if (wanted.value) play()
  else video.value?.pause()
}

let observer: IntersectionObserver | undefined

onMounted(() => {
  if (!loop || !video.value) return
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')
  observer = new IntersectionObserver(
    (entries) => {
      const visible = entries.at(-1)?.isIntersecting ?? false
      if (!visible) video.value?.pause()
      else if (wanted.value ?? !reduced.matches) play()
    },
    { threshold: 0.25 },
  )
  observer.observe(video.value)
})

onBeforeUnmount(() => observer?.disconnect())
</script>

<template>
  <MediaAiLabel :shown="asset.aiLabel">
    <div class="relative" v-bind="$attrs">
      <video
        ref="video"
        :key="asset.src"
        class="h-auto w-full"
        :width="asset.width"
        :height="asset.height"
        :poster="asset.poster"
        :aria-label="asset.alt"
        :controls="!loop"
        :loop="loop"
        :muted="loop"
        preload="none"
        playsinline
        @play="playing = true"
        @pause="playing = false"
      >
        <source :src="asset.src" type="video/mp4" />
        <track kind="captions" srclang="en" label="English" :src="asset.captions" />
      </video>
      <UButton
        v-if="loop"
        :icon="playing ? 'i-lucide-pause' : 'i-lucide-play'"
        :aria-label="playing ? 'Pause video' : 'Play video'"
        color="neutral"
        variant="outline"
        class="absolute right-3 bottom-3 min-touch"
        @click="toggle"
      />
    </div>
  </MediaAiLabel>
</template>
