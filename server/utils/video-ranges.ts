// Range responses for the MP4s in public/.
//
// Workers static assets answer a range request with the whole file and a 200, and Safari can
// refuse to play a video served that way. So modules/media.ts routes `/*.mp4` through the Worker
// (every other asset still skips it) and wraps Nitro's entry with withVideoRanges(). The wrap is
// at the entry because Nitro's own entry answers static files before any middleware runs.

/** workerd's own: the only stream that lets a sliced response keep its Content-Length. */
declare const FixedLengthStream: new (length: number) => TransformStream<Uint8Array, Uint8Array>

export interface ByteRange {
  start: number
  /** Inclusive, as in the header. */
  end: number
}

/**
 * One `Range` header against a file of `size` bytes. `null` means "ignore it and send the whole
 * file", which RFC 9110 allows for anything malformed and for several ranges at once.
 */
export function parseByteRange(header: string, size: number): ByteRange | 'unsatisfiable' | null {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim())
  if (!match) return null
  const [, first = '', last = ''] = match
  if (!first && !last) return null
  if (!first) {
    const length = Math.min(Number(last), size)
    return length === 0 ? 'unsatisfiable' : { start: size - length, end: size - 1 }
  }
  const start = Number(first)
  if (last && Number(last) < start) return null
  if (start >= size) return 'unsatisfiable'
  return { start, end: last ? Math.min(Number(last), size - 1) : size - 1 }
}

/** `If-Range`: a slice is only safe to join to an earlier one if the file has not changed. */
function rangeStillApplies(request: Request, headers: Headers): boolean {
  const condition = request.headers.get('if-range')
  if (!condition) return true
  // A weak ETag never matches here, by the RFC's strong comparison.
  if (condition.startsWith('"')) return condition === headers.get('etag')
  return condition === headers.get('last-modified')
}

/** Streams the slice, so a long video is never held in memory. */
function sliceStream(body: ReadableStream<Uint8Array>, { start, end }: ByteRange): ReadableStream {
  const { readable, writable } = new FixedLengthStream(end - start + 1)
  const reader = body.getReader()
  const writer = writable.getWriter()
  const copy = async () => {
    for (let at = 0; at <= end;) {
      const { done, value } = await reader.read()
      if (done) break
      const chunk = value.subarray(Math.max(0, start - at), end + 1 - at)
      if (chunk.length) await writer.write(chunk)
      at += value.length
    }
    await writer.close()
    await reader.cancel()
  }
  copy().catch(async (error) => {
    // Usually the player hanging up mid-slice, which is how players seek.
    await Promise.allSettled([reader.cancel(error), writer.abort(error)])
  })
  return readable
}

/**
 * Turns a full video response into the one the request asked for.
 * @param getFull repeats the request as a GET: static assets leave the size off a HEAD
 */
export async function rangeResponse(
  request: Request,
  response: Response,
  getFull: () => Response | Promise<Response>,
): Promise<Response> {
  if (response.status !== 200 || !response.headers.get('content-type')?.startsWith('video/'))
    return response

  const headers = new Headers(response.headers)
  headers.set('accept-ranges', 'bytes')
  const whole = () => new Response(response.body, { status: 200, headers })

  const header = request.headers.get('range')
  if (!header || !rangeStillApplies(request, headers)) return whole()

  const isHead = request.method === 'HEAD'
  const full = isHead ? await getFull() : response
  let body: ReadableStream<Uint8Array> | null = full.body
  let size = Number(full.headers.get('content-length') ?? Number.NaN)
  if (Number.isNaN(size)) {
    const bytes = await full.arrayBuffer()
    size = bytes.byteLength
    body = new Response(bytes).body
  }

  const range = parseByteRange(header, size)
  if (range === null && !isHead) {
    headers.set('content-length', String(size))
    return new Response(body, { status: 200, headers })
  }
  if (range === null || range === 'unsatisfiable' || isHead) await body?.cancel()
  if (range === null) return whole()
  if (range === 'unsatisfiable') {
    headers.set('content-range', `bytes */${size}`)
    headers.delete('content-length')
    headers.delete('content-type')
    return new Response(null, { status: 416, headers })
  }
  headers.set('content-range', `bytes ${range.start}-${range.end}/${size}`)
  headers.set('content-length', String(range.end - range.start + 1))
  return new Response(isHead || !body ? null : sliceStream(body, range), { status: 206, headers })
}

interface WorkerEntry {
  fetch(request: Request, env: unknown, context: unknown): Response | Promise<Response>
}

/** Wraps a Worker's `fetch`, leaving its cron, queue and other handlers alone. */
export function withVideoRanges<T extends WorkerEntry>(worker: T): T {
  return {
    ...worker,
    async fetch(request: Request, env: unknown, context: unknown) {
      const response = await worker.fetch(request, env, context)
      const isVideo =
        (request.method === 'GET' || request.method === 'HEAD') &&
        new URL(request.url).pathname.endsWith('.mp4')
      if (!isVideo) return response
      return rangeResponse(request, response, () =>
        worker.fetch(new Request(request, { method: 'GET' }), env, context),
      )
    },
  }
}
