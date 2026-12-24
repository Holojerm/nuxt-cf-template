// Every API route is loaded on its first request, and requests that arrive meanwhile share
// that load. Workers rejects a shared promise once the request that made it has ended, and
// h3 before 2.1 kept the rejected load, so the route answered 500 (h3js/h3#1705).

import { H3, defineLazyEventHandler } from 'nitro/h3'
import { describe, expect, it } from 'vitest'

describe('a route loaded on first use', () => {
  it('is loaded again when the request that was loading it has ended', async () => {
    let loads = 0
    let endFirst = () => {}
    const ended = new Promise<never>((_, reject) => {
      endFirst = () => reject(new Error('created by a request that has since ended'))
    })
    const app = new H3().get(
      '/',
      defineLazyEventHandler(() => (++loads === 1 ? ended : Promise.resolve(() => 'loaded'))),
    )
    const get = async () => (await app.fetch(new Request('http://x/'))).text()
    // Its own reader has gone, so its answer goes nowhere.
    void get()
    const joined = get()
    endFirst()
    const answers = [await joined, await get()]
    expect(answers).toEqual(['loaded', 'loaded'])
  })
})
