// Remote MCP server worker: workers-oauth-provider wraps the MCP endpoint with
// OAuth 2.1 (dynamic client registration included, so MCP clients can connect
// with just the URL). Point clients at https://<this-worker>/mcp.

import { OAuthProvider } from '@cloudflare/workers-oauth-provider'
import { createMcpHandler } from 'agents/mcp/server'
import { defaultHandler } from './authorize'
import { discoveryResponse, MCP_PATH } from './discovery'
import type { AuthProps, Env } from './env'
import { httpsRedirect } from './https'
import { mcpRateLimited } from './rate-limit'
import { createServer } from './server'

// Fresh handler per request so each one gets an isolated server instance and
// tools see the request's env. ctx.props (set by OAuthProvider from the
// grant) flows through to getMcpAuthContext() in tools.
const mcpApiHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { props } = ctx as ExecutionContext & { props?: AuthProps }
    const limited = await mcpRateLimited(request, env.DB, props?.userId)
    return limited ?? createMcpHandler(() => createServer(env))(request, env, ctx)
  },
}

// Every token's audience is `resource`, compared exactly. It is built from the
// request's origin because one worker answers on its custom domain and on
// workers.dev, and `<origin>/mcp` is what 0.x advertised and existing grants
// carry: a different value signs every connected client out.
const providers = new Map<string, OAuthProvider<Env>>()
function providerFor(origin: string): OAuthProvider<Env> {
  let provider = providers.get(origin)
  if (!provider) {
    provider = new OAuthProvider<Env>({
      apiRoute: MCP_PATH,
      apiHandler: mcpApiHandler,
      defaultHandler,
      authorizeEndpoint: '/authorize',
      tokenEndpoint: '/token',
      clientRegistrationEndpoint: '/register',
      resourceMetadata: { resource: `${origin}${MCP_PATH}` },
    })
    providers.set(origin, provider)
  }
  return provider
}

export default {
  // The public discovery routes answer first. One of them, the Server Card,
  // lives under `apiRoute`, where the provider would demand a bearer token.
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const redirect = httpsRedirect(request)
    if (redirect) return redirect
    const origin = new URL(request.url).origin
    return (await discoveryResponse(request, env)) ?? providerFor(origin).fetch(request, env, ctx)
  },
}
