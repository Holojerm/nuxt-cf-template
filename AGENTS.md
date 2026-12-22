# Project Standards & AI Development Guide

This file defines the coding, design, and product standards for this project.
It is the **index**, deliberately kept small: it loads into every session, so
anything that is not needed on every task lives in [`.claude/docs/`](.claude/docs/)
and is read on demand.

---

## Where things are documented

Read the row that matches what you are about to touch. Do not load them all.

| Doc | Covers | Load it when |
| --- | --- | --- |
| [`.claude/docs/gotchas.md`](.claude/docs/gotchas.md) | Silent failure modes — wrong-file databases, migrations that never run, empty sitemaps, rate limiters that quietly do nothing | Something "works" but produces no output; or you touch D1, migrations, deploy config, cron, `definePageMeta`, or a worktree |
| [`.claude/docs/patterns.md`](.claude/docs/patterns.md) | Worked examples: components, API routes, Drizzle queries, forms, error handling, feedback | Writing a new component, route, form, or query — especially your first change here |
| [`.claude/docs/auth.md`](.claude/docs/auth.md) | Magic link, OAuth, session revocation, `rateLimit()`, Turnstile | Anything under `server/api/auth/`, sessions, rate limiting, or bot protection |
| [`.claude/docs/billing.md`](.claude/docs/billing.md) | Stripe Managed Payments, entitlements, clawbacks, the `mcp/` worker | Anything that grants, revokes, or prices access |
| [`.claude/docs/mcp.md`](.claude/docs/mcp.md) | The MCP worker's tool contract, `mcp/listing.json`, the Server Card and AI Catalog, publishing to the MCP Registry, Claude and ChatGPT | Adding or changing a tool in `mcp/src/`, or listing the server anywhere |
| [`.claude/docs/referral.md`](.claude/docs/referral.md) | The referral layer: economics, anti-fraud design, its seams with billing and sign-up, vendoring | Anything under `layers/referral/`, the `?ref=` capture, or days nobody paid for |
| [`.claude/docs/credentials.md`](.claude/docs/credentials.md) | The opt-in credentials layer: browser-derived password sign-in, passkeys and PRF, the `credentials:unlock` hook, reset hooks | Anything under `layers/credentials/`, or building on the unlock key |
| [`.claude/docs/pwa.md`](.claude/docs/pwa.md) | The pwa layer: the service worker, the offline page, pages that open offline and what may be kept for them, the outbox for offline writes (`useOutbox`, `idempotent`), Web Push (`sendPush`, VAPID keys), the install prompt | Anything under `layers/pwa/`, making a page work offline, queueing a write, sending a notification, or a page that behaves differently once installed |
| [`.claude/docs/demo.md`](.claude/docs/demo.md) | The demo layer: recording product demo videos from a spec (Playwright for the app's own pages, screen capture for ChatGPT or Claude running the MCP server), presets per platform, captions, disclosure | Making a demo, review or marketing video, filling `demoRecordingUrl`, or touching `layers/demo/` |
| [`.claude/docs/evals.md`](.claude/docs/evals.md) | The evals layer: running a real model against a local copy of the MCP worker, the cases in `evals/`, code graders, what keeps a run off production | Changing a tool's behaviour or wording, adding an eval case, or touching `layers/evals/` or `evals/` |
| [`.claude/docs/films.md`](.claude/docs/films.md) | Launch films: motion graphics from the app's real interface, the storyboard file, the rules and checks, approval, HyperFrames | Making a launch film, running `/launch-film`, or touching `layers/demo/scripts/film.ts` |
| [`.claude/docs/email.md`](.claude/docs/email.md) | Resend, the `EMAIL_QUEUE`, retry/dead-letter, notification decisions | Adding or changing any outbound email |
| [`.claude/docs/seo.md`](.claude/docs/seo.md) | `useSeo()`, `publicPage` meta, structured data, the blog | Adding or editing a page, or writing in `content/blog/` |
| [`.claude/docs/images.md`](.claude/docs/images.md) | `<NuxtImg>` at the edge vs. transforming a private R2 object in the Worker | Rendering any image, adding a thumbnail, or debugging a `/cdn-cgi/image/` 404 |
| [`.claude/docs/content.md`](.claude/docs/content.md) | What marketing content to make and in what order, what to refuse, who may publish it | Planning or making a still, clip or post, or running `/content` |
| [`.claude/docs/media.md`](.claude/docs/media.md) | `media.json`, `<MediaImage>` and `<MediaVideo>`, location data in photographs, how MP4s answer range requests | Putting a screenshot, photograph or video on a page |
| [`.claude/docs/brand.md`](.claude/docs/brand.md) | How every icon is generated from one `Logo.vue` | Redesigning the mark or fixing `brand:check` |
| [`.claude/docs/agent-setup.md`](.claude/docs/agent-setup.md) | MCP servers, skills, slash commands, cloud routines | Configuring tooling, or setting up a fork |
| [`.claude/docs/fleet.md`](.claude/docs/fleet.md) | `fleet.json`, `/api/status`, `/api/fleet`, the `ops_events` spool and fleet alerts | Touching the manifest, the status/fleet endpoints, or ops alerting |
| [`TEARDOWN.md`](TEARDOWN.md) | How to **remove** billing, referrals, the MCP worker, or swap Stripe for another provider | You do not need one of the shipped subsystems |
| [`DESIGN.md`](DESIGN.md) | The visual design system — source of truth | Writing any UI |

**Three gotchas are load-bearing enough to state here**, because each one fails with
no error at all: local D1 lives in two places and only `.data/db/sqlite.db` is real;
**production D1 is migrated only by the deploy command `bun run deploy:ci`** (Workers Builds', or `.github/workflows/deploy.yml`'s)
(migrate, then deploy; a manual `bun run deploy` still skips it, so run
`bun run db:migrate:remote` after one); and `bun dev` caches its DB connection, so an external write needs a
restart. The rest are in [`.claude/docs/gotchas.md`](.claude/docs/gotchas.md).

---

## Stack Overview

| Layer        | Technology                 | Notes                                                            |
| ------------ | -------------------------- | ---------------------------------------------------------------- |
| Framework    | **Nuxt 4** (v4.4+)         | Full-stack Vue framework                                         |
| UI Library   | **NuxtUI v4**              | Component library, free & open source                            |
| Styling      | **Tailwind CSS v4**        | Utility-first, via NuxtUI                                        |
| Backend      | **Cloudflare Workers**     | Via NuxtHub + Nitro                                              |
| Database     | **Cloudflare D1** (SQLite) | Via Drizzle ORM — `db` + `schema` auto-imported by NuxtHub       |
| KV Store     | **Cloudflare KV**          | For caching, sessions, config                                    |
| File Storage | **Cloudflare R2**          | For uploads (images, videos, docs)                               |
| Auth         | **nuxt-auth-utils**        | Sealed cookie sessions, OAuth                                    |
| Deployment   | **Wrangler**               | `bun run deploy` → `wrangler deploy` (NuxtHub Admin sunset Feb 2026) |
| CI/CD        | **Workers Builds**         | Cloudflare-native CI: `bun run ci` on PR branches, build + deploy on `main` (see README) |
| Linting      | **oxlint**                 | Fast Rust-based linter, config in `.oxlintrc.json`               |
| Formatting   | **oxfmt**                  | Fast Rust-based formatter, config in `.oxfmtrc.json`             |
| Validation   | **Zod**                    | All user input + API I/O                                         |
| Content      | **@nuxt/content v3**       | Markdown blog in `content/`, parsed to SQL, served from the `DB` D1 |

---


## Directory Structure

```
/
├── app/                    # Frontend (Vue/Nuxt pages, components, composables)
│   ├── app.config.ts       # GENERATED from DESIGN.md — NuxtUI colors + component defaults
│   ├── components/         # Reusable UI components
│   │   ├── Brand/          # Logo.vue — the mark; every icon is generated from it
│   │   └── [Feature]/      # Group by feature, e.g. app/components/Workout/
│   ├── composables/        # Shared stateful logic (useAuth, useWorkout, etc.)
│   ├── layouts/            # Page layouts
│   ├── middleware/         # Route guards — auth.ts, subscription.ts (UX only, not security)
│   ├── pages/              # File-based routing
│   ├── types/              # Frontend-only TypeScript types (seo.d.ts augments PageMeta)
│   └── utils/              # Auto-imported client helpers (plans.ts, faq.ts)
├── server/                 # Backend (Nitro / Cloudflare Workers)
│   ├── api/                # API routes (file = endpoint)
│   ├── db/
│   │   ├── schema.ts       # Single source of truth for DB schema
│   │   └── migrations/     # Generated by drizzle-kit
│   ├── middleware/         # Server middleware (auth guard + auth-surface rate limit)
│   ├── plugins/            # Nitro plugins (error logging, EMAIL_QUEUE consumer)
│   ├── routes/             # Non-/api Nitro routes (stripe webhook, ingest, robots, sitemap, llms.txt)
│   ├── tasks/              # Nitro scheduled tasks — cron wiring in nuxt.config + wrangler.toml
│   └── utils/              # Server utilities (helpers, etc.)
├── shared/                 # Auto-imported in BOTH app/ and server/ (Nuxt 4 `shared/`)
│   ├── types/              # Cross-cutting type augmentation (runtime config)
│   └── utils/              # site.ts (URL identity), schema.ts (JSON-LD builders), fleet-manifest.ts (fleet.json shape)
├── modules/                # Build-time Nuxt modules, loaded automatically — media.ts (media.json, MP4 ranges)
├── content/                # @nuxt/content sources — NOT scanned by Nuxt as app code
│   └── blog/               # One markdown file per post; the filename is the URL
├── scripts/                # One-off scripts (bun seed, etc.)
├── layers/                 # Features that stand alone: billing/ (Stripe, entitlements, /pricing),
│                           # referral/, feedback/, files/, social/, pwa/, credentials/ (off by default), demo/ (tooling only). Each registers with core
│                           # through server/utils/extensions.ts (and its sibling seams), never
│                           # imports another layer, and reads like its own small app
├── public/                 # Static assets — og.png, favicon.svg, apple-touch-icon.png
├── .github/                # Dependabot + browser-suites.yml (PR checks: ci, forkless, axe/CSP/E2E — the browser half is the only CI
│                           # not in Workers Builds; that image can't launch Chromium) + mcp-publish.yml (MCP Registry, on main)
│                           # + deploy.yml (CI and deploys for a fork Workers Builds cannot reach; off by default)
├── fleet.json              # How this app describes itself to the portfolio dashboard — see bun run fleet:check
├── media.json              # Every still and clip in public/media, and where it came from — see bun run media:check
├── content.config.ts       # Blog collection + frontmatter schema
├── drizzle.config.ts       # Drizzle Kit config
├── nuxt.config.ts
├── wrangler.toml
├── DESIGN.md               # Visual design system — source of truth, see /design-sync
├── brand.lock.json         # Fingerprint of the generated brand assets — see bun run brand:check
└── AGENTS.md               # ← You are here
```

---


## Coding Standards

### General Rules

- **TypeScript everywhere.** No `.js` files except config files that require it.
- **Strict mode on.** Don't disable TypeScript strict checks to make things compile faster.
- **No `any` types.** Use `unknown` and narrow, or define proper types.
- **Nuxt auto-imports.** Never manually import `ref`, `computed`, `useState`, `useFetch`, etc. — Nuxt auto-imports these.
- **No `console.log` in committed code.** Use `console.warn`/`console.error` for real issues only.

- **Worked examples** — a full `<script setup>` component, a Zod-validated API route,
  Drizzle queries, forms, and error handling — are in
  [`.claude/docs/patterns.md`](.claude/docs/patterns.md). Copy those shapes.

---

## Design Standards

**[DESIGN.md](DESIGN.md) is the source of truth for this app's visual design** — color, type,
space, motion, component behavior. Read it before writing any UI.

`app/assets/css/main.css` and `app/app.config.ts` are *compiled from it* by `/design-sync`;
don't hand-edit them and expect the change to survive. `bun run design:check` (part of
`bun run ci`) fails the build on anything that bypasses the token layer.

