// Range answers for the MP4s in public/, against a stand-in for Nitro's entry that behaves like
// Workers static assets: always the whole file, and no size on a HEAD.

import { describe, expect, it } from 'vitest'

import { parseByteRange, withVideoRanges } from '../server/utils/video-ranges'

describe('parseByteRange', () => {
  it('reads the three single-range forms', () => {
    expect(parseByteRange('bytes=0-1', 100)).toEqual({ start: 0, end: 1 })
    expect(parseByteRange('bytes=90-', 100)).toEqual({ start: 90, end: 99 })
    expect(parseByteRange('bytes=-10', 100)).toEqual({ start: 90, end: 99 })
  })

  it('clamps to the file', () => {
    expect(parseByteRange('bytes=50-5000', 100)).toEqual({ start: 50, end: 99 })
    expect(parseByteRange('bytes=-5000', 100)).toEqual({ start: 0, end: 99 })
    expect(parseByteRange('bytes=99-99', 100)).toEqual({ start: 99, end: 99 })
  })

  it('calls a range outside the file unsatisfiable', () => {
    expect(parseByteRange('bytes=100-', 100)).toBe('unsatisfiable')
    expect(parseByteRange('bytes=-0', 100)).toBe('unsatisfiable')
    expect(parseByteRange('bytes=0-', 0)).toBe('unsatisfiable')
    expect(parseByteRange('bytes=-5', 0)).toBe('unsatisfiable')
  })

  it('ignores what it does not understand, several ranges included', () => {
    for (const header of ['bytes=0-1,4-5', 'bytes=5-1', 'bytes=-', 'bytes=a-b', 'items=0-1', ''])
      expect(parseByteRange(header, 100)).toBeNull()
  })
})

const FILE = Uint8Array.from({ length: 1000 }, (_, i) => i % 251)

/** Small chunks, so slices start and end inside one. */
const chunked = () =>
  new ReadableStream({
    start(controller) {
      for (let at = 0; at < FILE.length; at += 64) controller.enqueue(FILE.slice(at, at + 64))
      controller.close()
    },
  })

const worker = (options: { sized?: boolean; type?: string; status?: number } = {}) => {
  const { sized = true, type = 'video/mp4', status = 200 } = options
  const methods: string[] = []
  const wrapped = withVideoRanges({
    scheduled: () => 'cron',
    fetch(request: Request) {
      methods.push(request.method)
      const isHead = request.method === 'HEAD'
      const headers = new Headers({ 'content-type': type, etag: '"v1"', 'x-frame-options': 'DENY' })
      if (sized && !isHead) headers.set('content-length', String(FILE.length))
      return new Response(isHead ? null : chunked(), { status, headers })
    },
  })
  const get = (headers: HeadersInit = {}, path = '/media/a.mp4', method = 'GET') =>
    wrapped.fetch(new Request(`https://app.test${path}`, { headers, method }), {}, {})
  return { wrapped, methods, get }
}

const bytes = async (response: Response) => new Uint8Array(await response.arrayBuffer())

describe('withVideoRanges', () => {
  it.each([true, false])(
    'answers 206 with exactly the bytes asked for (size known: %s)',
    async (sized) => {
      const response = await worker({ sized }).get({ range: 'bytes=100-299' })
      expect(response.status).toBe(206)
      expect(response.headers.get('content-range')).toBe('bytes 100-299/1000')
      expect(response.headers.get('content-length')).toBe('200')
      expect(response.headers.get('accept-ranges')).toBe('bytes')
      expect(response.headers.get('x-frame-options')).toBe('DENY')
      expect(await bytes(response)).toEqual(FILE.slice(100, 300))
    },
  )

  it('serves a suffix range', async () => {
    const response = await worker().get({ range: 'bytes=-3' })
    expect(response.headers.get('content-range')).toBe('bytes 997-999/1000')
    expect(await bytes(response)).toEqual(FILE.slice(997))
  })

  it('answers 416 with the real size', async () => {
    const response = await worker().get({ range: 'bytes=1000-' })
    expect(response.status).toBe(416)
    expect(response.headers.get('content-range')).toBe('bytes */1000')
    expect(await bytes(response)).toHaveLength(0)
  })

  it('answers a HEAD with the same headers and no body', async () => {
    const { get, methods } = worker()
    const response = await get({ range: 'bytes=0-1' }, undefined, 'HEAD')
    expect(response.status).toBe(206)
    expect(response.headers.get('content-range')).toBe('bytes 0-1/1000')
    expect(await bytes(response)).toHaveLength(0)
    expect(methods).toEqual(['HEAD', 'GET'])
  })

  it('sends the whole file, and says ranges work, when there is no usable range', async () => {
    for (const headers of [{}, { range: 'bytes=0-1,5-6' }] as HeadersInit[]) {
      const response = await worker().get(headers)
      expect(response.status).toBe(200)
      expect(response.headers.get('accept-ranges')).toBe('bytes')
      expect(await bytes(response)).toEqual(FILE)
    }
  })

  it('honours If-Range', async () => {
    const range = 'bytes=0-1'
    expect((await worker().get({ range, 'if-range': '"v1"' })).status).toBe(206)
    expect((await worker().get({ range, 'if-range': '"v0"' })).status).toBe(200)
    expect((await worker().get({ range, 'if-range': 'W/"v1"' })).status).toBe(200)
  })

  it('leaves everything that is not a served video alone', async () => {
    const range = { range: 'bytes=0-1' }
    const untouched = [
      await worker({ status: 404, type: 'text/html' }).get(range),
      await worker({ type: 'text/html' }).get(range),
      await worker().get(range, '/media/a.webp'),
      await worker().get(range, undefined, 'POST'),
    ]
    for (const response of untouched) expect(response.headers.get('accept-ranges')).toBeNull()
  })

  it('keeps the Worker’s other handlers', () => {
    expect(worker().wrapped.scheduled()).toBe('cron')
  })
})
