// Frame capture over the Chrome DevTools Protocol. Playwright's own
// `recordVideo` encodes VP8 at a fixed low bitrate and at CSS-pixel size, so
// small UI text smears; the screencast hands over every frame as a JPEG at the
// page's device-pixel size, and render encodes those once, to H.264.

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { Page } from '@playwright/test'

import type { Frame } from './frames'

export type Screencast = {
  /** Seconds since the epoch when capture started: the run's t = 0. */
  readonly origin: number
  /** Hold the current picture while a still changes the page; the clock keeps running. */
  pause: () => void
  resume: () => void
  stop: () => Promise<Frame[]>
}

export async function startScreencast(
  page: Page,
  dir: string,
  size: { width: number; height: number },
): Promise<Screencast> {
  mkdirSync(dir, { recursive: true })
  const cdp = await page.context().newCDPSession(page)
  const frames: Frame[] = []
  const origin = Date.now() / 1000
  let writing = Promise.resolve()
  let from = 0

  cdp.on('Page.screencastFrame', (event) => {
    const t = event.metadata.timestamp ?? Date.now() / 1000
    // Unacked, Chromium stops sending: the ack is the flow control.
    cdp.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => {})
    if (t < from) return
    const file = `f${String(frames.length).padStart(6, '0')}.jpg`
    frames.push({ file, t })
    const data = Buffer.from(event.data, 'base64')
    writing = writing.then(() => writeFileSync(join(dir, file), data))
  })

  await cdp.send('Page.startScreencast', {
    format: 'jpeg',
    quality: 92,
    maxWidth: size.width,
    maxHeight: size.height,
    everyNthFrame: 1,
  })

  return {
    origin,
    pause: () => {
      from = Infinity
    },
    // By draw time, not arrival: frames of the changed page may still be in flight.
    resume: () => {
      from = Date.now() / 1000
    },
    async stop() {
      await cdp.send('Page.stopScreencast').catch(() => {})
      await writing
      await cdp.detach().catch(() => {})
      return frames.map((frame) => ({ file: frame.file, t: Math.max(0, frame.t - origin) }))
    },
  }
}

/** Write the ffconcat script beside the frames; render reads it. */
export function writeFrameList(dir: string, script: string): string {
  const path = join(dir, 'frames.ffconcat')
  writeFileSync(path, script)
  return path
}
