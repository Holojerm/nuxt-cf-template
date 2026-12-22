// Agent evals — run from the app's root with `bun layers/evals/scripts/evals.ts`.
// Docs: .claude/docs/evals.md.
//
//   evals list                      the cases, and what each one has to do
//   evals run [options]             run them against a local copy of the MCP worker
//     --case <id,id>                only these (default: all)
//     --runs <n>                    repeats per case (default 10)
//     --model <full id>             default claude-sonnet-5-6
//     --concurrency <1-4>           runs at once (default 2)
//     --credential <subscription|api-key>   who pays (default subscription)
//     --tool-search                 hide the tools behind Claude Code's search step
//     --max-usd <n>                 stop starting runs at this list-price cost (default 5)
//     --max-tokens <n>              and at this many tokens (default 3000000)
//     --timeout <seconds>           per run (default 180)
//
// Each run: a fresh database, a local worker, a real OAuth sign-in, a headless Claude
// session, code graders. Results go to .evals/<timestamp>/ (never committed): report.md,
// report.json and one transcript per run. Exits 1 when a run could not be graded; a low
// score is a result, not a failure of the command.

import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

import { killSessions, runClaude } from './lib/claude'
import { CREDENTIALS, type CredentialKind } from './lib/credential'
import { grade, type Row } from './lib/graders'
import { connect, type SigninSeam } from './lib/oauth'
import { readCredential } from './lib/read-credential'
import { capReached, renderReport, type Report, type RunResult } from './lib/report'
import { casesOf, SuiteSchema, type EvalCase } from './lib/suite'
import { summarize } from './lib/transcript'
import { killWorkers, prepareWorker, startWorker } from './lib/worker'

const ROOT = process.cwd()
const MAX_CONCURRENCY = 4

const readJson = (path: string): unknown => {
  const file = join(ROOT, path)
  if (!existsSync(file)) throw new Error(`No ${path} here: run from the app's root`)
  return JSON.parse(readFileSync(file, 'utf8'))
}

function numberOption(name: string, value: string, min: number, max = Infinity): number {
  const n = Number(value)
  if (value.trim() === '' || !Number.isFinite(n) || n < min || n > max)
    throw new Error(`--${name} takes a number from ${min}${max === Infinity ? '' : ` to ${max}`}`)
  return n
}

function wholeOption(name: string, value: string, min: number, max?: number): number {
  const n = numberOption(name, value, min, max)
  if (!Number.isInteger(n)) throw new Error(`--${name} takes a whole number`)
  return n
}

