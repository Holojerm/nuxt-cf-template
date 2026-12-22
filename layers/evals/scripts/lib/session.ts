// What a headless Claude Code session is given: its flags and its one MCP server.
// Pure: claude.ts starts it.

import { assertLocalUrl } from './local-url'
import { TOOL_SEARCH } from './transcript'

/** What a person can put in a message besides words: a PDF or a picture, base64. */
export type Content =
  | { type: 'text'; text: string }
  | {
      type: 'image' | 'document'
      source: { type: 'base64'; media_type: string; data: string }
    }

/** A second MCP server, run on this machine over stdio: a stand-in for a client's own tools. */
export interface LocalServer {
  command: string
  args: string[]
}

export interface Session {
  prompt: string | Content[]
  model: string
  server: string
  mcpUrl: string
  token: string
  toolSearch: boolean
  maxUsd: number
  /** Per reply. */
  timeoutMs: number
  /** By name. Their calls are not the app's: graders and transcripts leave them out. */
  localServers?: Record<string, LocalServer>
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

export function mcpConfig(
  session: Pick<Session, 'server' | 'mcpUrl' | 'token' | 'localServers'>,
): string {
  const url = assertLocalUrl(session.mcpUrl).href
  const headers = { Authorization: `Bearer ${session.token}` }
  const local = Object.entries(session.localServers ?? {}).map(([name, { command, args }]) => {
    if (name === session.server) throw new Error(`Two MCP servers are called ${name}`)
    // Claude Code hands a stdio server its own environment, which holds the credential.
    return [name, { type: 'stdio', command: '/usr/bin/env', args: ['-i', command, ...args] }]
  })
  return JSON.stringify({
    mcpServers: { [session.server]: { type: 'http', url, headers }, ...Object.fromEntries(local) },
  })
}

/** Messages go in on stdin when there is more than one, or when one is more than words. */
export const usesStdin = (session: Pick<Session, 'prompt'>, customer: boolean): boolean =>
  customer || typeof session.prompt !== 'string'

/** With a customer, messages arrive one by one on stdin and the session stays open between them. */
export function claudeArgs(session: Session, configFile: string, customer = false): string[] {
  return [
    ...(usesStdin(session, customer)
      ? ['-p', '--input-format', 'stream-json']
      : ['-p', session.prompt as string]),
    ...['--model', session.model, '--mcp-config', configFile],
    // Tool search is itself a built-in tool: without it here, every tool is
    // loaded whatever ENABLE_TOOL_SEARCH says.
    ...['--tools', session.toolSearch ? TOOL_SEARCH : ''],
    '--allowedTools',
    [session.server, ...Object.keys(session.localServers ?? {})].map((s) => `mcp__${s}`).join(','),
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

export const userMessage = (content: string | Content[]): string =>
  `${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`
