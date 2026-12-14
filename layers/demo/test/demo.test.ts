// The demo layer's pure halves: spec validation, caption timing, the frame
// list, presets and the review spec built from mcp/listing.json. Recording and
// rendering need a browser and ffmpeg, so `demo record` itself is the check
// for those (.claude/docs/demo.md › Checking a change).

import { describe, expect, it } from 'vitest'

import { ffconcatOf } from '../scripts/lib/frames'
import { reviewSpec } from '../scripts/lib/listing-spec'
import { checkAgainst, fitFilter, PRESETS, presetOf } from '../scripts/lib/presets'
import { describeStep, parseSpec, viewportOf } from '../scripts/lib/spec'
import {
  cropPixels,
  cuesOf,
  MIN_CUE_SECONDS,
  shiftCues,
  toSrt,
  toVtt,
  type Timeline,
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
