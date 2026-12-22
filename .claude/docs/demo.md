# Demo videos and stills: the demo layer

The demo layer (`layers/demo/`) records product demo videos and stills from a spec: a directory-review video of the MCP server running in ChatGPT, a walkthrough of the app's own pages, a 9:16 clip for Shorts, a sharp screenshot in light and dark. It is tooling only. It adds no pages, routes or Worker code. `demo publish` puts a finished file in the app's own `public/media/`; nothing here uploads or posts anywhere.

> **Load this when:** making or changing a demo video or a product still, filling `mcp/listing.json › demoRecordingUrl`, or touching `layers/demo/`.
> Canonical index: [AGENTS.md](../../AGENTS.md). Command: `/demo-video`. Launch films with motion graphics: [films.md](films.md).

---

## Two ways to record

| Mode | Who drives | What records | Use it for |
| --- | --- | --- | --- |
| `browser` | Playwright, from the spec's steps | Chromium's screencast, frame by frame at device-pixel size | The app's own pages: walkthroughs, marketing clips, App Store-style clips of the web app |
| `screen` | An agent in Claude in Chrome, or a person | ffmpeg recording the macOS display, cut to the browser window | Third-party chat UIs (ChatGPT, Claude) running the app's MCP server |

ChatGPT and Claude are recorded in screen mode on purpose. Scripting chatgpt.com from Playwright means fighting its bot checks, and OpenAI's terms forbid getting around "protective measures". Driving the user's own signed-in Chrome through Claude in Chrome, while the screen is recorded, is ordinary use of the product. The 1Password autofill tools handle the app's sign-in there, so no agent ever types a password.

## Commands

Run from the app's root:

```bash
bun layers/demo/scripts/demo.ts check demos/landing.json     # validate, print the shot list
bun layers/demo/scripts/demo.ts record demos/landing.json    # browser mode: drive, record, render
bun layers/demo/scripts/demo.ts review chatgpt               # write demos/chatgpt-review.json from mcp/listing.json
bun layers/demo/scripts/demo.ts screen demos/chatgpt-review.json   # screen mode: start recording
bun layers/demo/scripts/demo.ts mark 3                       # stamp step 3 as it happens
bun layers/demo/scripts/demo.ts stop                         # finish and render
bun layers/demo/scripts/demo.ts render .demo/landing/<run> --preset vertical --gif
bun layers/demo/scripts/demo.ts render .demo/landing/<run> --narration demos/audio/landing.m4a
bun layers/demo/scripts/demo.ts publish .demo/landing/<run> --name plan-week --alt "…" --preset landscape
bun layers/demo/scripts/demo.ts login ~/.demo-profiles/app https://app.example.com --chrome
```

Each run goes to `.demo/<spec>/<timestamp>/` (gitignored). The files to watch and upload are in its `out/`.

## The spec

One JSON file per video, in the app's `demos/`. The schema, with every default, is `layers/demo/scripts/lib/spec.ts`; `layers/demo/examples/landing.json` is a worked example.

```json
{
  "title": "Sinew — plan a training week",
  "capture": "browser",
  "baseUrl": "http://localhost:3000",
  "auth": { "kind": "dev", "email": "demo@example.com" },
  "viewport": "wide",
  "intro": { "title": "Sinew", "subtitle": "Plan a week in a minute" },
  "presets": ["landscape", "vertical"],
  "steps": [
    { "goto": "/training", "caption": "This week's plan", "holdMs": 1500 },
    { "click": "role=button[name='Add session']", "caption": "Add a session" },
    { "type": { "into": "role=textbox[name='Name']", "text": "Tempo run" } },
    { "press": "Enter" },
    { "waitFor": "text=Tempo run" },
    { "scroll": { "by": 600 } }
  ]
}
```

- **Steps**: `goto`, `click`, `hover`, `type`, `press`, `waitFor`, `scroll`, `pause`, `shot`, `chat`, or none (a caption beat). Selectors are Playwright's (`role=…`, `text=…`, CSS). Each step can take `caption`, `captionMs`, `holdMs` and `do` (screen mode: what the driver does, in words).
- **Captions** run from their step to the next caption. Keep each to 84 characters (two lines of ~42); `check` warns past that.
- **Viewports**: `wide` (1600×900, the default), `desktop`, `laptop`, `mobile` (393×852), `tablet`, or `{ width, height }`. `scale` 2 by default, so text stays sharp after scaling. Record vertical clips with `mobile`; cropping a desktop frame to 9:16 loses the UI.
- **Sign-in** (`auth`), browser mode:
  - `dev`: the local dev server's `POST /api/auth/dev`, or the app's own shortcut at `path`. Local only.
  - `storageState`: a saved Playwright session file.
  - `profile`: a browser profile a person signed in to once with `demo login`. Agents never type passwords into a production sign-in form, so a production run needs this or a seeded demo account behind `dev`.

## Camera, frame, stills and sound

All four are off unless the spec asks for them, and a spec without them renders as it always did.

