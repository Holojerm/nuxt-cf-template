// One headless Claude Code session with the app's MCP server and nothing else: no
// built-in tools, no user or project settings, no other servers, no memory files.
//
// The environment is built from scratch. Started from inside a Claude Code session,
// an inherited one carries that session's own credentials and settings. HOME is an
// empty folder for the same reason.

import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Readable } from 'node:stream'

import type { Credential } from './credential'
import { claudeArgs, mcpConfig, type Session } from './session'

const running = new Set<ChildProcess>()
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

  const child = spawn('claude', claudeArgs(session, configFile), {
    cwd,
    env: {
      PATH: process.env.PATH ?? '',
      USER: process.env.USER ?? '',
      HOME: home,
      ENABLE_TOOL_SEARCH: String(session.toolSearch),
      ...credential.env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  running.add(child)
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    child.kill('SIGKILL')
  }, session.timeoutMs)
  try {
    const read = (stream: Readable) => {
      let text = ''
      stream.setEncoding('utf8').on('data', (chunk: string) => (text += chunk))
      return () => text
    }
    const output = read(child.stdout)
    const stderr = read(child.stderr)
    // `close` comes after both streams have ended; `error` is a missing `claude`.
    await new Promise<void>((resolve, reject) => {
      child.once('close', () => resolve())
      child.once('error', reject)
    })
    const scrub = (text: string) => text.replaceAll(credential.secret, '[credential]')
    return { output: scrub(output()), stderr: scrub(stderr()), timedOut }
  } finally {
    clearTimeout(timer)
    running.delete(child)
  }
}
