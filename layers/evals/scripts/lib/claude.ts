// One headless Claude Code session with the app's MCP server and nothing else: no
// built-in tools, no user or project settings, no other servers, no memory files.
//
// The environment is built from scratch. Started from inside a Claude Code session,
// an inherited one carries that session's own credentials and settings. HOME is an
// empty folder for the same reason.

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { Credential } from './credential'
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

const running = new Set<Bun.Subprocess>()
export function killSessions(): void {
  for (const child of running) child.kill('SIGKILL')
}

/** Runs it and returns the transcript. A timeout or a crash is for the caller to report. */
export async function runClaude(
  session: Session,
  credential: Credential,
  runDir: string,
): Promise<{ output: string; stderr: string; timedOut: boolean }> {
  // The model can see its working directory, so the name gives nothing away.
  const cwd = join(runDir, 'chat')
  const home = join(runDir, 'home')
  mkdirSync(cwd, { recursive: true })
  mkdirSync(home, { recursive: true })
  const configFile = join(runDir, 'mcp.json')
  writeFileSync(configFile, mcpConfig(session))

  const child = Bun.spawn(['claude', ...claudeArgs(session, configFile)], {
    cwd,
    env: {
      PATH: process.env.PATH ?? '',
      USER: process.env.USER ?? '',
      HOME: home,
      ENABLE_TOOL_SEARCH: String(session.toolSearch),
      ...credential.env,
    },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  running.add(child)
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    child.kill('SIGKILL')
  }, session.timeoutMs)
  try {
    const [output, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    await child.exited
    const scrub = (text: string) => text.replaceAll(credential.secret, '[credential]')
    return { output: scrub(output), stderr: scrub(stderr), timedOut }
  } finally {
    clearTimeout(timer)
    running.delete(child)
  }
}
