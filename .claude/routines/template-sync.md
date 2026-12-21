---
schedule: "0 14 * * 3"
model: opus
connectors: [github]
tier: 2
enabled: false
---

# Template Sync

## Purpose

Every fork drifts behind `nuxt-cf-template`. The fleet dashboard reports it as
`template_behind`, but nothing catches it up, and the longer a sync waits, the harder it is.
Once a week, in a fork, open the sync PR the owner would otherwise have to remember. The same PR
keeps bun current, so a week with no template commits can still have one. With a
tier-2 grant the PR merges itself through the merge queue once its checks pass. Without one it
is a draft the owner readies.

## Instructions

1. Read `fleet.json` › `template`. If it has no `repo`, this checkout is the template itself:
   there is nothing to sync, only bun to bump. Check its version as
   `.claude/commands/sync-forks.md` › Bun says. If it is current, journal a no-op and stop. If a
   PR from `chore/bump-bun` is already open, journal its link and stop. Otherwise bump it on
   `chore/bump-bun` off the fetched default branch and go to step 5, with these differences: the
   PR body gives the old and new version and any lockfile rewritten, there is no `template-sync`
   label, and step 7's file check does not apply (the diff may hold only `package.json` and
   `bun.lock` files). Then step 8.
2. `git fetch origin`, then clone or fetch the template (`https://github.com/<template.repo>`,
   public) and read its default branch head. Count the template commits since
   `template.syncedSha`, and check bun's version as `.claude/commands/sync-forks.md` › Bun says.
   If the count is 0 and bun is current, journal a no-op and stop. If the count is 0 and bun is
   behind, the PR is the bun bump alone: skip the sync parts of step 4 and leave `syncedSha` as
   it is.
3. If a PR from `chore/template-sync` is already open, check its base. If it is behind the
   default branch, rebase it and re-run `bun run ci`. Then comment the new template commits it
   does not include yet, and stop. One sync PR at a time.
4. Otherwise, follow `.claude/commands/sync-forks.md` for **this fork only**. Its rules are
   the same here:
   - work on `chore/template-sync` off the fetched default branch;
   - tailor rather than bulk-copy;
   - never copy a migration file;
   - never overwrite an `app-owned.json` path;
   - port into `template.customized` paths by hand, or say why not;
   - a fork's own routine definitions name a model tier (`model: opus`, `sonnet` or `haiku`),
     not an ID, like the template's: convert any that pin one, or `bun run routines:check` fails;
   - set `template.syncedSha` to the template commit you actually synced to;
   - bump bun in the same PR, as its Bun section says.
5. `bun install --frozen-lockfile && bun run ci` must pass. Open the PR with the sections
   `sync-forks.md` asks for: what was broken and what it cost, what came over, what was
   deliberately left out and why, and how it was verified. Label it `template-sync`.
6. Sort every piece you leave out into one of two kinds, and list each under "what was
   deliberately left out" with its kind.
   - **Not carried.** Leaving it out keeps the fork as it is, and nobody has to decide
     anything: a layer or subsystem the fork does not vendor (billing where `fleet.json` ›
     `features` says `false`, a new opt-in layer), a new feature the fork has not taken up,
     a change with nothing to apply to (a bump for a dependency the fork does not have), or
     anything the fork's own records already say it does not carry. Adopting one later is a
     separate request from the owner.
   - **`needs-owner`.** Leaving it out means someone has to make a decision, or the fork goes
     on with a problem the template fixed: a bug fix or hardening for code the fork does carry
     that you could not port cleanly; a change to something the fork has that needs a product
     decision (pricing, gating, legal copy, an auth model that does not fit); or a piece you
     meant to port and could not (a refused command, a missing tool). Keep the rest of the
     sync, and give each such piece its own entry under `needs-owner`, saying what the
     decision is.
7. **Ready or draft.** Open the PR ready for review, so the merge queue lands it when green,
   only when all of these hold. Otherwise open it as a draft, label it `needs-owner`, and say
   which one failed.
   - `routines.config.md` › Autonomy grants lists `template-sync` at tier 2.
   - `bun run ci` passed here.
   - The sync touches nothing the tier-2 "never" column names (pricing, billing, auth, data
     deletion) and adds no migration.
   - Step 6 left nothing under `needs-owner`: a piece left for the owner means the owner
     reads the PR. Pieces that are only "not carried" do not hold it.
   - Every CI, merge-queue or routine file the sync changes ends byte-identical to the
     template commit you synced to. Such a file was reviewed when the owner merged it in the
     template, so hard rule 5 does not hold it. The check, run from the sync branch with the
     template commit fetched (`git fetch <template url> <template sha>`):

     ```bash
     git diff --name-only origin/<default> HEAD -- .github .mergify.yml .claude/routines \
         ':!.claude/routines/routines.config.md' |
       while read -r p; do git diff --quiet <template sha> HEAD -- "$p" || echo "$p"; done
     ```

     Each path it prints holds the PR (name it): the fork's own change survives in it, or the
     merge conflicted there and you resolved it. So does a path the merge conflicted on that
     you resolved to the template's version, since that drops the fork's own change. Two files never match the template and do not
     hold it: `routines.config.md`, which holds the fork's own values (the command skips it;
     carry a new template key into it as a placeholder, and never change a value the fork
     set), and a fork's own routine definition whose only change is step 4's model-tier
     conversion, which `routines:check` verifies.
8. Journal the PR link, the template range synced, and anything left out.

## Hard limits for this routine

- Never merge directly, never use `--admin`, and never enable GitHub auto-merge. A ready PR
  is the only way this routine ships: the queue merges it.
- One PR per run, on `chore/template-sync` only (`chore/bump-bun` in the template).
