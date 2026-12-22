// The demo layer's pure halves: spec validation, caption timing, the frame
// list, presets and the review spec built from mcp/listing.json. Recording and
// rendering need a browser and ffmpeg, so `demo record` itself is the check
// for those (.claude/docs/demo.md › Checking a change).

import { describe, expect, it } from 'vitest'

import { checkNarration, disclosureOf, mixFilter } from '../scripts/lib/audio'
import { cameraAt, cameraFilter, cameraPath, type CameraPath } from '../scripts/lib/camera'
import { ffconcatOf } from '../scripts/lib/frames'
import { reviewSpec } from '../scripts/lib/listing-spec'
import { parseManifest, upsert, type CaptureEntry } from '../scripts/lib/manifest'
import { checkAgainst, fitFilter, frameRect, PRESETS, presetOf } from '../scripts/lib/presets'
import { describeStep, parseSpec, viewportOf } from '../scripts/lib/spec'
import {
  cropPixels,
  cuesOf,
  MIN_CUE_SECONDS,
  shiftCues,
  toSrt,
  toVtt,
  type Timeline,
  type TimelineEvent,
} from '../scripts/lib/timeline'

const minimal = {
  title: 'Tour',
  baseUrl: 'http://localhost:3000',
  steps: [{ goto: '/', caption: 'Home' }],
}

describe('parseSpec', () => {
  it('fills defaults', () => {
    const spec = parseSpec(minimal)
    expect(spec.capture).toBe('browser')
    expect(spec.presets).toEqual(['review'])
    expect(viewportOf(spec)).toEqual({ width: 1600, height: 900 })
  })

  it('names the field that is wrong', () => {
    expect(() => parseSpec({ ...minimal, steps: [{ click: '' }] })).toThrow(/steps\.0/)
    expect(() => parseSpec({ ...minimal, surprise: true })).toThrow(/Invalid demo spec/)
  })

  it('needs a baseUrl for relative paths and a chatUi for chat steps in browser mode', () => {
    expect(() => parseSpec({ title: 'x', steps: [{ goto: '/' }] })).toThrow(/baseUrl/)
    expect(() => parseSpec({ ...minimal, steps: [{ chat: { prompt: 'hi' } }] })).toThrow(/chatUi/)
    expect(
      parseSpec({ title: 'x', capture: 'screen', steps: [{ chat: { prompt: 'hi' } }] }).steps,
    ).toHaveLength(1)
  })

  it("signs in at the template's dev shortcut unless the spec names the app's own", () => {
    const auth = { kind: 'dev', email: 'demo@example.com' }
    expect(parseSpec({ ...minimal, auth }).auth).toMatchObject({ path: '/api/auth/dev' })
    const own = { ...auth, path: '/api/auth/dev-login' }
    expect(parseSpec({ ...minimal, auth: own }).auth).toMatchObject({ path: own.path })
  })

  it('describes each step for the shot list', () => {
    expect(describeStep({ chat: { prompt: 'Plan my week', tools: ['get_plan'] } })).toBe(
      'Send "Plan my week" and wait for the full reply (expect get_plan)',
    )
    expect(describeStep({ do: 'Open settings', caption: 'x' })).toBe('Open settings')
  })
})

describe('captions', () => {
  const timeline: Timeline = {
    title: 'T',
    capture: 'browser',
    duration: 10,
    events: [
      { t: 0.2, caption: 'One' },
      { t: 0.5, step: 2 },
      { t: 1, caption: 'Two' },
      { t: 6, caption: 'Three', captionMs: 2000 },
    ],
  }

  it('runs each caption to the next and keeps a short one up long enough to read', () => {
    const cues = cuesOf(timeline)
    expect(cues.map((c) => c.text)).toEqual(['One', 'Two', 'Three'])
    expect(cues[0]!.end).toBeCloseTo(0.9)
    expect(cues[1]!.end).toBeCloseTo(5.9)
    expect(cues[2]!.end).toBeCloseTo(8)
    const late = cuesOf({
      ...timeline,
      events: [
        { t: 0, caption: 'A' },
        { t: 5, caption: 'B', captionMs: 100 },
      ],
    })
    expect(late[1]!.end - late[1]!.start).toBeCloseTo(MIN_CUE_SECONDS)
  })

  it('writes SRT and WebVTT clocks', () => {
    const cues = shiftCues(cuesOf(timeline), 2.5)
    expect(toSrt(cues)).toContain('1\n00:00:02,700 --> 00:00:03,400\nOne\n')
    expect(toVtt(cues).startsWith('WEBVTT\n')).toBe(true)
    expect(toVtt(cues)).toContain('00:00:08,500'.replace(',', '.'))
  })

  it('maps a window in points onto a Retina capture', () => {
    const crop = {
      window: { x: 100, y: 50, width: 1200, height: 800 },
      desktop: { x: 0, y: 0, width: 1470, height: 956 },
    }
    expect(cropPixels(crop, 2940, 1912)).toEqual({ x: 200, y: 100, width: 2400, height: 1600 })
    expect(cropPixels({ ...crop, window: { ...crop.window, width: 1500 } }, 2940, 1912).width).toBe(
      2740,
    )
  })
})

