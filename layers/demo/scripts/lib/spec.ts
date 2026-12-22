// A demo spec: one JSON file in the app's `demos/` that says what to show, in
// what order, with which captions. The same file drives both capture modes:
//
//   browser  Playwright drives Chromium through the steps and records it frame
//            by frame (record-browser.ts). For the app's own pages.
//   screen   The screen is recorded while someone else drives: an agent in
//            Claude in Chrome, or a person. The steps are the shot list, and
//            `demo mark <n>` stamps each one as it happens (record-screen.ts).
//            For third-party chat UIs where the app runs as an MCP server.
//
// Pure: no fs, so the workerd test pool can import it.

import { z } from 'zod'

export const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  laptop: { width: 1280, height: 800 },
  // 16:9 so a review or YouTube master needs no padding.
  wide: { width: 1600, height: 900 },
  // iPhone 15/16 Pro class, CSS pixels. Recorded at 3x this is 1179x2556.
  mobile: { width: 393, height: 852 },
  tablet: { width: 820, height: 1180 },
} as const

const selector = z.string().min(1)

/** File-safe names for stills and published media: `plan-week`. */
export const ASSET_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

// Every step may carry a caption, shown from the moment the step starts until
// the next caption (or `captionMs`). A step with only a caption is a title beat.
const base = {
  caption: z.string().max(140).optional(),
  captionMs: z.number().int().positive().optional(),
  // Pause after the step, so a viewer can read what changed.
  holdMs: z.number().int().nonnegative().optional(),
  // Screen mode: what the driver does for this step, in words.
  do: z.string().optional(),
}

// Steps the camera can go to: a scale for this step, or false to stay wide.
// Clicks, typing and chat zoom on their own; a hover only when it says a scale.
const aimed = {
  ...base,
  zoom: z.union([z.literal(false), z.number().min(1).max(4)]).optional(),
}

export const StepSchema = z.union([
  z.object({ ...base, goto: z.string().min(1) }).strict(),
  z.object({ ...aimed, click: selector }).strict(),
  z.object({ ...aimed, hover: selector }).strict(),
  z
    .object({
      ...aimed,
      type: z.object({ into: selector, text: z.string(), clear: z.boolean().optional() }).strict(),
    })
    .strict(),
  z.object({ ...base, press: z.string().min(1) }).strict(),
  z
    .object({
      ...base,
      waitFor: z.union([
        selector,
        z
          .object({
            selector,
            state: z.enum(['visible', 'hidden']).optional(),
            timeoutMs: z.number().int().positive().optional(),
          })
          .strict(),
      ]),
    })
    .strict(),
  z
    .object({
      ...base,
      scroll: z.union([
        z.object({ by: z.number().int() }).strict(),
        z.object({ to: selector }).strict(),
      ]),
    })
    .strict(),
  z.object({ ...base, pause: z.number().int().positive() }).strict(),
  // A 2x still of the page, or of one element, without the drawn cursor. `dark`
  // takes the same moment in light and in dark mode. Browser mode only.
  z
    .object({
      ...base,
      shot: z
        .object({
          name: z.string().regex(ASSET_NAME, 'lowercase words joined by hyphens'),
          selector: selector.optional(),
          dark: z.boolean().optional(),
        })
        .strict(),
    })
    .strict(),
  // A message to a chat UI (ChatGPT, Claude) that has the app connected as an
  // MCP server. Browser mode types and sends it and waits for the reply; screen
  // mode lists it for the driver. `tools` and `expected` come from
  // mcp/listing.json and are shown to the driver, never typed.
  z
    .object({
      ...aimed,
      chat: z
        .object({
          prompt: z.string().min(1),
          tools: z.array(z.string()).optional(),
          expected: z.string().optional(),
        })
        .strict(),
    })
    .strict(),
  z.object({ ...base }).strict(),
])
export type Step = z.infer<typeof StepSchema>