```json
{
  "camera": {},
  "frame": { "background": "ground" },
  "narration": "demos/audio/plan-week.m4a",
  "music": { "file": "demos/audio/bed.mp3", "gainDb": -16 },
  "steps": [
    { "goto": "/training" },
    { "shot": { "name": "week", "dark": true } },
    { "click": "role=button[name='Add session']", "zoom": 2.2 },
    { "click": "role=button[name='Save']", "zoom": false }
  ]
}
```

- **`camera`** (browser mode) zooms toward clicks, typing and chat messages. Recording writes each target's box to `timeline.json`, so settings can change and `demo render` applies them again (edit the run's `spec.json`). Defaults: `scale` 1.8, `inMs` 850, landing on the click, `holdMs` 1200, `outMs` 1000. Clicks too close together to leave and come back stay in one zoom. The camera pulls back when the page scrolls or another page opens, and a target too big to zoom to keeps it wide. `zoom` on a step is a scale, or `false` to stay wide; a `hover` zooms only with a scale. The picture moves, the clock never does.
- **`frame`** draws the recording inset on the brand background (`BRAND_OG_COLORS`) with rounded corners and a soft shadow: `inset`, `radius`, `shadow`, `background` (`ground`, `mark`, `ink`, `muted`). Captions stay full size on top. `app-preview` ignores it, because Apple allows only the app itself.
- **`shot`** steps (browser mode) save a still of the page, or of one element with `selector`, at the spec's `scale` and without the drawn cursor: `out/<name>.webp`, plus `out/<name>.dark.webp` with `dark`. The PNG masters are in `stills/`. While a shot is taken the video holds its picture, about half a second, or two with `dark`, so put shots where the page is at rest. A spec with shots and no captions, cards or `presets` is stills only: it films nothing and needs no ffmpeg. A selector crops exactly to its element, so choose one with padding of its own.
- **`narration`** is a file a person recorded; it starts at the video's first frame, intro card included. **There is no synthetic voice, and none may be passed off as narration** (owner's decision, 2026-12-21). Record first, then narrate while watching the result, and render again with `--narration`. A narration longer than the video is an error: nothing is cut or sped up to fit.
- **`music`** ducks under the narration, and fades out if it is longer than the video. Use only tracks the app has the right to use. The mix is normalised to about -14 LUFS.
- To record a dev server, start it with `NUXT_DEVTOOLS=false`. The recorder hides Nuxt's warnings badge itself.

`camera.ts` is a pure function from time to a rectangle, and the ffmpeg filter is generated from the same numbers. It uses `perspective`, which samples at a fraction of a pixel: on a test target it wobbled 0.02 px between frames, against 1.1 px for `zoompan`.

## Publishing to the site

```bash
bun layers/demo/scripts/demo.ts publish .demo/plan-week/<run> \
  --name plan-week --alt "A coach compares three candidate training weeks and picks one." --preset landscape
```

It copies one output into `public/media/` (`--preset <p>` for a video, with a WebP poster and the VTT; `--still <s>` for a still, with its dark version) and writes the entry in the root `media.json` as a `capture`, with the spec and the day it was recorded. Other entries are left alone. `--poster-at <seconds>` picks the poster frame. The spec has to be a file in the app, so the capture can be made again.

Limits: 500 KB an image, 8 MB a video. It lowers quality to fit, and fails rather than go below what still looks right. Longer videos belong on YouTube.

Then open a pull request with the files, as for any other change.

## Presets

`layers/demo/scripts/lib/presets.ts` holds each platform's frame and limits. Render checks every file against its preset and exits non-zero on a problem.

| Preset | Frame | Fit | Limits | Captions |
| --- | --- | --- | --- | --- |
| `review` | 1920×1080 | pad | none | burned in |
| `landscape` | 1920×1080 | pad | 140 s, 512 MB (X) | burned in |
| `square` | 1080×1080 | blurred fill | 140 s | burned in |
| `vertical` | 1080×1920 | blurred fill | 180 s (Shorts) | burned in |
| `app-preview` | 886×1920 | crop | 15–30 s, 500 MB | files only |

Every output is H.264 High, yuv420p, 30 fps, with the moov atom first. Every run also writes `captions.srt` and `captions.vtt` (shifted for the intro card), `transcript.md` (the text alternative for a video with no audio), `poster.png` and `report.json`. Add `--gif` for a 12-second, 800-pixel GIF. Captions and cards are drawn as images with satori, like the share cards, because Homebrew's ffmpeg has no `subtitles` or `drawtext` filter.

## The ChatGPT review video

ChatGPT's plugin review needs `review.demo_recording_url` for any plugin with an MCP connection: a public link, with no login, to a video of the test cases running. Reviewers then re-run all five positive and three negative cases themselves.