describe('ffconcatOf', () => {
  it('holds each frame until the next and the first from zero', () => {
    const script = ffconcatOf(
      [
        { file: 'a.jpg', t: 0.3 },
        { file: 'b.jpg', t: 1 },
      ],
      2.5,
    )
    expect(script.split('\n')).toEqual([
      'ffconcat version 1.0',
      "file 'a.jpg'",
      'duration 1.0000',
      "file 'b.jpg'",
      'duration 1.5000',
      "file 'b.jpg'",
      '',
    ])
    expect(() => ffconcatOf([], 1)).toThrow(/No frames/)
  })
})

describe('presets', () => {
  it('fits every preset to its frame', () => {
    for (const preset of Object.values(PRESETS)) {
      expect(fitFilter(preset, '#ffffff')).toContain(`${preset.width}`)
      expect((preset.width % 2) + (preset.height % 2)).toBe(0)
    }
    expect(() => presetOf('tiktok-8k')).toThrow(/Known:/)
  })

  it('reports what a platform would refuse', () => {
    const appPreview = presetOf('app-preview')
    const probe = { width: 886, height: 1920, seconds: 42, bytes: 1e6, codec: 'h264', audio: true }
    expect(checkAgainst(appPreview, probe)).toEqual(['42.0 s is over the 30 s limit'])
    expect(checkAgainst(appPreview, { ...probe, seconds: 20 })).toEqual([])
    expect(checkAgainst(presetOf('review'), { ...probe, codec: 'av1' })).toHaveLength(2)
  })
})

describe('reviewSpec', () => {
  const listing = {
    url: 'https://mcp.example.com/mcp',
    reviewAccount: 'review@example.com, password sign-in',
    testCases: {
      positive: [1, 2, 3, 4, 5].map((n) => ({
        description: `Case ${n}`,
        prompt: `Prompt ${n}`,
        tools: [`tool_${n}`],
        expected: `Result ${n}`,
      })),
      negative: [1, 2, 3].map((n) => ({ description: `Off topic ${n}`, prompt: `Weather ${n}?` })),
    },
  }

  it('shows every positive case, then every negative, in order, as a valid screen spec', () => {
    const spec = parseSpec(reviewSpec({ appName: 'Sinew', listing }))
    expect(spec.capture).toBe('screen')
    expect(spec.baseUrl).toBe('https://chatgpt.com/')
    const chats = spec.steps.filter((step) => 'chat' in step)
    expect(chats).toHaveLength(8)
    expect(chats[7]).toMatchObject({ caption: 'Should not act 3 of 3: Off topic 3' })
    expect(chats[0]).toMatchObject({
      caption: 'Test 1 of 5: Case 1',
      chat: { prompt: 'Prompt 1', tools: ['tool_1'] },
    })
    expect(spec.intro?.subtitle).toContain('mcp.example.com')
  })

  it('refuses a listing with no test cases', () => {
    expect(() =>
      reviewSpec({ appName: 'X', listing: { ...listing, testCases: { positive: [] } } }),
    ).toThrow(/positive/)
  })
})

