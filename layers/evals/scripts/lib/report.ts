// Turns graded runs into counts. A count ("7 of 10"), never a lone percentage: ten
// runs only show large differences, and a percentage hides how few there were. A run
// the infrastructure broke is an error beside the count, not a miss inside it. Pure.

import type { Check } from './graders'
import type { ToolCall, Tokens } from './transcript'

export interface RunResult {
  case: string
  run: number
  outcome: 'pass' | 'fail' | 'error'
  /** Why it could not be graded; only on an error. */
  error?: string
  checks: Check[]
  calls: ToolCall[]
  answer: string
  tokens: Tokens
  costUsd: number
  seconds: number
  model: string
  credential: string
  toolLoading: 'loaded' | 'search'
  /** Hosts the worker tried to reach and was refused. */
  blockedHosts: string[]
  transcript: string
}

export interface Caps {
  maxUsd: number
  maxTokens: number
}

export interface Report {
  startedAt: string
  commit: string
  claudeVersion: string
  model: string
  credential: string
  toolLoading: 'loaded' | 'search'
  runsPerCase: number
  caps: Caps
  /** Set when a cap ended the run early. */
  stopped: string | null
  worker: { blankVars: string[]; setVars: string[]; droppedConfig: string[] }
  cases: { id: string; prompt: string }[]
  results: RunResult[]
}

export function totals(results: RunResult[]): { tokens: Tokens; all: number; costUsd: number } {
  const tokens: Tokens = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }
  let costUsd = 0
  for (const r of results) {
    for (const key of Object.keys(tokens) as (keyof Tokens)[]) tokens[key] += r.tokens[key]
    costUsd += r.costUsd
  }
  return { tokens, all: Object.values(tokens).reduce((a, b) => a + b, 0), costUsd }
}

/** Why no further run may start, or null. */
export function capReached(results: RunResult[], caps: Caps): string | null {
  const { all, costUsd } = totals(results)
  if (costUsd >= caps.maxUsd) return `$${costUsd.toFixed(2)} of the $${caps.maxUsd} cap is used`
  if (all >= caps.maxTokens) return `${all} of the ${caps.maxTokens} token cap is used`
  return null
}

export function countOf(results: RunResult[], planned: number): string {
  const passed = results.filter((r) => r.outcome === 'pass').length
  const errors = results.filter((r) => r.outcome === 'error').length
  const missing = planned - results.length
  const notes = [
    errors ? `${errors} error${errors === 1 ? '' : 's'}` : '',
    missing > 0 ? `${missing} not run` : '',
  ].filter(Boolean)
  return `${passed} of ${results.length - errors}${notes.length ? ` (${notes.join(', ')})` : ''}`
}

const cell = (text: string) => text.replaceAll('|', '\\|').replace(/\s+/g, ' ').trim()

/** How often each check missed, or each error happened, most frequent first. */
function problems(results: RunResult[]): string {
  const seen = new Map<string, number>()
  for (const r of results) {
    const found =
      r.outcome === 'error'
        ? [`error: ${r.error}`]
        : r.checks.filter((c) => !c.ok).map((c) => `${c.name} → ${c.found}`)
    for (const f of found) seen.set(f, (seen.get(f) ?? 0) + 1)
  }
  return [...seen]
    .sort(([, a], [, b]) => b - a)
    .map(([text, n]) => `${n}× ${text.slice(0, 200)}`)
    .join('; ')
}

export function renderReport(report: Report): string {
  const { tokens, all, costUsd } = totals(report.results)
  const n = (value: number) => value.toLocaleString('en-US')
  const rows = report.cases.map((c) => {
    const mine = report.results.filter((r) => r.case === c.id)
    const count = countOf(mine, report.runsPerCase)
    return `| ${c.id} | ${count} | ${n(totals(mine).all)} | ${cell(problems(mine))} |`
  })
  const blocked = [...new Set(report.results.flatMap((r) => r.blockedHosts))]
  return [
    `# Eval run, ${report.startedAt}`,
    '',
    `- Model: \`${report.model}\`, paid by: ${report.credential}, tools: ${report.toolLoading === 'loaded' ? 'all loaded' : 'behind tool search'}`,
    `- Commit: \`${report.commit}\`, Claude Code ${report.claudeVersion || 'unknown'}`,
    `- Tokens: ${n(all)} (${n(tokens.input)} input, ${n(tokens.cacheWrite)} cache write, ${n(tokens.cacheRead)} cache read, ${n(tokens.output)} output)`,
    `- Cost at list prices: $${costUsd.toFixed(4)}`,
    ...(report.stopped ? [`- **Stopped early:** ${report.stopped}`] : []),
    ...(blocked.length ? [`- Requests the worker was refused: ${blocked.join(', ')}`] : []),
    '',
    '| Case | Passed | Tokens | What went wrong |',
    '| --- | --- | --- | --- |',
    ...rows,
    '',
  ].join('\n')
}
