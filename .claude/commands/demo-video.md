---
description: Record a product demo video or stills (directory review, walkthrough, social clip, site media) with the demo layer.
---

# Demo video

Make a demo video, or stills, of this app with `layers/demo/`. Read [`.claude/docs/demo.md`](../docs/demo.md) first: it has the modes, the spec format, the presets and the honesty rules.

$ARGUMENTS

## Usage

- `/demo-video review chatgpt`: the ChatGPT plugin-review video of `mcp/listing.json`'s test cases (or `review claude`)
- `/demo-video <spec>`: record an existing spec in `demos/`
- `/demo-video <what to show>`: write a new spec for it, then record it

## Instructions

1. **Check the tools.** Run `ffmpeg -version`. If it fails, stop and say that the machine needs `brew install ffmpeg` (a spec that is only stills does not need it). Check that `layers/demo/` exists. If it does not, this fork has not pulled the layer: run `bun run layers:pull demo`.
2. **Get or write the spec.**
   - For a review video, run `bun layers/demo/scripts/demo.ts review chatgpt`. If `mcp/listing.json` does not have five positive and three negative test cases, or its `reviewAccount` is empty, stop: the listing comes first (`/mcp-publish`).
   - For anything else, write `demos/<name>.json` (`layers/demo/examples/landing.json` shows the shape).
     - Keep it under 90 seconds for social, with the payoff in the first three seconds.
     - Show one idea per clip, with captions of 84 characters or fewer.
     - Use the `mobile` viewport for `vertical`.
     - Use only seeded or demo data.
     - For the site, add `"camera": {}` and `"frame": {}`, and a `shot` step with `"dark": true` on the screen that makes the claim.
     - Never generate a voice. `narration` is a file the owner recorded.
   - Run `bun layers/demo/scripts/demo.ts check <spec>` and fix what it reports.
3. **Record.**
   - Browser mode: `bun layers/demo/scripts/demo.ts record <spec>`. For a local run, start `bun dev` first and point `baseUrl` at it. Stop the server afterwards.
   - Screen mode: follow `.claude/docs/demo.md` › The ChatGPT review video step by step. Drive with Claude in Chrome. Let the 1Password autofill tools handle any sign-in, and never type a password. Run `demo mark <n>` before each step.
4. **Watch the output.** Pull frames from `out/*.mp4` with `ffmpeg -ss <t> -i <file> -frames:v 1 <png>` and look at them. Check:
   - every step happened, and every expected tool ran;
   - captions match the screen;
   - no secret, real person's data or notification is visible;
   - `report.json` lists no problems;
   - with a camera, each zoom lands on its target and the text in it is sharp;
   - stills show no cursor, dev overlay or half-changed color mode.

   Re-record rather than explain away a bad take.
5. **Hand back.** Give the paths of the files, their length and size, and what each is for.
   - **The app's own site:** real captures may go there without asking. Run `demo publish <run-dir> --name <asset> --alt "<what it shows>"` with `--preset` or `--still`, and open a pull request with the files.
   - **Anywhere else** (a social post, an upload, `demoRecordingUrl`, the App Store or a directory): only with the owner's yes, or a grant in `.claude/routines/routines.config.md`. Otherwise it is his step: file it as an owner need, with the file path.