The dev-only `/design-system` route renders every token and component state on one page in both
color modes — use it to verify a design change actually landed.
### The brand mark

The logo is drawn **once**, in
[`app/components/Brand/Logo.vue`](app/components/Brand/Logo.vue); `bun run brand:generate`
cuts every other file from it, and `bun run brand:check` fails the build when they drift.
Never hand-edit generated files in `public/`. Details and the redesign workflow:
[`.claude/docs/brand.md`](.claude/docs/brand.md).

### Component Usage

- **Use NuxtUI components first.** Before building a custom component, check if `<UButton>`, `<UModal>`, `<UForm>`, `<UTable>`, etc. covers your need.
- **Custom components go in `app/components/[Feature]/`** — never dump everything in `app/components/`.
- **Component names are PascalCase** in templates and files: `WorkoutCard.vue`, `ClientList.vue`.

### Styling Rules

- **Tailwind utility classes only.** No custom CSS files unless for truly global styles.
- **No inline `style` attributes** unless animating dynamic values (e.g. `style="width: ${progress}%"`).
- **Color palette**: Use NuxtUI v4's semantic utilities so light/dark mode works for free. Never hardcode a numbered scale (`text-gray-900`, `bg-slate-50`) or a raw hex — `bun run design:check` fails the build on both.
  - Text: `text-default` (body), `text-muted` (secondary), `text-dimmed` (placeholders), `text-toned` (subtitles), `text-highlighted` (headings), `text-inverted`
  - Background: `bg-default` (page), `bg-muted` (subtle sections), `bg-elevated` (cards, modals), `bg-accented` (hover), `bg-inverted`
  - Border: `border-default`, `border-muted`, `border-accented`, `border-inverted`
  - Semantic colors: `text-primary`, `bg-primary`, `border-primary`, likewise for `secondary`/`success`/`info`/`warning`/`error`/`neutral`
  - There is no `text-foreground`, `bg-background`, or `border-border` in NuxtUI v4 — those are shadcn tokens and resolve to nothing.
