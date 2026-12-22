// Cron task: send due social posts (server/utils/social.ts).
//
// Not scheduled by the layer — the app lists `social:post` in SCHEDULED_TASKS
// next to whatever enqueues. With no Buffer key this returns before touching
// the database, so an app that never configures it pays nothing.
//
// Imports are explicit for the reason server/tasks/purge-expired-tokens.ts spells out.

import { db } from '@nuxthub/db'

import { recordOpsEvent } from '#server/utils/ops'

import { createBufferPublisher, createBufferUploader } from '../../utils/buffer'
import { drainSocialPosts, readSocialConfig, type SocialDrainResult } from '../../utils/social'
import { logEvent } from '#server/utils/log'

// The result type is spelled out because TypeScript infers it from the first
// `return` alone, and this task has two shapes.
export default defineTask<{ skipped: 'unconfigured' } | SocialDrainResult>({
  meta: {
    name: 'social:post',
    description: 'Send due posts from the social outbox through Buffer',
  },
  async run() {
    const { social, public: site } = useRuntimeConfig()
    const config = readSocialConfig(social, site.appUrl)
    if (!config) return { result: { skipped: 'unconfigured' } }

    const outcome = await drainSocialPosts(db, {
      config,
      publisher: createBufferPublisher(config.apiKey),
      uploader: createBufferUploader(config.apiKey, social.organizationId),
    })
    // A failed or maybe-sent post needs a person, so it goes to the ops spool.
    for (const problem of outcome.problems) {
      await recordOpsEvent(db, {
        kind: `social_${problem.status}`,
        detail: `${problem.service} ${problem.kind}/${problem.ref} (row ${problem.id}): ${problem.error}`,
      })
    }
    if (outcome.sent || outcome.problems.length) {
      logEvent('warn', 'social_post_run', { ...outcome })
    }
    return { result: outcome }
  },
})
