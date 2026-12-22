// What a headless Claude Code session is given: its flags and its one MCP server.
// Pure: claude.ts starts it.

import { assertLocalUrl } from './local-url'
import { TOOL_SEARCH } from './transcript'

export interface Session {
  prompt: string
  model: string
  server: string
  mcpUrl: string
  token: string
  toolSearch: boolean
  maxUsd: number
  timeoutMs: number
}

export function mcpConfig(session: Pick<Session, 'server' | 'mcpUrl' | 'token'>): string {
  const url = assertLocalUrl(session.mcpUrl).href
  const headers = { Authorization: `Bearer ${session.token}` }
  return JSON.stringify({ mcpServers: { [session.server]: { type: 'http', url, headers } } })
}

export function claudeArgs(session: Session, configFile: string): string[] {
  return [
    ...['-p', session.prompt, '--model', session.model],
    ...['--output-format', 'stream-json', '--verbose'],
    ...['--mcp-config', configFile, '--strict-mcp-config'],
    // Tool search is itself a built-in tool: without it here, every tool is
    // loaded whatever ENABLE_TOOL_SEARCH says.
    ...['--tools', session.toolSearch ? TOOL_SEARCH : ''],
    ...['--allowedTools', `mcp__${session.server}`, '--permission-prompts', 'none'],
    ...['--restricted', '--setting-sources', '', '--disable-slash-commands', '--no-chrome'],
    ...['--no-session-persistence', '--max-budget-usd', session.maxUsd.toFixed(4)],
  ]
}
