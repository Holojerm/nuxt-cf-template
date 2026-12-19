# Fleet contract — status, manifest, ops alerts

**Load this when:** you are touching `fleet.json`, `/api/status`, `/api/fleet`, the
`ops_events` spool and the fleet alerts built on it, or wiring this app into the portfolio dashboard.

Every fork of this template can be watched by one portfolio dashboard (`fleet`,
itself a fork). Three pieces, all shipped here so a fork gets them by syncing:

- **`fleet.json`** says what this app is — slug, stage, Workers, binding ids,
  crons, which optional modules it kept, which secret *names* production needs.
  Shape: `shared/utils/fleet-manifest.ts`. `bun run fleet:check` fails the build
  when it stops matching `wrangler.toml`, so it can be trusted; edit both in the
  same commit. `bun run rename` rewrites it with everything else.
- **`GET /api/status`** reports build sha, the migrations the repo has vs the
  ones production applied (`migrations.pending` non-empty = the
  deploy-before-migrate outage, live), and the cron map Nitro runs. That is a
  fingerprint of the deployment, so it sits behind `NUXT_FLEET_TOKEN` like
  `GET /api/fleet` (counters only: users, entitlements by status, ops spool,
  feedback queue, and a 28-day signup → activated → paid funnel with top
  signup sources, from `server/utils/fleet-funnel.ts`): `Authorization: Bearer …`, 404 when the token is unset, 401
  on a bad one (`requireFleetToken()`). `/api/health` stays public for dumb
  uptime checks. The feedback layer adds **`GET /api/fleet/feedback`** behind
  the same bearer: the one fleet route that returns rows (message, kind, page,
  sender name or address; never the IP hash or user agent), so the
  owner reads feedback in fleet without signing in to the app. Read-only;
  triage and replies stay in the app. Feedback sent through the MCP worker's
  `send_feedback` tool is in the same queue, with a `path` of `mcp:user` or
  `mcp:agent`. Holding the fleet token therefore reads
  feedback text, so rotate it like a credential. All three are allowlisted in `server/middleware/auth.ts` because
  the session guard must not 401 them first. Never edit `collectFleetCounters()` to add a fork-specific counter, and don't add a second endpoint:
  register a contributor from a Nitro plugin (the app's, or a fork-owned layer's) in
  `server/utils/extensions.ts`. `registerFleetExtraContributor({ key, collect })` returns plain
  numbers that are merged into `extra`, which is the shape the dashboard already renders;
  `registerFleetCounterContributor()` adds a typed group beside `users` and `funnel`
  (feedback's, and billing's `entitlements: { byStatus }`). The funnel's `paid` stage is the one
  number core cannot count itself: billing registers it with `registerFunnelStageContributor({ key: 'paid', count })`,
  and with no contributor `funnel.paid` reads 0, so the funnel keeps its shape. With nothing
  registered the response carries only `users`, `ops`, `funnel`, `email` and `extra` (`{}`).
- **The scoreboard fields** on `GET /api/fleet` are what growth routines judge a bet on, so they
  read fleet instead of querying D1. All are counts over users who signed up in the window.
  `funnel.landings` is signups by first-touch landing path (top 10; `unknown` when none was
  recorded), `funnel.campaigns` by `utm_campaign` (top 10; signups with no campaign are left
  out), and `funnel.weeks` is eight entries, oldest first, of
  `{ weekStart, signups, activated, paid }` per signup week. Weeks start Monday 00:00 UTC and the
  last one is the week in progress (`server/utils/fleet-cohorts.ts`).
  `email: { windowDays, sent, steps, capped, subscribers }` counts sends per step id over 28
  days (`server/utils/fleet-email.ts`) from `lifecycle_sends` and, for visitors with no account,
  `subscriber_sends`; an announcement is the step `announcement.<id>`. Sign-in links, receipts
  and the subscribe confirmation are in neither table. `capped` is announcement sends skipped
  by the weekly cap, and `subscribers` is `{ confirmed, pending }` on the product-updates list:
  counts, never an address. The landing
  path is `users.signup_landing`, written once at signup from the attribution cookie as a route
  shape: no query string, and any segment that reads as an id or token becomes `:id`
  (`shared/utils/landing-path.ts`). Adding a field to this payload does not bump `schema`;
  changing or removing one does.
- **`app-owned.json`** (template root) lists the template paths every app owns by
  design: brand, home page and layout, generated email and colour output, the
  schema composition root, the seed and the fork's own event and lifecycle
  registries. Syncs leave them alone and fleet's drift view excludes them. A
  fork's *other* deliberate differences from template-owned files go in its own
  `fleet.json` › `template.customized` (exact paths, or directory prefixes ending
  in `/`, which also declare template files the fork removed); everything else
  that differs is the convergence backlog fleet reports as `core_undeclared`.
- **The `search` block** in `fleet.json` (optional) says what search and answer engines should
  make of production: `indexable` (false for a private front door or an unreleased site; check-fleet
  holds it equal to `NUXT_PUBLIC_INDEXABLE` in the production `[vars]`), `origin` when the public
  site is not `urls.prod`, and up to 15 buyer `prompts`. The fleet dashboard reads robots.txt, the
  sitemap, `/llms.txt` and the home page against it weekly, and asks Claude (with web search)
  each prompt weekly to see whether the app is cited and who is instead; both land on the
  product's scoreboard (`hygiene`, `aeo`) for the `seo-content` routine. Write prompts the way a
  buyer would ask an assistant, not the way the site describes itself.
- **The `product` block** in `fleet.json` names this product's north-star,
  activation and retention events, so the dashboard can chart any fork's
  funnel without knowing the product. Every name must be registered in
  `shared/utils/analytics-events.ts` (the template's) or `app-events.ts` (the
  fork's own, shipped empty) — `fleet:check` fails otherwise, and
  `captureServerEvent` only accepts registered names. `null` for an app with no
  users to grow.
- **Ops alerting: apps spool, the fleet dashboard alerts.** Anything worth waking the owner up
  for calls `recordOpsEvent(db, { kind, detail, path })` — the error plugin already does for
  every 5xx. The app never mails anyone. `GET /api/fleet` (`schema: 2`) reports the last 24 h
  of the spool as `ops.kinds`, one entry per kind:
  `{ kind, severity, count, lastAt, lastDetail, lastPath }`, sorted critical, warning, info,
  then by count, at most 50. `lastDetail` is the newest row's one-line summary (500 characters
  at write time), never a stack trace or user data. The dashboard polls it and is the only
  thing that sends the alert email. The daily `purge-expired-tokens` task prunes rows older
  than 7 days (`pruneOpsEvents()`), so the spool cannot grow without bound. Always `await` the
  record call: a 5xx is exactly the path that ends the request before a floated promise runs.
- **Severity.** Every kind has a tier, from `server/utils/ops-severity.ts`: `critical` (the app
  stopped doing its job), `warning` (one part degraded, and the default for any kind nobody
  registered), or `info` (the system handled it). Core knows `server_error` only, escalated to
  critical at `SERVER_ERROR_CRITICAL_COUNT` rows in the 24 h window. A layer or the app registers
  its own kinds with `registerOpsSeverity({ kind: { severity, action? } })` from a Nitro plugin,
  next to the `recordOpsEvent` call (billing registers `stripe_webhook_unconfigured`).
  The `ops-triage` routine reads the same spool through `GET /api/ops/events`
  (bearer `NUXT_OPS_TOKEN`, 404 when unset). That route also reports the build sha
  and pending migrations, so the routine can tell when a merge never deployed.