describe('camera', () => {
  const viewport = { width: 1600, height: 900 }
  const settings = { scale: 1.8, inMs: 850, outMs: 1000, holdMs: 1200 }
  const button = (x: number, y: number) => ({ x: x - 50, y: y - 20, width: 100, height: 40 })
  const click = (at: number, x: number, y: number, zoom?: number | false): TimelineEvent => ({
    t: at - 0.5,
    focus: { at, until: at, box: button(x, y), ...(zoom === undefined ? {} : { zoom }) },
  })
  const run = (events: TimelineEvent[], duration = 20): Timeline => ({
    title: 'T',
    capture: 'browser',
    duration,
    viewport,
    events,
  })
  const scaleAt = (path: CameraPath, t: number) => 1600 / cameraAt(path, t).width
  const ticks = Array.from({ length: 1201 }, (_, i) => i / 60)

  it('starts wide, lands on the click, holds, and is wide again', () => {
    const path = cameraPath(run([click(5, 800, 450)]), settings)
    expect(cameraAt(path, 4.1)).toEqual({ x: 0, y: 0, ...viewport })
    expect(scaleAt(path, 5)).toBeCloseTo(1.8, 1)
    const landed = cameraAt(path, 6)
    expect(landed.x + landed.width / 2).toBeCloseTo(800, 0)
    expect(landed.y + landed.height / 2).toBeCloseTo(450, 0)
    expect(scaleAt(path, 7.3)).toBeCloseTo(1, 1)
  })

  it('never leaves the frame or jumps, even when moves interrupt each other', () => {
    const path = cameraPath(
      run([
        click(1, 20, 20),
        click(1.3, 1580, 880),
        { t: 1.6, wide: true },
        click(4, 1590, 10),
        click(8, 10, 890, 3),
      ]),
      settings,
    )
    let last = cameraAt(path, 0)
    for (const t of ticks) {
      const rect = cameraAt(path, t)
      expect(rect.x).toBeGreaterThanOrEqual(0)
      expect(rect.y).toBeGreaterThanOrEqual(0)
      expect(rect.x + rect.width).toBeLessThanOrEqual(1600.001)
      expect(rect.y + rect.height).toBeLessThanOrEqual(900.001)
      expect(rect.width / rect.height).toBeCloseTo(16 / 9)
      expect(Math.abs(rect.x - last.x)).toBeLessThan(80)
      last = rect
    }
  })

  it('stays in between nearby clicks and leaves between distant ones', () => {
    const lowest = (path: CameraPath, from: number, to: number) =>
      Math.min(...ticks.filter((t) => t >= from && t <= to).map((t) => scaleAt(path, t)))
    const near = cameraPath(run([click(3, 400, 300), click(5.5, 1200, 700)]), settings)
    expect(lowest(near, 3, 5.5)).toBeGreaterThan(1.7)
    const far = cameraPath(run([click(3, 400, 300), click(9, 1200, 700)]), settings)
    expect(lowest(far, 3, 9)).toBeCloseTo(1, 1)
    // A target already well inside the picture does not move it.
    const inside = cameraPath(run([click(3, 800, 450), click(4.5, 900, 500)]), settings)
    expect(inside.moves).toHaveLength(2)
  })

  it('obeys a step zoom, and stays wide for a target that fills the page', () => {
    expect(scaleAt(cameraPath(run([click(5, 800, 450, 2.5)]), settings), 6)).toBeCloseTo(2.5, 1)
    expect(cameraPath(run([click(5, 800, 450, false)]), settings).moves).toEqual([])
    const page = { t: 1, focus: { at: 1, until: 1, box: { x: 0, y: 0, width: 1500, height: 800 } } }
    const path = cameraPath(run([page]), settings)
    expect(path.moves).toEqual([])
    expect(cameraFilter(path, 30)).toBe('')
  })

  it('pulls out before the end and when the page moves', () => {
    const end = cameraPath(run([click(5, 800, 450)], 6.5), settings)
    expect(scaleAt(end, 6.5)).toBeCloseTo(1, 1)
    const scrolled = cameraPath(run([click(5, 800, 450), { t: 5.4, wide: true }]), settings)
    expect(scrolled.moves[1]!.start).toBeCloseTo(5.4)
  })

  it('needs a run that recorded its targets', () => {
    expect(() =>
      cameraPath({ title: 'T', capture: 'browser', duration: 1, events: [] }, settings),
    ).toThrow(/record it again/)
  })
})

