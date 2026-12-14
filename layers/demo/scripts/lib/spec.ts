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

export const StepSchema = z.union([
  z.object({ ...base, goto: z.string().min(1) }).strict(),
  z.object({ ...base, click: selector }).strict(),
  z.object({ ...base, hover: selector }).strict(),
  z
    .object({
      ...base,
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
  // A message to a chat UI (ChatGPT, Claude) that has the app connected as an
  // MCP server. Browser mode types and sends it and waits for the reply; screen
  // mode lists it for the driver. `tools` and `expected` come from
  // mcp/listing.json and are shown to the driver, never typed.
  z
    .object({
      ...base,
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
  // Local dev only: the template's POST /api/auth/dev shortcut.
  z.object({ kind: z.literal('dev'), email: z.email(), name: z.string().optional() }).strict(),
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
    presets: z.array(z.string()).min(1).default(['review']),
    steps: z.array(StepSchema).min(1),
  })
  .strict()
export type Spec = z.infer<typeof SpecSchema>

export function parseSpec(input: unknown): Spec {
  const result = SpecSchema.safeParse(input)
  if (!result.success) {
    const lines = result.error.issues.map(
      (issue) => `  ${issue.path.join('.') || '(root)'}: ${issue.message}`,
    )
    throw new Error(`Invalid demo spec:\n${lines.join('\n')}`)
  }
  const spec = result.data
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
  if ('chat' in step) {
    const tools = step.chat.tools?.length ? ` (expect ${step.chat.tools.join(', ')})` : ''
    return `Send "${step.chat.prompt}" and wait for the full reply${tools}`
  }
  return 'Hold on the current screen'
}