// Where a chat step types, and how to tell the reply has finished. The
// defaults in record-browser.ts are best guesses at each UI's markup, which
// changes without notice: override them here when a run times out.
const ChatUiSchema = z
  .object({
    kind: z.enum(['chatgpt', 'claude', 'custom']),
    composer: selector.optional(),
    busy: selector.optional(),
    replyTimeoutMs: z.number().int().positive().optional(),
  })
  .strict()

const AuthSchema = z.discriminatedUnion('kind', [
  // Local dev only: the template's POST /api/auth/dev shortcut, or a fork's own at `path`.
  z
    .object({
      kind: z.literal('dev'),
      email: z.email(),
      name: z.string().optional(),
      path: z.string().startsWith('/').default('/api/auth/dev'),
    })
    .strict(),
  // A saved Playwright storage state (gitignored), made by `demo login`.
  z.object({ kind: z.literal('storageState'), path: z.string().min(1) }).strict(),
  // A persistent browser profile a person signed in to once with `demo login`.
  z
    .object({
      kind: z.literal('profile'),
      dir: z.string().min(1),
      channel: z.enum(['chromium', 'chrome']).optional(),
    })
    .strict(),
])

const CameraSchema = z
  .object({
    scale: z.number().min(1).max(4).default(1.8),
    inMs: z.number().int().min(200).default(850),
    outMs: z.number().int().min(200).default(1000),
    // How long to stay after the action, so its result can be seen.
    holdMs: z.number().int().nonnegative().default(1200),
  })
  .strict()
export type Camera = z.infer<typeof CameraSchema>

const FrameSchema = z
  .object({
    // Space around the recording, as a share of the video's short side.
    inset: z.number().min(0.01).max(0.25).default(0.06),
    // Corner radius in pixels of a 1080-pixel short side.
    radius: z.number().min(0).max(80).default(18),
    shadow: z.boolean().default(true),
    // Which brand color is behind it (BRAND_OG_COLORS).
    background: z.enum(['ground', 'mark', 'ink', 'muted']).default('ground'),
  })
  .strict()
export type FrameStyle = z.infer<typeof FrameSchema>

export const SpecSchema = z
  .object({
    title: z.string().min(1).max(120),
    capture: z.enum(['browser', 'screen']).default('browser'),
    // Browser mode: the origin relative `goto` paths resolve against.
    baseUrl: z.url().optional(),
    auth: AuthSchema.optional(),
    chatUi: ChatUiSchema.optional(),
    viewport: z
      .union([
        z.enum(Object.keys(VIEWPORTS) as [keyof typeof VIEWPORTS]),
        z.object({ width: z.number().int().min(320), height: z.number().int().min(320) }).strict(),
      ])
      .default('wide'),
    // Device pixels per CSS pixel. 2 keeps text sharp after any downscale.
    scale: z.number().min(1).max(3).default(2),
    colorScheme: z.enum(['light', 'dark']).default('light'),
    pace: z
      .object({
        typeDelayMs: z.number().int().nonnegative().default(45),
        stepPauseMs: z.number().int().nonnegative().default(700),
        mouseSteps: z.number().int().positive().default(24),
      })
      .strict()
      .default({ typeDelayMs: 45, stepPauseMs: 700, mouseSteps: 24 }),
    // Opening and closing cards, drawn at render time.
    intro: z
      .object({
        title: z.string(),
        subtitle: z.string().optional(),
        ms: z.number().int().positive().default(2500),
      })
      .strict()
      .optional(),
    outro: z
      .object({
        title: z.string(),
        subtitle: z.string().optional(),
        ms: z.number().int().positive().default(3000),
      })
      .strict()
      .optional(),
    // The honesty line on the closing card. Render fills in a default that says
    // what the video is (a recording of the live product) and what was added.
    disclosure: z.string().max(200).optional(),
    // Zoom toward clicks and typing, and draw the recording inset on the brand
    // background. Both are off unless the block is there; `{}` takes the defaults.
    camera: CameraSchema.optional(),
    frame: FrameSchema.optional(),
    // Sound, from the video's first frame. The narration is a file a person
    // recorded, never synthetic speech. Paths are from the app's root.
    narration: z.string().min(1).optional(),
    music: z
      .object({ file: z.string().min(1), gainDb: z.number().min(-60).max(0).default(-16) })
      .strict()
      .optional(),
    // Omitted: `review`, or none for a spec that is only stills (stillsOnly).
    presets: z.array(z.string()).optional(),
    steps: z.array(StepSchema).min(1),
  })
  .strict()
