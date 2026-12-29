---
schedule: "30 12 * * 1"
model: sonnet
connectors: [github]
enabled: false
---

# Analytics Review

## Purpose

A weekly "what changed, what to do about it" pass over product and traffic metrics, turned into
a report the owner can read in two minutes and issues the backlog can act on.

## Instructions

1. Gather last week's numbers from the analytics sources listed in `routines.config.md`
   (Cloudflare Workers analytics via `wrangler`/the Cloudflare API where credentials are
   available; PostHog/Stripe/etc. via their connectors once wired up). If no source is
   accessible, journal the gap and stop — do not fabricate numbers.
2. Compare against the previous report in `ops/reports/` on the `ops-journal` branch (if one
   exists). Look for: traffic and signup trends, error-rate changes, slowest/most-failing
   endpoints, feature usage shifts, and anything anomalous.

   Check each of these explicitly, because they are where the money leaks:

   - **Checkout abandonment.** `checkout_started` → `checkout_completed`, with
     `checkout_abandoned` in between (layers/billing/app/utils/checkout.ts). Segment by price id. A rise here
     is worth more attention than an equivalent drop in signups.
   - **Acquisition by channel.** `users.signup_source` / `signup_medium` / `signup_campaign`
     joined against `entitlements` in D1 — that is paying customers per channel, not visits.
     Query it per `_shared.md` › Reading production D1, and prefer it over PostHog's
     `$initial_utm_*` when the two disagree: ad blockers make the PostHog figure a
     non-random undercount.
   - **Channel bets.** For every open `growth-bet` issue of type `channel`, report two counts
     since its first publication: visits (distinct visitors with a `$pageview` carrying the
     bet's `utm_campaign`, or for a search page, sessions that began on its landing path)
     and signups (`users.signup_campaign`, or `users.signup_landing`). `growth-review` judges
     the bet on these and does not recompute them. With no visit source, write "visits: not
     measured" rather than a zero.
   - **Churn reasons.** `feedback` rows with `kind = 'churn'`, written by the cancellation
     prompt on /account. Small numbers, high signal — quote them verbatim rather than
     summarising, and never average them into a sentiment score.
   - **Unanswered feedback.** Rows where `replied_at IS NULL` and `created_at` is more than a
     week old. Rising = the loop is open at the human end; say so plainly in the TL;DR.
3. Write `ops/reports/YYYY-WW.md` on the `ops-journal` branch:
   - **TL;DR** — what the owner most needs from this week, in a few bullets read at a glance.
   - **Numbers** — small table, week-over-week deltas.
   - **Anomalies & risks** — with your best-guess cause, clearly labeled as a guess.
   - **Recommended actions** — each one concrete enough to become an issue.
4. File a GitHub issue for each recommended action worth doing (label `enhancement` or `bug`,
   plus `from-analytics`), linking the report. Skip actions already tracked by an open issue.
   An action meant to grow the product (a source to try, a page to write, a funnel step to
   fix) is a growth idea instead, labelled `growth-idea` and `from-analytics`
   (`_shared.md` › Growth ideas). Too few signups for an experiment is not a reason to
   recommend nothing: look for channel ideas (a source never tried, a page that is found but
   linked from nowhere, a directory the product is missing from).
   An issue that rests on feedback rows (churn reasons, unanswered feedback) also carries
   `from-feedback` (`_shared.md` › Work that starts from feedback).
5. **Experiments: propose, never run.** Where a recommendation is a genuine coin-flip —
   pricing layout, onboarding order, copy on the paid CTA — write it up as an experiment
   proposal in the report and file it as a growth idea: the hypothesis, the
   flag name it would use (`useFlag()` / `useFlagVariant()`, app/composables/useFlag.ts), the
   single metric that decides it, and the minimum run length. Do **not** create the PostHog
   flag, change its rollout, or alter targeting. A routine that can start experiments can
   also silently change what customers are charged.

   State the decision metric before the experiment runs. Choosing it afterwards from whatever
   moved is how an A/B programme produces a year of wins and no revenue.
6. Read-only beyond that: no code changes, no config changes.
7. Journal per `_shared.md`, linking the report and filed issues.
