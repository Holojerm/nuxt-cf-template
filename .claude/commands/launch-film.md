---
description: Make a launch film (15–40 s of motion graphics from the app's real interface) and its launch kit.
---

# Launch film

Make a launch film for this app. Read [`.claude/docs/films.md`](../docs/films.md) first: it has the commands, the folder, the rules and who approves what.

$ARGUMENTS

## Instructions

1. **Check it is worth a film.** Something new that a stranger would care about, on a page that already has a still. If not, say so and suggest `/content`. Read `DESIGN.md` for what the app forbids. Run `ffmpeg -version`; without it, stop and say `brew install ffmpeg`.
2. **Write the brief.** `bun layers/demo/scripts/film.ts new <name>`, then replace `brief.md`: one viewer doing one real task, the one thing to remember, and the source of every claim. Write three storylines that differ in idea, not in title, and recommend one. **Stop and let the owner pick**, unless they already gave you the idea.
3. **Write the storyboard** in `film.json`: 6 to 9 shots, 15 to 40 seconds, each with its words, its picture and what causes it. Run `film board` until nothing is left to fix.
4. **Capture.** Start the app with seeded data (`NUXT_DEVTOOLS=false bun dev:app`), run `film capture`, stop the server. Look at every piece: real content, no private data, no hover or loading state.
5. **Animate the main shot first,** then the rest. Rewrite `scene.html`, `scene.ts` and `score.ts` for this film. The starter shows how the parts fit; do not reuse its story.
6. **Draft and review.** Run `film draft`. Look at both contact sheets, then at every frame in the `*-frames` folders at full size. Then give a fresh subagent the frames, `film.json` and the rules in `films.md`, without your opinion of the film, and ask where it is unclear, slow, ugly or untrue. Fix what holds up. Three rounds at most.
7. **Show the owner** the draft files and the table from `film board`. When they approve, put that day in `approved` and run `film kit`. Never fill it in yourself.
8. **Hand back** the kit's files with their length, size and use. The app's own site takes a normal pull request (`demo publish`). Posting anywhere else is the owner's step unless `.claude/routines/routines.config.md` grants it: file it as an owner need, with the file path and `post.md`.