type Parsed = z.infer<typeof SpecSchema>
export type Spec = Omit<Parsed, 'presets'> & { presets: string[] }

/** Shots and nothing written for a viewer: no captions, no cards. */
function stillsOnly(spec: Parsed): boolean {
  return (
    spec.steps.some((step) => 'shot' in step) &&
    !spec.steps.some((step) => step.caption) &&
    !spec.intro &&
    !spec.outro
  )
}

export function parseSpec(input: unknown): Spec {
  const result = SpecSchema.safeParse(input)
  if (!result.success) {
    const lines = result.error.issues.map(
      (issue) => `  ${issue.path.join('.') || '(root)'}: ${issue.message}`,
    )
    throw new Error(`Invalid demo spec:\n${lines.join('\n')}`)
  }
  const spec = {
    ...result.data,
    presets: result.data.presets ?? (stillsOnly(result.data) ? [] : ['review']),
  }
  const shots = spec.steps.flatMap((step) => ('shot' in step ? [step.shot.name] : []))
  if (!spec.presets.length && !shots.length)
    throw new Error('Invalid demo spec:\n  presets: name one, or add a shot step')
  if (new Set(shots).size !== shots.length)
    throw new Error('Invalid demo spec:\n  steps: two shots have the same name')
  if (spec.capture === 'screen' && (shots.length || spec.camera))
    throw new Error(
      'Invalid demo spec:\n  capture: shots and the camera need browser mode, which knows the page',
    )
  if (spec.capture === 'browser') {
    const relative = spec.steps.some((step) => 'goto' in step && step.goto.startsWith('/'))
    if (relative && !spec.baseUrl)
      throw new Error('Invalid demo spec:\n  baseUrl: a relative goto needs baseUrl')
    if (spec.steps.some((step) => 'chat' in step) && !spec.chatUi)
      throw new Error('Invalid demo spec:\n  chatUi: chat steps in browser mode need chatUi')
  }
  return spec
}

export function viewportOf(spec: Spec): { width: number; height: number } {
  return typeof spec.viewport === 'string' ? VIEWPORTS[spec.viewport] : spec.viewport
}

/** What a step does, in one line: the shot list for screen mode and the log for browser mode. */
export function describeStep(step: Step): string {
  if (step.do) return step.do
  if ('goto' in step) return `Open ${step.goto}`
  if ('click' in step) return `Click ${step.click}`
  if ('hover' in step) return `Hover ${step.hover}`
  if ('type' in step) return `Type "${step.type.text}" into ${step.type.into}`
  if ('press' in step) return `Press ${step.press}`
  if ('waitFor' in step)
    return `Wait for ${typeof step.waitFor === 'string' ? step.waitFor : step.waitFor.selector}`
  if ('scroll' in step)
    return 'by' in step.scroll ? `Scroll ${step.scroll.by}px` : `Scroll to ${step.scroll.to}`
  if ('pause' in step) return `Pause ${step.pause} ms`
  if ('shot' in step)
    return `Still "${step.shot.name}" of ${step.shot.selector ?? 'the page'}${step.shot.dark ? ', light and dark' : ''}`
  if ('chat' in step) {
    const tools = step.chat.tools?.length ? ` (expect ${step.chat.tools.join(', ')})` : ''
    return `Send "${step.chat.prompt}" and wait for the full reply${tools}`
  }
  return 'Hold on the current screen'
}
