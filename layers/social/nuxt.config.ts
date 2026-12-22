// The social layer: an outbox of posts for the app's own social accounts,
// sent through Buffer (https://developers.buffer.com) by the `social:post`
// task. The app decides what to post — it calls enqueueSocialPost() — and when
// the drain runs, by listing `social:post` in SCHEDULED_TASKS. Expects the app
// to provide core's ops spool (server/utils/ops.ts). Auto-registered because it
// lives under layers/.
//
// Every value is a secret or env override, so a fork configures it without
// editing this vendored layer:
//   NUXT_SOCIAL_BUFFER_API_KEY     Buffer → Settings → API → Personal Access
//   NUXT_SOCIAL_CHANNEL_X          Buffer channel id; unset skips the service
//   NUXT_SOCIAL_CHANNEL_BLUESKY
//   NUXT_SOCIAL_ORGANIZATION_ID    optional; read from the channel when unset
//
// A post may carry one image or video (`media` in the composed body): an https
// file on the app's own NUXT_PUBLIC_APP_URL origin, which Buffer downloads.
// Images need alt text. The key then needs the assets:write and assets:read
// scopes, which keys made before 2026-12-03 lack; Buffer cannot add a scope to
// a key, so make a new one. A file still processing at Buffer waits for the
// next drain, so with a slow schedule a video can go out one run late.
//
// A key and a channel send. To stop posting, delete the key.
export default defineNuxtConfig({
  $meta: { name: 'social' },
  // This layer has no app/ folder. Without an explicit srcDir, Nuxt 4.7 uses
  // the layer root as its source dir, so the generated app tsconfig includes
  // all of layers/social/ — test/ too, whose `cloudflare:test` import only
  // resolves under vitest — and `nuxt typecheck` fails on it.
  srcDir: 'app',
  runtimeConfig: {
    social: {
      bufferApiKey: '',
      channelX: '',
      channelBluesky: '',
      organizationId: '',
    },
  },
})
