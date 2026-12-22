# Site media: stills and clips

Every picture and video the site shows is a file in `public/media/` with an entry in `media.json`. Two components render them by name, and `bun run media:check` fails the build on anything unlisted, undescribed or unsourced.

> **Load this when:** putting a screenshot, photograph, drawing or video on a page, or touching `media.json`, `modules/media.ts` or how MP4s are served.
> Canonical index: [AGENTS.md](../../AGENTS.md). Resizing and private uploads: [images.md](images.md). Recording clips: [demo.md](demo.md).

---

## Adding one

1. Put the file in `public/media/`: 500 KB at most for an image, 8 MB for a video. Longer videos go to YouTube.
2. Add an entry to `media.json`. The shape is `shared/utils/media-manifest.ts`.
3. Render it by name, and run `bun run media:check`.

```json
{
  "generated": "none",
  "assets": {
    "plan-week": {
      "kind": "capture",
      "type": "video",
      "src": "/media/plan-week.mp4",
      "poster": "/media/plan-week.poster.webp",
      "captions": "/media/plan-week.vtt",
      "width": 1920,
      "height": 1080,
      "alt": "A coach compares three candidate training weeks and picks one.",
      "source": { "spec": "demos/plan-week.json", "recordedAt": "2026-12-21" }
    }
  }
}
```

An image has no `poster` or `captions`, and may add `dark`: the same shot in dark mode, at the same size. `alt` says what the picture shows, for someone who cannot see it.

`source` says where it came from, by `kind`:

| `kind` | Required in `source` | |
| --- | --- | --- |
| `capture` | `spec`, `recordedAt` | The real product, recorded from a demo spec |
| `photo` | `by`, `takenAt` | Add `consent` when a person is recognisable; the check cannot tell, so look |
| `drawn` | `from` | The code that draws it |
| `generated` | `use`, `model`, `prompt`, `createdAt`, `reviewedBy` | Made by a model. `use` is `illustration` or `b-roll` |

`generated` at the top is the app's policy: `none`, `illustration`, or `b-roll` (which includes `illustration`). Raising it is the owner's decision. Generated media never shows people, product screens, data, results or logos.

`media.json` belongs to the app (`app-owned.json`), so a template sync leaves it alone. No `media.json` means no media.

## Location data

A photograph can carry the coordinates of the house it was taken in. The check fails on GPS data in EXIF or XMP, and on the location atom phones write into videos. Strip it **before the first commit**: after a push it is in git history even if the file is replaced.

## On a page

```vue
<MediaImage name="plan-week-still" />
<MediaVideo name="plan-week" />
<MediaVideo name="plan-week" loop />
```

- Names are typed from `media.json`, so an unknown one fails `bun run typecheck`.
- `<MediaImage>` serves the file as it is, with a plain `<img>`, so it needs neither `@nuxt/image` nor Image Transformations on the zone. Save the file at twice the width it renders. Add `eager` for an image visible without scrolling. With a `dark` variant, CSS picks the file, so nothing shifts when the colour mode changes.
- `<MediaVideo>` shows its poster and the browser's player. The video downloads when someone presses play.
- `loop` is for a short silent clip. It plays while on screen and has a pause button. Under `prefers-reduced-motion` it stays on the poster until someone presses play.
- Only what a page renders reaches the browser. `source` (prompts, names, consent) stays in the repo, which may itself be public.

`/design-system` shows everything in `media.json` in dev.

## How MP4s are served

Workers static assets ignore `Range` and answer `200` with the whole file, and Safari can refuse to play that. So the build routes `/*.mp4` through the Worker, for every MP4 in `public/`, and `server/utils/video-ranges.ts` answers with the slice (`206`, or `416` past the end). Every other asset still skips the Worker.

`modules/media.ts` does both halves at build time: `assets.run_worker_first` in the generated `.output/server/wrangler.json`, and a wrapper around Nitro's entry. It cannot be server middleware, because Nitro's entry answers static files before any middleware runs. To check a build:

```bash
bun run build && bunx wrangler --cwd .output dev --port 8917
curl -s -D- -o /dev/null -r 0-1 http://localhost:8917/media/<name>.mp4   # 206, Content-Range: bytes 0-1/<size>
```

`bun dev` does not go through any of this.