function describe(c: EvalCase): string {
  const { tools, inOrder, forbidden, database } = c.expect
  return [
    tools.length ? `calls ${tools.join(inOrder ? ', then ' : ' and ')}` : '',
    forbidden === '*' ? 'calls nothing' : forbidden.length ? `never ${forbidden.join(', ')}` : '',
    database.length ? `${database.length} database check(s)` : '',
  ]
    .filter(Boolean)
    .join('; ')
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      case: { type: 'string' },
      runs: { type: 'string', default: '10' },
      model: { type: 'string', default: 'claude-sonnet-5-6' },
      concurrency: { type: 'string', default: '2' },
      credential: { type: 'string', default: 'subscription' },
      'tool-search': { type: 'boolean', default: false },
      'max-usd': { type: 'string', default: '5' },
      'max-tokens': { type: 'string', default: '3000000' },
      timeout: { type: 'string', default: '180' },
    },
  })
  const [command] = positionals

  const suite = SuiteSchema.parse(readJson('evals/suite.json'))
  let cases = casesOf(readJson('mcp/listing.json'), suite)
  if (values.case) {
    const wanted = values.case.split(',')
    const missing = wanted.filter((id) => !cases.some((c) => c.id === id))
    if (missing.length) throw new Error(`No such case: ${missing.join(', ')}`)
    cases = cases.filter((c) => wanted.includes(c.id))
  }
  if (command === 'list') {
    for (const c of cases) console.info(`${c.id}\n  “${c.prompt}”\n  ${describe(c)}`)
    return
  }
  if (command !== 'run') throw new Error('Usage: evals.ts list | run [options]')

  const runs = wholeOption('runs', values.runs, 1)
  const concurrency = wholeOption('concurrency', values.concurrency, 1, MAX_CONCURRENCY)
  const timeoutMs = numberOption('timeout', values.timeout, 1) * 1000
  const caps = {
    maxUsd: numberOption('max-usd', values['max-usd'], 0.01),
    maxTokens: wholeOption('max-tokens', values['max-tokens'], 1),
  }
  const { model } = values
  // An alias moves to the next release on its own, and then two reports do not compare.
  if (!/^claude-[a-z]+-[\d-]+$/.test(model)) throw new Error('--model takes a full model id')
  if (!Object.hasOwn(CREDENTIALS, values.credential))
    throw new Error(`--credential takes ${Object.keys(CREDENTIALS).join(' or ')}`)
  const credential = readCredential(values.credential as CredentialKind, suite.credentials)
  const toolSearch = values['tool-search']
  const toolLoading = toolSearch ? 'search' : 'loaded'
  const server = String((readJson('fleet.json') as { slug?: string }).slug ?? 'app')

  const startedAt = new Date().toISOString()
  const outDir = join(ROOT, '.evals', startedAt.replace(/[:.]/g, '-').slice(0, 19))
  mkdirSync(outDir, { recursive: true })
  // Ignored from inside, so a fork that pulls only the layer cannot commit transcripts.
  writeFileSync(join(ROOT, '.evals/.gitignore'), '*\n')

  const work = mkdtempSync(join(realpathSync(tmpdir()), 'mcp-'))
  const cleanUp = () => {
    killSessions()
    killWorkers()
    rmSync(work, { recursive: true, force: true })
  }
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.on(signal, () => {
      cleanUp()
      process.exit(130)
    })

  try {
    const prepared = await prepareWorker(ROOT, work, {
      vars: suite.vars,
      seed: readFileSync(join(ROOT, 'evals/seed.sql'), 'utf8'),
    })
    // Loaded by path, not imported: mcp/ is its own TypeScript project, with Workers
    // types this one does not have.
    const { hashConnectCode } = (await import(
      pathToFileURL(join(ROOT, 'mcp/src/signin.ts')).href
    )) as Pick<SigninSeam, 'hashConnectCode'>
    const results: RunResult[] = []
    let claudeVersion = ''

    const runOne = async (c: EvalCase, run: number): Promise<RunResult> => {
      const name = `${c.id}.${run}`
      const runDir = join(work, name)
      mkdirSync(runDir)
      const started = performance.now()
      const result: RunResult = {
        ...{ case: c.id, run, outcome: 'error', checks: [], calls: [], answer: '' },
        ...{ tokens: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }, costUsd: 0, seconds: 0 },
        ...{ model, credential: credential.kind, toolLoading, blockedHosts: [], transcript: '' },
      }
      let worker: Awaited<ReturnType<typeof startWorker>> | undefined
      try {
        worker = await startWorker(prepared, runDir)
        const token = await connect(
          worker.origin,
          suite.user,
          { openDb: worker.db, hashConnectCode },
          'Claude',
        )
        const spent = results.reduce((sum, r) => sum + r.costUsd, 0)
        const session = await runClaude(
          {
            ...{ prompt: c.prompt, model, server, token, toolSearch, timeoutMs },
            mcpUrl: `${worker.origin}/mcp`,
            maxUsd: Math.max(caps.maxUsd - spent, 0.01),
          },
          credential,
          runDir,
        )
        result.transcript = `${name}.jsonl`
        writeFileSync(join(outDir, result.transcript), session.output)

        const summary = summarize(session.output, { server, model, toolSearch })
        claudeVersion ||= summary.claudeVersion
        Object.assign(result, {
          ...{ calls: summary.calls, answer: summary.answer },
          ...{ tokens: summary.tokens, costUsd: summary.costUsd },
          blockedHosts: worker.blocked(),
        })
        if (session.timedOut) throw new Error(`No answer within ${timeoutMs / 1000} s`)
        if (summary.problem) throw new Error(`${summary.problem} ${session.stderr}`.trim())

        const db = worker.db(true)
        try {
          result.checks = grade(c.expect, summary.calls, (sql) => db.prepare(sql).all() as Row[])
        } finally {
          db.close()
        }
        result.outcome = result.checks.every((check) => check.ok) ? 'pass' : 'fail'
      } catch (error) {
        result.error = (error instanceof Error ? error.message : String(error)).slice(0, 2000)
        for (const log of ['worker.log', 'worker.log.err'])
          if (existsSync(join(runDir, log)))
            copyFileSync(join(runDir, log), join(outDir, `${name}.${log}`))
      } finally {
        await worker?.stop()
        rmSync(runDir, { recursive: true, force: true })
      }
      result.seconds = Math.round((performance.now() - started) / 100) / 10
      return result
    }

    // Every case once, then every case again, so a cap leaves the counts even.
    const queue = Array.from({ length: runs }, (_, i) =>
      cases.map((c) => [c, i + 1] as const),
    ).flat()
    let stopped: string | null = null
    const lane = async () => {
      while (queue.length) {
        stopped ??= capReached(results, caps)
        if (stopped) return
        const [c, run] = queue.shift()!
        const result = await runOne(c, run)
        results.push(result)
        const missed = result.checks.filter((check) => !check.ok).map((check) => check.name)
        const why = result.error ?? missed.join('; ')
        console.info(
          `${result.outcome.padEnd(5)} ${c.id} ${run}/${runs}  ${result.seconds} s${why ? `  ${why.slice(0, 300)}` : ''}`,
        )
      }
    }
    await Promise.all(Array.from({ length: concurrency }, lane))
    results.sort((a, b) => a.case.localeCompare(b.case) || a.run - b.run)

    const git = (...args: string[]) =>
      spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' }).stdout.trim()
    const report: Report = {
      startedAt,
      commit:
        git('rev-parse', '--short', 'HEAD') + (git('status', '--porcelain') ? '+changes' : ''),
      ...{ claudeVersion, model, credential: credential.kind, toolLoading },
      ...{ runsPerCase: runs, caps, stopped },
      worker: {
        blankVars: Object.keys(prepared.vars).filter((name) => prepared.vars[name] === ''),
        setVars: Object.keys(prepared.vars).filter((name) => prepared.vars[name] !== ''),
        droppedConfig: prepared.dropped,
      },
      cases: cases.map(({ id, prompt }) => ({ id, prompt })),
      results,
    }
    writeFileSync(join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`)
    const markdown = renderReport(report)
    writeFileSync(join(outDir, 'report.md'), markdown)
    console.info(`\n${markdown}\n${relative(ROOT, outDir)}/report.md`)
    if (results.some((r) => r.outcome === 'error')) process.exitCode = 1
  } finally {
    cleanUp()
  }
}

await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
