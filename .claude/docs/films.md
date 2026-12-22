# Launch films

A launch film is 15 to 40 seconds of motion graphics made from the app's real interface: large type, pieces of the screen that move and turn into each other, music cut to the beat. The demo layer builds them (`layers/demo/scripts/film.ts`) with HyperFrames, which renders HTML to MP4.

> **Load this when:** making a launch film, running `/launch-film`, or changing `layers/demo/scripts/film.ts` or its libraries.
> Canonical index: [AGENTS.md](../../AGENTS.md). Plain recordings and stills: [demo.md](demo.md). What to make and who may publish it: [content.md](content.md).

---

## A film or a clip?

A clip (`/demo-video`) records the product being used, in real time. A film tells a stranger why something new matters. Make a film only for something worth launching, at most one a month, and only after the page it points to has a still.

## Commands

Run from the app's root:

```bash
bun layers/demo/scripts/film.ts new compare-plans       # copy the starter film to films/compare-plans/
bun layers/demo/scripts/film.ts board compare-plans     # check the storyboard, print it as a table
bun layers/demo/scripts/film.ts capture compare-plans   # cut pieces out of the running app
bun layers/demo/scripts/film.ts draft compare-plans     # fast render of each format, then review
bun layers/demo/scripts/film.ts review compare-plans    # measure the last draft again
bun layers/demo/scripts/film.ts kit compare-plans       # the finished files; refuses without approval
```

`draft` and `review` take `--format landscape` or `--format vertical`. Work goes to `.demo/films/<name>/` (gitignored).

## A film's folder

`films/<name>/` is committed. The starter in `layers/demo/examples/film/` is a complete example.

| File | Holds |
| --- | --- |
| `brief.md` | The viewer, the one thing to remember, where each claim comes from, and three storylines |
| `film.json` | The storyboard: every shot's time, words, picture and cause, plus what to capture. The schema is `layers/demo/scripts/lib/film-spec.ts` |
| `scene.html` | Where things sit. `data-shot` puts a section on screen for the shots it names; `data-words`, `data-piece` and `data-mark` are filled in by the build |
| `scene.ts` | What moves when, with the moves in `layers/demo/scripts/lib/film-moves.ts` |
| `score.ts` | The music, played on the storyboard's cues with `layers/demo/scripts/lib/synth.ts` |
| `post.md` | The post that goes with it |

- **The storyboard is the only place with times and words.** `film.at('press')` in the scene, `at('press')` in the score and the reading-time check all read it, so moving a shot moves everything.
- **Numbers are read, never typed.** A capture step `{ "read": { "name": "total", "selector": "…" } }` takes the text from the page (`match` keeps part of it), and `{total}` in a shot's words shows it.
- **Pieces are screenshots** at four device pixels to one, so the camera can go in close. `marks` save where a part of a piece is, to underline or press; `h3::text` hugs the words instead of the element, and `h3::text(\d+)` the part a pattern finds. A `{ "viewport": "mobile" }` step switches the screen size, so the vertical cut can use the app's own phone layout.
- **Brand comes with the capture:** the page's own color and font tokens under their own names (`var(--ui-primary)`, `var(--font-sans)`), and the mark from `Logo.vue`.
- **Vertical is laid out again, never cropped.** Style it with `[data-format='vertical']` and place with `film.vertical`.

## Rules

`film board` and `film review` check the ones marked ✓. The rest need eyes.

- ✓ The first frame already says something: it is the thumbnail. The product or its result is on screen within three seconds.
- ✓ Every shot after the first has a cause. The pressed button becomes the next ground, a card becomes a column.
- ✓ A line stays up for a third of a second per word, plus half a second. One line at a time, at most seven words.
- ✓ Shots start on the beat. Nothing sits still for more than two seconds, unless a line is being read or it is the end card, which holds for 2.5 seconds or more.
- ✓ -14 LUFS, peaks at -1 dB or lower, no black gaps.
- A move takes 0.3 to 0.6 seconds and stops. Titles land and stay still.
- Interface text a viewer should read is at least 26 pixels high at 1080p.
- It makes sense with the sound off, and the words alone make sense without the pictures.
- One accent, the app's own. `DESIGN.md` wins: some apps forbid screenshots, and some forbid animating the mark.

**Signs of a generated film, all refused:** everything fading and sliding up, glow and particles, floating or pulsing loops, a slow creeping zoom, a prompt box typing as the opener, three feature cards in a row, redrawn or invented dashboards, a whoosh on every cut.

## Honesty

- Only the real interface, with seeded data. Nothing is redrawn, and no number, quote or result is invented.
- `disclosure` says what the film is, and goes into `transcript.md`. Say "demo data" in the post as well.
- No synthetic voice and no generated people. Generated b-roll follows the app's policy in [media.md](media.md) and is rarely worth it here.
- `score.ts` is original, so there is nothing to license. A bought track goes in `music` with a `license` saying what allows its use, and buying one is the owner's decision.

## Approval

The owner approves the storyboard and the draft. `approved` in `film.json` is the day they said yes; `film kit` refuses without it. **An agent never fills it in on its own judgement.** Any change to the words or shots after that needs a new yes.

The kit (`.demo/films/<name>/kit/out/`) holds `landscape.mp4`, `vertical.mp4`, `poster.png`, a silent `loop.mp4`, `captions.vtt`, `transcript.md` and `post.md`. To put the film on the app's own site, use the demo layer's publish command and open a pull request:

```bash
bun layers/demo/scripts/demo.ts publish .demo/films/compare-plans/kit --name compare-plans-film --alt "…" --preset landscape
```

Social posts and uploads need the owner's yes, or a grant in `.claude/routines/routines.config.md`.

## HyperFrames

- **Pinned to an exact version** in `package.json`. It is pre-1.0 and changes weekly. To upgrade, change the pin, run `film draft` on an existing film and compare the frames.
- **Kept to itself.** Every call goes through `hyperframesEnv()`: usage tracking, update checks, skill installs and automatic installs are off, and its settings stay in `.demo/hyperframes/`. No HeyGen account or key is used. Do not run its command directly, because then none of that applies.
- **Renders in Playwright's headless shell**, never the full Chromium, which is ten times slower and leaves a white strip along the bottom edge.
- **GSAP** comes inside the HyperFrames package, so a render downloads nothing. Its own "no charge" license allows this use.

A fork that takes this layer adds the package once: `bun add -d -E hyperframes@<the template's version>`. Recording needs ffmpeg and Chromium, as in [demo.md](demo.md) › Requirements.

## Checking a change

`layers/demo/test/film.test.ts` covers the storyboard rules, the measurements and the score. Capturing and rendering need a browser and ffmpeg, so they are not in `bun run ci`. After changing either, run `film new check`, then `capture` and `draft` against `bun dev:app`, look at the frames, and delete the folder.
