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
  /** Per reply. */
  timeoutMs: number
}

/** A session that answers one prompt to a schema, with no MCP server: the customer or the judge. */
export interface Ask {
  model: string
  system: string
  prompt: string
  schema: object
  maxUsd: number
  timeoutMs: number
}

/** What every session gets, whoever it plays: a transcript to read and nothing of this machine. */
const LOCKED_DOWN = [
  ...['--output-format', 'stream-json', '--verbose', '--strict-mcp-config'],
  ...['--permission-prompts', 'none', '--no-session-persistence'],
  ...['--restricted', '--setting-sources', '', '--disable-slash-commands', '--no-chrome'],
]

export function mcpConfig(session: Pick<Session, 'server' | 'mcpUrl' | 'token'>): string {
  const url = assertLocalUrl(session.mcpUrl).href
  const headers = { Authorization: `Bearer ${session.token}` }
  return JSON.stringify({ mcpServers: { [session.server]: { type: 'http', url, headers } } })
}

/** With a customer, messages arrive one by one on stdin and the session stays open between them. */
export function claudeArgs(session: Session, configFile: string, customer = false): string[] {
  return [
    ...(customer ? ['-p', '--input-format', 'stream-json'] : ['-p', session.prompt]),
    ...['--model', session.model, '--mcp-config', configFile],
    // Tool search is itself a built-in tool: without it here, every tool is
    // loaded whatever ENABLE_TOOL_SEARCH says.
    ...['--tools', session.toolSearch ? TOOL_SEARCH : ''],
    ...['--allowedTools', `mcp__${session.server}`],
    ...['--max-budget-usd', session.maxUsd.toFixed(4), ...LOCKED_DOWN],
  ]
}

/** The prompt goes in on stdin: a long transcript does not fit in an argument. */
export function askArgs(ask: Ask): string[] {
  return [
    ...['-p', '--model', ask.model, '--system-prompt', ask.system],
    ...['--json-schema', JSON.stringify(ask.schema), '--tools', ''],
    ...['--max-budget-usd', ask.maxUsd.toFixed(4), ...LOCKED_DOWN],
  ]
}

export const userMessage = (text: string): string =>
  `${JSON.stringify({ type: 'user', message: { role: 'user', content: text } })}\n`