- **Spacing**: Use the standard Tailwind scale (4, 8, 12, 16, 24, 32...). Don't invent new sizes.
- **Mobile-first**: All layouts start mobile, expand with `sm:`, `md:`, `lg:` breakpoints.
- **Accessibility**: [DESIGN.md › Accessibility](DESIGN.md) is the contract — AA contrast, a
  visible focus ring on everything focusable, `alt` on every image, `aria-label` on icon-only
  buttons, `min-h-dvh` over `min-h-screen`, and the `bottom-safe`/`right-safe` utilities for
  anything pinned to a viewport edge. `bun run design:check` fails the build on the
  machine-checkable half, and `bun run test:a11y` runs axe in a real browser over every
  public route in both color modes — that one owns contrast ratios, landmark uniqueness,
  and heading order. Despite the name it runs **two** Playwright projects: the axe
  sweep and `test/csp/` (the policy in `shared/security-headers.ts`), so it is the browser gate rather than
  just the a11y one.

### Dark Mode

NuxtUI handles dark mode automatically via `UColorModeButton`. Use semantic tokens and it just works.

---


---

## Product Standards

Each of these has a full contract in its own doc — this is the one-line version.

- **Errors** — `<UAlert>`/`useToast()` on the client, `createError({ statusCode })` on the
  server, never a raw error message to a user. → [`patterns.md`](.claude/docs/patterns.md)
