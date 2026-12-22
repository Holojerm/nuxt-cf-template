// Headless Claude Code sessions. The model on trial gets the app's MCP server and
// nothing else; the customer and the judge get no server at all. None of them has
// built-in tools, user or project settings, other servers or memory files.
//
// The environment is built from scratch. Started from inside a Claude Code session,
// an inherited one carries that session's own credentials and settings. HOME is an
// empty folder for the same reason.

import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Readable } from 'node:stream'

import type { Credential } from './credential'
import {
  askArgs,
  claudeArgs,
  mcpConfig,
  userMessage,
  usesStdin,
  type Ask,
  type Session,
} from './session'
import { endsReply } from './transcript'

const running = new Set<ChildProcess>()
export function killSessions(): void {
  for (const child of running) child.kill('SIGKILL')
}

/** Given the transcript so far after each reply: the next message, or null to end. */
export type Next = (output: string) => Promise<string | null>

interface Launch {
  args: string[]
  /** Made for this session alone. */
  dir: string
  credential: Credential
  toolSearch: boolean
  timeoutMs: number
  stdin?: string
  next?: Next
}

interface Finished {
  output: string
  stderr: string
  timedOut: boolean
}

async function launch(opts: Launch): Promise<Finished> {
  const { credential, next } = opts
  // A model is told its working directory, so no part of the path may say what it is
  // being asked, or by whom.
  const cwd = join(opts.dir, 'chat')
  const home = join(opts.dir, 'home')
  mkdirSync(cwd, { recursive: true })
  mkdirSync(home, { recursive: true })

  const child = spawn('claude', opts.args, {
    cwd,
    env: {
      PATH: process.env.PATH ?? '',
      USER: process.env.USER ?? '',
      HOME: home,
      ENABLE_TOOL_SEARCH: String(opts.toolSearch),
      ...credential.env,
    },
    stdio: [opts.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  })
  running.add(child)
  let timedOut = false
  let timer: NodeJS.Timeout | undefined
  const startTimer = () => {
    timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, opts.timeoutMs)
  }
  try {
    const read = (stream: Readable) => {
      let text = ''
      stream.setEncoding('utf8').on('data', (chunk: string) => (text += chunk))
      return () => text
    }
    const scrub = (text: string) => text.replaceAll(credential.secret, '[credential]')
    const output = read(child.stdout!)
    const stderr = read(child.stderr!)

    await new Promise<void>((resolve, reject) => {
      // `close` comes after both streams have ended; `error` is a missing `claude`.
      child.once('close', () => resolve())
      child.once('error', reject)
      // A session that dies while it is written to is reported by its transcript.
      child.stdin?.on('error', () => {})
      startTimer()
      if (opts.stdin !== undefined) child.stdin!.write(opts.stdin)
      if (!next) {
        child.stdin?.end()
        return
      }
      let partial = ''
      child.stdout!.on('data', (chunk: string) => {
        const lines = (partial + chunk).split('\n')
        partial = lines.pop()!
        if (!lines.some(endsReply)) return
        // The clock is the session's; the customer's own call has another.
        clearTimeout(timer)
        next(scrub(output())).then((message) => {
          if (message === null) child.stdin!.end()
          else child.stdin!.write(userMessage(message))
          startTimer()
        }, reject)
      })
    })
    return { output: scrub(output()), stderr: scrub(stderr()), timedOut }
  } finally {
    clearTimeout(timer)
    if (child.exitCode === null) child.kill('SIGKILL')
    running.delete(child)
  }
}

/**
 * Runs the model on trial and returns the transcript. A timeout or a crash is for the
 * caller to report. With `next`, the session and its MCP connection stay open between
 * messages.
 */
export function runClaude(
  session: Session,
  credential: Credential,
  runDir: string,
  next?: Next,
): Promise<Finished> {
  const configFile = join(runDir, 'mcp.json')
  writeFileSync(configFile, mcpConfig(session))
  return launch({
    args: claudeArgs(session, configFile, next !== undefined),
    dir: runDir,
    ...{ credential, toolSearch: session.toolSearch, timeoutMs: session.timeoutMs },
    ...(next ? { next } : {}),
    ...(usesStdin(session, next !== undefined) ? { stdin: userMessage(session.prompt) } : {}),
  })
}

/** One question to a model with no server and no tools. */
export function askClaude(ask: Ask, credential: Credential, runDir: string): Promise<Finished> {
  return launch({
    args: askArgs(ask),
    dir: mkdtempSync(join(runDir, 'r-')),
    ...{ credential, toolSearch: false, timeoutMs: ask.timeoutMs, stdin: ask.prompt },
  })
}