1. **Write the spec.** Run `demo review chatgpt`. It writes `demos/<ui>-review.json` (here `chatgpt`) from `mcp/listing.json`: an opening beat, the sign-in beat, then every positive and every negative test case, in the listing's own words.
2. **Get the browser ready.** In Claude in Chrome, open chatgpt.com, already signed in as the owner, with the app added (developer mode or the draft plugin). Size the window to about 1600×1000 and close other tabs. If the app is not yet connected as the review account, connect it now: `request_credentials` for the item named in the task (for example "Sinew ChatGPT reviewer"), then `autofill_credential` on the sign-in page.
3. **Start recording:** `demo screen demos/chatgpt-review.json`. It records the main display and cuts to Chrome's front window. Use `--app` for another browser and `--display` for another screen. The cut is a rectangle of the screen, so it shows whatever window is on top there. Start and every mark bring the browser forward and check two things: that no other app is in front of it, and that its visible tab is on the spec's `baseUrl` site (`demo review` sets chatgpt.com or claude.ai). Claude in Chrome drives a tab in its own group, which need not be the tab on screen: before starting, have the person click that tab, or drag it into a window of its own. If another app keeps coming back over the browser (the terminal or Claude app running the agent), hide that app (⌘H) or move it to another desktop. Start refuses while either check fails, and `demo stop` will not render a run in which any mark failed one.
4. **For each step,** run `demo mark <n>` first, then do it in Claude in Chrome: type the prompt, send it, and wait for the whole reply and any widget. Expand the tool call so the tool name shows. Hold two seconds.
5. **Stop:** `demo stop`. It renders `out/review.mp4` with a caption per test case.
6. **Watch the whole file.** Check that every expected tool ran, no secret is on screen and the captions match what happened. Then hand the file to the owner. Hosting it and submitting the form are his steps.

Reviewers also run on mobile. A video recorded only on desktop may be flagged (a third party's report; OpenAI's docs do not say so). The ChatGPT phone apps cannot be driven by an agent, so a mobile segment is a person's recording.

Claude's directory takes no video. An MCP App there needs 3–5 PNG screenshots, at least 1000 px wide, cropped to the response. Take them from the same run's frames.

## Honesty and accessibility

Each rule below is what keeps a demo usable in review and in ads.

- **Real footage, real time.** Render never changes speed or cuts time. If a clip ever needs a wait shortened, label it on screen ("sped up"). The FTC treats a demo that hides normal-use performance as deceptive, and ChatGPT rejects trial or demo plugins.
- **The closing card says what the video is.** It reads "A screen recording of the live product, in real time. Captions were added afterwards.", and names zooms, narration and music when the video has them. The spec's `disclosure` replaces it; if that does not mention a narration the video has, render adds the sentence. It is also written into the file's `comment` metadata.
- **AI-written captions on real footage need no AI label.** YouTube exempts captions and scripts, and the EU AI Act's Article 50 covers synthetic or manipulated content, not authentic footage. **A synthetic voiceover does need a label.** OpenAI's TTS terms require one, and Meta may require "AI info". The layer takes only a person's recording, so it never needs one.
- **App Store previews may show only the app itself.** No device frames, no hands. Overlays and narration are allowed.
- **Accessibility.** Captions are burned in for muted feeds and shipped as SRT and VTT for players that take a file, and `transcript.md` is the text alternative. The caption files hold the on-screen captions, not a narration's words: when the narration says more than the captions do, write the captions to match it before publishing. Caption boxes are light text on a near-opaque dark box, well over 4.5:1. Nothing flashes more than three times a second: the click ring is a single pulse.
- **Demo data only.** Use a seeded or review account, with no real person's data, notifications or other tabs on screen.
- **What an agent may publish** (owner's decision, 2026-12-21). Real captures may go on the app's own site through a normal pull request, with `demo publish`. Social posts, uploads (YouTube, X, LinkedIn) and store or directory submissions each need the owner's yes, or a grant for that routine in `.claude/routines/routines.config.md`.

## Requirements

- **ffmpeg** with libx264 on PATH: `brew install ffmpeg` on the Air and the mini. Homebrew's build has no libwebp, so Chromium encodes the WebPs. Playwright's bundled ffmpeg only encodes VP8, so it is not enough.
- **Chromium for Playwright**: `bun run playwright:install`, the same as the browser suites.
- **Screen mode only:** Screen Recording permission (System Settings › Privacy & Security) for the app that runs bun, granted once per machine by the owner. Also needed: Automation permission for `osascript` to read Chrome's window bounds, and a logged-in desktop session. The mini over SSH has no screen to record.
- No npm dependencies beyond the template's: Playwright, satori, resvg and zod are already there. HyperFrames is only for launch films ([films.md](films.md)).

## Checking a change

`layers/demo/test/demo.test.ts` covers the pure parts: spec validation, caption timing, the frame list, the camera path, the sound mix, `media.json` entries, presets and the review spec. Recording and rendering need a browser and ffmpeg, so they are not in `bun run ci`. After changing either, record `layers/demo/examples/landing.json` against `bun dev`, or a small spec against any public page, and watch the outputs.

Playwright 1.66 added `page.screencast` with AV1 MP4 output and built-in chapter cards and cursor overlays. The layer uses the CDP screencast instead, which works on the template's Playwright and gives frames at device-pixel size. Revisit this after the next Playwright bump.
