---
description: Make one piece of real content for this app (a still or a clip) and open the PR that puts it on the site.
---

# Content

Make one piece of content for this app. Read [`.claude/docs/content.md`](../docs/content.md) first. It says what is worth making, in what order, and what to refuse.

$ARGUMENTS

## Instructions

1. **Pick the claim.** Read the product context in `routines.config.md`, the landing page and `media.json`. Choose the one claim on a public page that a picture would prove and none does yet. Stills come before clips. If the best idea is a product feature, such as a share card, say so and stop: that is roadmap work.
2. **Check the app's own rules.** `DESIGN.md` can forbid a format: some apps render the real thing in place of a screenshot, or take only photographs.
3. **Capture it** with `/demo-video`: one spec in `demos/`, seeded data, `camera` and `frame` where they help, and `dark` on stills.
4. **Look at the result.** Read the still, and several frames of a clip, at full size. Check sharp text, no private data, no empty state, and that every caption is true. Record it again rather than ship a weak take.
5. **Put it on the page.** `demo publish` writes `public/media/` and `media.json`. Render it with `<MediaImage>` or `<MediaVideo>` next to the claim it proves. Run `bun run media:check` and look at the page at 375px and 1280px in both color modes.
6. **Open the PR** with the still, or a frame of the clip, described in the body. Post nothing anywhere else.