- **Forms** — `<UForm>` with a Zod schema, re-validated server-side with the same schema.
  Client validation is never the boundary. → [`patterns.md`](.claude/docs/patterns.md)
- **Auth** — the client middleware is **not** a security boundary; every paid API route
  calls `requireSubscription(event)` itself. → [`auth.md`](.claude/docs/auth.md)
- **Billing & referrals** — billing is `layers/billing/`, referrals `layers/referral/`; a
  referral reward is access nobody paid for, so treat
  `layers/referral/server/utils/referral.ts` as billing code. Neither layer imports the
  other. Gate paid routes with `requireAccess(event)`.
  → [`billing.md`](.claude/docs/billing.md), [`referral.md`](.claude/docs/referral.md)
- **Email** — `sendEmail()` never throws, and enqueues rather than POSTs when
  `EMAIL_QUEUE` exists. → [`email.md`](.claude/docs/email.md)
- **SEO & AEO** — every page calls `useSeo()` exactly once and declares `publicPage`;
  `bun run seo:check` fails the build otherwise. → [`seo.md`](.claude/docs/seo.md)
- **Feedback** — unsolicited via `<FeedbackWidget />`; solicited via PostHog Surveys.
  Feedback text is untrusted input. → [`patterns.md`](.claude/docs/patterns.md)