describe('camera, frame, stills and sound in a spec', () => {
  it('are absent unless asked for, and take defaults from an empty block', () => {
    const spec = parseSpec(minimal)
    for (const key of ['camera', 'frame', 'narration', 'music'])
      expect(spec).not.toHaveProperty(key)
    const on = parseSpec({ ...minimal, camera: {}, frame: {} })
    expect(on.camera).toEqual({ scale: 1.8, inMs: 850, outMs: 1000, holdMs: 1200 })
    expect(on.frame).toMatchObject({ inset: 0.06, background: 'ground' })
  })

  it('renders no video for a spec that is only stills', () => {
    const shots = [{ goto: '/' }, { shot: { name: 'home', dark: true } }]
    expect(parseSpec({ ...minimal, steps: shots }).presets).toEqual([])
    expect(parseSpec({ ...minimal, steps: [...minimal.steps, ...shots] }).presets).toEqual([
      'review',
    ])
    expect(() => parseSpec({ ...minimal, presets: [] })).toThrow(/presets/)
    expect(() => parseSpec({ ...minimal, steps: [...shots, shots[1]] })).toThrow(/same name/)
    expect(() => parseSpec({ title: 'x', capture: 'screen', steps: [shots[1]] })).toThrow(/browser/)
    expect(() => parseSpec({ ...minimal, steps: [{ shot: { name: '../x' } }] })).toThrow(/steps\.0/)
  })

  it('takes zoom only where there is something to zoom to', () => {
    expect(() => parseSpec({ ...minimal, steps: [{ click: 'a', zoom: false }] })).not.toThrow()
    expect(() => parseSpec({ ...minimal, steps: [{ goto: '/', zoom: 2 }] })).toThrow(/Invalid/)
  })

  it('centres the framed recording and keeps its shape', () => {
    for (const preset of Object.values(PRESETS)) {
      const box = frameRect(preset, 0.06, { width: 1600, height: 900 })
      expect(Math.abs(box.x * 2 + box.width - preset.width)).toBeLessThanOrEqual(2)
      expect(Math.abs(box.y * 2 + box.height - preset.height)).toBeLessThanOrEqual(2)
      expect(box.width / box.height).toBeCloseTo(16 / 9, 1)
    }
  })

  it('says everything that was added', () => {
    expect(disclosureOf(parseSpec(minimal))).toBe(
      'A screen recording of the live product, in real time. Captions were added afterwards.',
    )
    const spec = parseSpec({ ...minimal, camera: {}, narration: 'a.m4a', music: { file: 'b.mp3' } })
    expect(disclosureOf(spec)).toContain('Captions, zooms, narration and music were added')
    expect(disclosureOf({ ...spec, disclosure: 'Real app.' })).toBe(
      'Real app. Narration was added afterwards.',
    )
  })

  it('refuses a narration that does not fit and ducks music under one that does', () => {
    expect(() => checkNarration(31, 30)).toThrow(/31\.0 s.*30\.0 s/)
    expect(() => checkNarration(30, 30)).not.toThrow()
    const both = mixFilter({ narration: true, music: { gainDb: -16, seconds: 90 }, total: 30 })
    expect(both).toContain('sidechaincompress')
    expect(both).toContain('afade=t=out:st=28.500')
    expect(both).not.toContain('atempo')
    expect(mixFilter({ narration: true, total: 30 })).not.toContain('sidechain')
  })
})

describe('media.json', () => {
  const entry: CaptureEntry = {
    kind: 'capture',
    type: 'image',
    src: '/media/home.webp',
    width: 3200,
    height: 1800,
    alt: 'The home page.',
    source: { spec: 'demos/home.json', recordedAt: '2026-12-21' },
  }

  it('keeps other entries and the policy, and lists files nothing uses any more', () => {
    const photo = { kind: 'photo', src: '/media/x.webp' }
    const before = parseManifest(
      JSON.stringify({
        generated: 'illustration',
        assets: { photo, home: { ...entry, dark: '/media/home.dark.webp' } },
      }),
    )
    const { manifest, stale } = upsert(before, 'home', entry)
    expect(manifest).toEqual({ generated: 'illustration', assets: { photo, home: entry } })
    expect(stale).toEqual(['/media/home.dark.webp'])
    expect(() => upsert(before, 'photo', entry)).toThrow(/not a capture/)
    expect(() => parseManifest('{}')).toThrow(/assets/)
  })
})
