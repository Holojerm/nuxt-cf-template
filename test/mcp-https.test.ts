import { describe, expect, it } from 'vitest'

import { httpsRedirect } from '../mcp/src/https'

describe('the MCP worker on plain http', () => {
  it('sends a public host to https, path and query intact', () => {
    const res = httpsRedirect(new Request('http://mcp.example.com/.env?x=1'))
    expect(res?.status).toBe(308)
    expect(res?.headers.get('Location')).toBe('https://mcp.example.com/.env?x=1')
  })

  it('leaves https alone', () => {
    expect(httpsRedirect(new Request('https://mcp.example.com/mcp'))).toBeNull()
  })

  it('leaves loopback on http for wrangler dev', () => {
    expect(httpsRedirect(new Request('http://localhost:8788/mcp'))).toBeNull()
    expect(httpsRedirect(new Request('http://127.0.0.1:8788/mcp'))).toBeNull()
  })
})
