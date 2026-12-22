// Agent evals — run from the app's root with `bun layers/evals/scripts/evals.ts`.
// Docs: .claude/docs/evals.md.
//
//   evals list                      the cases, and what each one has to do
//   evals run [options]             run them against a local copy of the MCP worker
//     --case <id,id>                only these (default: all)
//     --runs <n>                    repeats per case (default 10; 5 for `judge`)
//     --model <full id>             default claude-sonnet-5-6
//     --concurrency <1-4>           runs at once (default 2)
//     --credential <subscription|api-key>   who pays (default subscription)
//     --tool-search                 hide the tools behind Claude Code's search step
//     --max-usd <n>                 stop starting runs at this list-price cost (default 5)
//     --max-tokens <n>              and at this many tokens (default 3000000)
//     --timeout <seconds>           per reply (default 180)
//   evals judge [options]           ask the judge about conversations whose answers are known
//     --file <path>                 default: the layer's own, layers/evals/known.json
//     --runs, --concurrency, --credential, --max-usd, --max-tokens, --timeout as above
//
// Each run: a fresh database, a local worker, a real OAuth sign-in, a headless Claude
// session, with a simulated customer when the case has one, then code graders and any
// questions for the judge. Results go to .evals/<timestamp>/ (never committed): report.md,
// report.json, judgements.md and two transcripts per run. Exits 1 when a run could not be
// graded; a low score is a result, not a failure of the command. `judge` also exits 1 when
// the judge was wrong.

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
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

import { killSessions, runClaude, type Next } from './lib/claude'
import { CREDENTIALS, type Credential, type CredentialKind } from './lib/credential'
import { CUSTOMER_MODEL } from './lib/customer'
import { grade, type Row } from './lib/graders'
import { JUDGE_MODEL } from './lib/judge'
import { isRight, knownItems, renderKnown, type KnownAnswer } from './lib/known'
import { linesOf, referenceLines, render } from './lib/lines'
import { connect, type SigninSeam } from './lib/oauth'
import { readCredential } from './lib/read-credential'
import {
  capReached,
  outcomeOf,
  renderJudgements,
  renderReport,
  totals,
  type Caps,
  type Report,
  type RunResult,
} from './lib/report'
import { askCustomer, askJudge, type RoleOptions } from './lib/roles'
import { casesOf, SuiteSchema, type EvalCase } from './lib/suite'
import { addSpend, entriesOf, nothingSpent, summarize, type Spend } from './lib/transcript'
import { killWorkers, prepareWorker, startWorker } from './lib/worker'

const ROOT = process.cwd()
const MAX_CONCURRENCY = 4
const KNOWN = fileURLToPath(new URL('../known.json', import.meta.url))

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
  const { tools, inOrder, forbidden, database, judge } = c.expect
  return [
    tools.length ? `calls ${tools.join(inOrder ? ', then ' : ' and ')}` : '',
    forbidden === '*' ? 'calls nothing' : forbidden.length ? `never ${forbidden.join(', ')}` : '',
    database.length ? `${database.length} database check(s)` : '',
    judge.length ? `${judge.length} question(s) for the judge` : '',
    c.customer ? `a customer with up to ${c.customer.patience} messages` : '',
  ]
    .filter(Boolean)
    .join('; ')
}

const messageOf = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).slice(0, 2000)

/** A place for this run's results, and a temporary one that goes away with the process. */
function folders(startedAt: string): { outDir: string; work: string; cleanUp: () => void } {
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
  return { outDir, work, cleanUp }
}

/** Everything once, then everything again, so a cap leaves the counts even. */
async function inRounds<T>(
  items: T[],
  opts: { runs: number; concurrency: number; caps: Caps; spent: () => Spend },
  one: (item: T, run: number) => Promise<void>,
): Promise<string | null> {
  const queue = Array.from({ length: opts.runs }, (_, i) =>
    items.map((item) => [item, i + 1] as const),
  ).flat()
  let stopped: string | null = null
  const lane = async () => {
    while (queue.length) {
      stopped ??= capReached(opts.spent(), opts.caps)
      if (stopped) return
      const [item, run] = queue.shift()!
      await one(item, run)
    }
  }
  await Promise.all(Array.from({ length: opts.concurrency }, lane))
  return stopped
}

interface Limits {
  runs: number
  concurrency: number
  timeoutMs: number
  caps: Caps
}