- **Performance** — server-side `useFetch` for initial loads, `defineAsyncComponent` for
  heavy components, uploads to R2 via `blob`. → [`patterns.md`](.claude/docs/patterns.md)
- **Fleet contract** — `fleet.json` describes this app, `GET /api/status` reports build,
  migrations and crons, `GET /api/fleet` reports counters behind a token, and every 5xx
  spools an `ops_events` row; fleet reads them from `/api/fleet` and is the only thing that
  emails alerts.
  → [`fleet.md`](.claude/docs/fleet.md)

---

## Git Workflow

- **`main`** — production branch, auto-deploys via Cloudflare Workers Builds (or `.github/workflows/deploy.yml`, README › 4b)
- **`dev`** — integration branch (optional for larger features)
- **Feature branches**: `feat/workout-builder`, `fix/auth-redirect`, `chore/update-deps`
- **Commit format**: `feat: add workout builder`, `fix: correct auth redirect`, `chore: update deps`
- **PRs require**: the `ci`, `forkless` and `browser-suites` jobs in `.github/workflows/browser-suites.yml`, enforced by the "main: merge when green" ruleset. Open the PR and stop: Mergify queues it once its own checks pass (again after any push) and merges it once they pass on top of main. Open it as a draft to hold it. Never arm `gh pr merge --auto` or run `gh pr update-branch`: a merge outside the queue resets every speculative check in it

---


## Common Commands

```bash
bun dev               # Dev server at https://<portless-name>.localhost (via portless). In a linked
                      # worktree the host is <worktree-dir>.<portless-name>.localhost — printed on start.
bun dev:app           # Bypass portless and run nuxt dev directly on http://localhost:3000
bun run build         # Build for Cloudflare (always `bun run` — bare `bun build`,
                      # `bun test` and `bun deploy` are Bun built-ins, not these scripts)
bun lint              # Run oxlint
bun lint:fix          # Auto-fix lint issues
bun format            # Format with oxfmt
bun format:check      # Check formatting without writing
bun run design:check  # Fail on UI code that bypasses the DESIGN.md token layer
bun run brand:generate # Rebuild favicon.svg, apple-touch-icon.png and og.png from the brand mark
bun run brand:check   # Fail when those generated files no longer match the mark
bun run seo:check     # Fail on pages that bypass useSeo() or aren't declared public/noindex
bun run fleet:check   # Fail when fleet.json stops matching wrangler.toml (names, binding ids, crons)
bun run crons:check   # Fail when [triggers] crons and nitro.scheduledTasks disagree, or a task has no file
bun run routines:check # Fail when a routine pins a model ID instead of a tier, or .claude/routines/models.json is malformed
bun run routines:models # Compare models.json with the newest model per tier (frontier-terminal's catalog); --write moves them
bun run media:check   # Fail when public/media and media.json disagree, or a file lacks alt text, a source, or carries GPS data
bun run media:generate # AI illustration or b-roll, where media.json allows it: prints the price; spends only with --confirm-usd
bun run methods:check # Fail when a get/head/delete server route reads a request body (hangs on Workers)
bun run mcp:check     # Fail when an MCP tool lacks a title or annotation hint, or mcp/listing.json contradicts the repo
bun run forkless:check # Build forks without billing / referral / lifecycle email in a temp copy; the layer,
                      # mirror and reference gates must pass there with no patch (ci:forkless adds typecheck + tests)
bun run test:a11y     # Playwright/Chromium browser suites: axe over every public route
                      # (light + dark) AND the Content-Security-Policy spec (test/csp/)
bun typecheck         # TypeScript type checking
bun run build:preview # Build with the [env.preview] bindings (CLOUDFLARE_ENV=preview)
bun run deploy:preview # Same, then deploy — creates/updates the my-app-preview Worker
bun db:generate       # Generate Drizzle migration after schema changes
bun db:migrate        # Apply migrations to local D1
bun db:migrate:preview # Apply migrations to the preview D1 — nothing does this for you
bun db:studio         # Open Drizzle Studio (visual DB browser)
bun seed              # Seed dev DB via bun:sqlite (writes to .data/db/sqlite.db)
bun run rename <name> # Rewrite the `my-app` placeholder across wrangler.toml, package.json,
                      # .mcp.json.example, fleet.json and mcp/ (its listing included) — every occurrence, in one go
bun run ci            # Every gate, concurrently (scripts/ci.ts): format (writes; checks in CI), email:build, lint,
                      # design/brand/seo/fleet/crons/routines/media/methods/mcp, migrations:check (schema.ts vs migrations, expand-only),
                      # typecheck, test, build. Workers Builds runs this on non-production branches (the PR
                      # gate; production builds run the build only). NO browser suites: that image cannot
                      # launch Chromium (see Gotchas). CI_SERIAL=1 runs the gates one at a time.
bun run ci:fast       # While iterating: format (writes), the cheap gates + typecheck + tests touched since origin/main, no build
bun run ci:browser    # playwright:install + test:a11y — what GitHub Actions runs
bun run deploy        # Manual deploy to Cloudflare via wrangler (normally unnecessary —
                      # Workers Builds deploys automatically on push to main).
                      # Requires CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID env vars
bun run mcp:dev       # Run the optional MCP worker locally (mcp/ — bun install there first)
bun run mcp:typecheck # Typecheck the MCP worker
bun run mcp:deploy    # Deploy the MCP worker
bun run mcp:pack      # Build the directory submission pack in mcp/.publish/ and print what each directory still needs
bun run mcp:publish   # Publish the MCP worker to the official MCP Registry (CI does this on main; --dry-run to preview)
```