/** Ask the judge about conversations whose answers are known. No worker, no model on trial. */
async function checkJudge(file: string, credential: Credential, limits: Limits): Promise<void> {
  const items = knownItems(JSON.parse(readFileSync(file, 'utf8')))
  const startedAt = new Date().toISOString()
  const { outDir, work, cleanUp } = folders(startedAt)
  try {
    const answers: KnownAnswer[] = []
    const spent = () => answers.reduce<Spend>(addSpend, nothingSpent())
    const stopped = await inRounds(items, { ...limits, spent }, async (item, run) => {
      const answer: KnownAnswer = { item, run, judgement: null, ...nothingSpent() }
      try {
        const { question } = item
        answer.judgement = await askJudge(
          question,
          linesOf(item.entries),
          question.reference
            ? referenceLines(readFileSync(join(ROOT, question.reference), 'utf8'))
            : [],
          {
            ...{ credential, runDir: work, timeoutMs: limits.timeoutMs },
            maxUsd: () => Math.max(limits.caps.maxUsd - spent().costUsd, 0.01),
            spent: (spend) => Object.assign(answer, spend),
          },
        )
      } catch (error) {
        answer.error = messageOf(error)
      }
      answers.push(answer)
      const verdict = answer.judgement ? (isRight(answer) ? 'right' : 'WRONG') : 'error'
      console.info(
        `${verdict} ${item.id} ${run}/${limits.runs}  ${answer.judgement?.answer ?? answer.error?.slice(0, 300)}`,
      )
    })
    answers.sort((a, b) => a.run - b.run)
    const { tokens, all, costUsd } = totals(
      answers.map((a) => ({ ...a, side: { customer: nothingSpent(), judge: nothingSpent() } })),
    )
    const markdown = [
      `# Judge check, ${startedAt}`,
      '',
      `- Judge: \`${JUDGE_MODEL}\`, paid by: ${credential.kind}`,
      `- Tokens: ${all.toLocaleString('en-US')}, $${costUsd.toFixed(4)} at list prices`,
      ...(stopped ? [`- **Stopped early:** ${stopped}`] : []),
      '',
      renderKnown(answers, items, limits.runs),
    ].join('\n')
    writeFileSync(join(outDir, 'judge.md'), markdown)
    writeFileSync(
      join(outDir, 'judge.json'),
      `${JSON.stringify({ startedAt, model: JUDGE_MODEL, tokens, costUsd, stopped, answers }, null, 2)}\n`,
    )
    console.info(`\n${markdown.split('\n## ')[0]}\n${relative(ROOT, outDir)}/judge.md`)
    if (!answers.every(isRight)) process.exitCode = 1
  } finally {
    cleanUp()
  }
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      case: { type: 'string' },
      file: { type: 'string', default: KNOWN },
      runs: { type: 'string' },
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
  if (command !== 'run' && command !== 'judge')
    throw new Error('Usage: evals.ts list | run [options] | judge [options]')

  const runs = wholeOption('runs', values.runs ?? (command === 'judge' ? '5' : '10'), 1)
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
  // Read before anything is spent, so that a wrong path costs nothing.
  const references = new Map(
    cases
      .flatMap((c) => c.expect.judge.flatMap((question) => question.reference ?? []))
      .map((file) => [file, referenceLines(readFileSync(join(ROOT, file), 'utf8'))]),
  )
  const credential = readCredential(values.credential as CredentialKind, suite.credentials)
  if (command === 'judge')
    return checkJudge(values.file, credential, { runs, concurrency, timeoutMs, caps })
  const toolSearch = values['tool-search']
  const toolLoading = toolSearch ? 'search' : 'loaded'
  const server = String((readJson('fleet.json') as { slug?: string }).slug ?? 'app')

  const startedAt = new Date().toISOString()
  const { outDir, work, cleanUp } = folders(startedAt)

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
      // Not named after the case: the models are told their working directory.
      const runDir = mkdtempSync(join(work, 'r-'))
      const started = performance.now()
      const result: RunResult = {
        ...{ case: c.id, run, outcome: 'error', checks: [], judgements: [], calls: [] },
        ...{ answer: '', ...nothingSpent(), seconds: 0 },
        side: { customer: nothingSpent(), judge: nothingSpent() },
        ...{ model, credential: credential.kind, toolLoading, blockedHosts: [] },
        ...{ transcript: '', lines: '' },
      }
      const left = () =>
        Math.max(caps.maxUsd - totals(results).costUsd - totals([result]).costUsd, 0.01)
      const role = (who: 'customer' | 'judge'): RoleOptions => ({
        ...{ credential, runDir, timeoutMs, maxUsd: left },
        spent: (spend) => (result.side[who] = addSpend(result.side[who], spend)),
      })

      // What the person has sent so far; a customer adds to it after each reply.
      const sent = [c.prompt]
      const { customer } = c
      let customerError: unknown
      if (customer) result.customer = { messages: 1, stopped: null, reason: '' }
      const next: Next = async (output) => {
        const { problem, tokens, costUsd } = summarize(output, { server, model, toolSearch })
        Object.assign(result, { tokens, costUsd })
        if (problem) return null
        try {
          const entries = entriesOf(output, server, sent)
          const move = await askCustomer(customer!, entries, sent.length, role('customer'))
          if ('stop' in move) {
            result.customer = { messages: sent.length, stopped: move.stop, reason: move.reason }
            return null
          }
          sent.push(move.message)
          result.customer!.messages = sent.length
          return move.message
        } catch (error) {
          // Ends the session, so that its transcript is still saved.
          customerError = error
          return null
        }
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
        const session = await runClaude(
          {
            ...{ prompt: c.prompt, model, server, token, toolSearch, timeoutMs },
            mcpUrl: `${worker.origin}/mcp`,
            maxUsd: left(),
          },
          credential,
          runDir,
          customer && next,
        )
        const lines = linesOf(entriesOf(session.output, server, sent))
        Object.assign(result, { transcript: `${name}.jsonl`, lines: `${name}.txt` })
        writeFileSync(join(outDir, result.transcript), session.output)
        writeFileSync(join(outDir, result.lines), `${render(lines)}\n`)

        const summary = summarize(session.output, { server, model, toolSearch })
        claudeVersion ||= summary.claudeVersion
        Object.assign(result, {
          ...{ calls: summary.calls, answer: summary.answer },
          ...{ tokens: summary.tokens, costUsd: summary.costUsd },
          blockedHosts: worker.blocked(),
        })
        if (session.timedOut) throw new Error(`No answer within ${timeoutMs / 1000} s`)
        if (summary.problem) throw new Error(`${summary.problem} ${session.stderr}`.trim())
        if (customerError) throw customerError

        const db = worker.db(true)
        try {
          result.checks = grade(c.expect, summary.calls, (sql) => db.prepare(sql).all() as Row[])
        } finally {
          db.close()
        }
        // Code has the last word: the judge is not asked about a run that already failed.
        if (result.checks.every((check) => check.ok))
          for (const question of c.expect.judge) {
            const reference = references.get(question.reference ?? '') ?? []
            result.judgements.push(await askJudge(question, lines, reference, role('judge')))
          }
        result.outcome = outcomeOf(result.checks, result.judgements)
      } catch (error) {
        result.error = messageOf(error)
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

    const spent = () => totals(results)
    const stopped = await inRounds(cases, { runs, concurrency, caps, spent }, async (c, run) => {
      const result = await runOne(c, run)
      results.push(result)
      const missed = [
        ...result.checks.filter((check) => !check.ok).map((check) => check.name),
        ...result.judgements.filter((j) => !j.ok).map((j) => `${j.question} → ${j.answer}`),
      ]
      const why = result.error ?? missed.join('; ')
      const chat = result.customer
        ? `  ${result.customer.messages} messages, ${result.customer.stopped ?? 'broken off'}`
        : ''
      console.info(
        `${result.outcome.padEnd(6)} ${c.id} ${run}/${runs}  ${result.seconds} s${chat}${why ? `  ${why.slice(0, 300)}` : ''}`,
      )
    })
    results.sort((a, b) => a.case.localeCompare(b.case) || a.run - b.run)

    const git = (...args: string[]) =>
      spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' }).stdout.trim()
    const report: Report = {
      startedAt,
      commit:
        git('rev-parse', '--short', 'HEAD') + (git('status', '--porcelain') ? '+changes' : ''),
      ...{ claudeVersion, model, credential: credential.kind, toolLoading },
      side: { customer: CUSTOMER_MODEL, judge: JUDGE_MODEL },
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
    if (results.some((r) => r.judgements.length))
      writeFileSync(join(outDir, 'judgements.md'), renderJudgements(results))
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