`bun run ci` is the merge gate, and CI runs it on the pushed branch. Do not run it locally:
several agent sessions often share one machine, and a full gate from each overloads it. Push the
draft PR and read the gate's check. It runs every gate even after one fails and prints only the
failures, so fix them all in one push. If it fails, fix the failure; do not work around it.
While iterating, run only the check you are fixing (one `vitest` file, `typecheck`, a single
`*:check`), or `bun run ci:fast`. `ci:fast` runs the formatter in write mode, so commit what it
rewrote; in CI (`CI` set) the gate runs `format:check` instead, so an unformatted commit fails
the check.

---

## AI Development Notes

When I ask you to build features in this project:

1. **Use NuxtUI components** — don't build custom components for things NuxtUI already has.
2. **Nuxt auto-imports** mean you never need to import Vue primitives or Nuxt composables.
3. **`db` and `schema` are auto-imported** in server routes by `@nuxthub/core` — never instantiate Drizzle manually.
4. **Server routes go in `server/api/`**, frontend pages in `app/pages/`.
5. **Validate all inputs with Zod** — both on the client (UForm schema) and server (`readValidatedBody`).
6. **Ask before adding new dependencies** — prefer solving problems with what's already installed.
7. **Comments that name a symbol, file, or column are checked** — `bun run mirror:check` resolves every backticked reference, so a rename that leaves a stale pointer fails the build. Keep references accurate, or drop them.

---


---

## Agent tooling

MCP servers, skills, slash commands, and the cloud operations routines are
documented in [`.claude/docs/agent-setup.md`](.claude/docs/agent-setup.md).

**Skills: load the named one (Skill tool) at its moment**, before writing. `DESIGN.md` is the
brief and wins over every design skill, and this file wins over all of them.

| Moment | Load |
| --- | --- |
| Building or changing a page or component | `nuxt-ui`; plus `frontend-design` for a new page or a redesign |
| A form, wizard or other multi-step flow | `state-machine` |
| A view that fetches, submits or saves | `loading-states`, `error-handling-ux`, `feedback-patterns` |
| Interface copy (labels, errors, empty states) | `ux-writing` |
| Landing, pricing or marketing copy | `copywriting` |
| A new public content page, or an SEO fix | `seo-audit` |
| Writing or reviewing `server/` code or `wrangler.toml` | `workers-best-practices` |
| A bug or failing test, before proposing a fix | `systematic-debugging` |
| Before calling UI work done | `design-qa-checklist`, then `web-design-guidelines` on the changed files |
| Proposing or judging a growth bet | `a-b-test-design` (the `growth-review` routine's thresholds win) |
| Writing or fixing a browser test | no skill yet: follow `test/a11y/accessibility.spec.ts` and run `bun run test:a11y` |

Parallel agent worktrees under `.claude/worktrees/<name>` are supported and every gate in
`bun run ci` is scoped to its own checkout. The rules that keep it that way — and the three
things that have broken it — are in
[`.claude/docs/gotchas.md`](.claude/docs/gotchas.md).
