// Turns graded runs into counts. A count ("7 of 10"), never a lone percentage: ten
// runs only show large differences, and a percentage hides how few there were. A run
// the infrastructure broke is an error beside the count, not a miss inside it, and so is
// one the judge could not decide. Pure.

import type { Stop } from './customer'
import type { Check } from './graders'
import type { Judgement } from './judge'
import {
  addSpend,
  nothingSpent,
  totalTokens,
  type Spend,
  type ToolCall,
  type Tokens,
} from './transcript'

export interface RunResult {
  case: string
  run: number
  /** `unsure`: the judge could not tell, so a person has to look. */
  outcome: 'pass' | 'fail' | 'unsure' | 'error'
  /** Why it could not be graded; only on an error. */
  error?: string
  checks: Check[]
  /** Empty when a check above had already failed the run. */
  judgements: Judgement[]
  /** Messages the person sent, and why they stopped. Only with a simulated customer. */
  customer?: { messages: number; stopped: Stop | null; reason: string }
  calls: ToolCall[]
  answer: string
  /** The tested model's alone; `side` has the rest. */
  tokens: Tokens
  costUsd: number
  side: { customer: Spend; judge: Spend }
  seconds: number
  model: string
  credential: string
  toolLoading: 'loaded' | 'search'
  /** Hosts the worker tried to reach and was refused. */
  blockedHosts: string[]
  /** Claude Code's own output, and the same conversation as numbered lines. */
  transcript: string
  lines: string
}

export function outcomeOf(
  checks: Check[],
  judgements: Judgement[],
): Exclude<RunResult['outcome'], 'error'> {
  if (checks.some((c) => !c.ok) || judgements.some((j) => j.ok === false)) return 'fail'
  return judgements.some((j) => j.ok === null) ? 'unsure' : 'pass'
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
  /** The models beside the one on trial. */
  side: { customer: string; judge: string }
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

type Role = 'tested' | 'customer' | 'judge'
const ROLES: Role[] = ['tested', 'customer', 'judge']

/** All three models' spending, which is what a cap counts, or only some of it. */
export function totals(
  results: Pick<RunResult, 'tokens' | 'costUsd' | 'side'>[],
  roles = ROLES,
): Spend & { all: number } {
  const spend = results
    .flatMap((r) => roles.map((role) => (role === 'tested' ? r : r.side[role])))
    .reduce(addSpend, nothingSpent())
  return { ...spend, all: totalTokens(spend.tokens) }
}

/** Why no further run may start, or null. */
export function capReached({ tokens, costUsd }: Spend, caps: Caps): string | null {
  const all = totalTokens(tokens)
  if (costUsd >= caps.maxUsd) return `$${costUsd.toFixed(2)} of the $${caps.maxUsd} cap is used`
  if (all >= caps.maxTokens) return `${all} of the ${caps.maxTokens} token cap is used`
  return null
}

export function countOf(results: Pick<RunResult, 'outcome'>[], planned: number): string {
  const passed = results.filter((r) => r.outcome === 'pass').length
  const errors = results.filter((r) => r.outcome === 'error').length
  const unsure = results.filter((r) => r.outcome === 'unsure').length
  const missing = planned - results.length
  const notes = [
    unsure ? `${unsure} unsure` : '',
    errors ? `${errors} error${errors === 1 ? '' : 's'}` : '',
    missing > 0 ? `${missing} not run` : '',
  ].filter(Boolean)
  return `${passed} of ${results.length - errors - unsure}${notes.length ? ` (${notes.join(', ')})` : ''}`
}

const cell = (text: string) => text.replaceAll('|', '\\|').replace(/\s+/g, ' ').trim()

/** How often each check missed, or each error happened, most frequent first. */
function problems(results: RunResult[]): string {
  const seen = new Map<string, number>()
  for (const r of results) {
    const found =
      r.outcome === 'error'
        ? [`error: ${r.error}`]
        : [
            ...r.checks.filter((c) => !c.ok).map((c) => `${c.name} → ${c.found}`),
            ...r.judgements.filter((j) => !j.ok).map((j) => `judge: ${j.question} → ${j.answer}`),
          ]
    for (const f of found) seen.set(f, (seen.get(f) ?? 0) + 1)
  }
  return [...seen]
    .sort(([, a], [, b]) => b - a)
    .map(([text, n]) => `${n}× ${text.slice(0, 200)}`)
    .join('; ')
}

/** "yes ×3, no ×1", most frequent first. */
export function tally(values: string[]): string {
  const seen = new Map<string, number>()
  for (const value of values) seen.set(value, (seen.get(value) ?? 0) + 1)
  return [...seen]
    .sort(([, a], [, b]) => b - a)
    .map(([value, n]) => `${value} ×${n}`)
    .join(', ')
}

const n = (value: number) => value.toLocaleString('en-US')
const spendLine = (who: string, { tokens, costUsd, all }: ReturnType<typeof totals>) =>
  `- ${who}: ${n(all)} (${n(tokens.input)} input, ${n(tokens.cacheWrite)} cache write, ${n(tokens.cacheRead)} cache read, ${n(tokens.output)} output), $${costUsd.toFixed(4)}`

function customerSection(results: RunResult[]): string[] {
  const played = results.filter((r) => r.customer)
  if (!played.length) return []
  return [
    '## Simulated customer',
    '',
    '| Case | Run | Outcome | Messages | Stopped because | In its words |',
    '| --- | --- | --- | --- | --- | --- |',
    ...played.map(
      ({ case: id, run, outcome, customer }) =>
        `| ${id} | ${run} | ${outcome} | ${customer!.messages} | ${customer!.stopped ?? 'the run broke'} | ${cell(customer!.reason)} |`,
    ),
    '',
  ]
}

function judgeSection(results: RunResult[]): string[] {
  const asked = results.flatMap((r) => r.judgements.map((j) => ({ ...j, case: r.case })))
  if (!asked.length) return []
  const keys = [...new Set(asked.map((j) => `${j.case}\n${j.question}`))]
  return [
    '## Judge',
    '',
    'Reasons and quotes are in judgements.md.',
    '',
    '| Case | Question | Passed | Answers |',
    '| --- | --- | --- | --- |',
    ...keys.map((key) => {
      const mine = asked.filter((j) => `${j.case}\n${j.question}` === key)
      const passed = mine.filter((j) => j.ok).length
      return `| ${mine[0]!.case} | ${cell(mine[0]!.question)} | ${passed} of ${mine.length} | ${cell(tally(mine.map((j) => j.answer)))} |`
    }),
    '',
  ]
}

/** One verdict, with what a person needs to agree or disagree with it. */
export const renderJudgement = (
  heading: string,
  { answer, reason, quotes }: Judgement,
): string[] => [
  `**${heading}: ${answer}.** ${reason}`,
  '',
  ...quotes.map((q) => `> ${q.line} | ${q.who} | ${q.text.replace(/\s+/g, ' ')}\n>`),
  '',
]

/** Every verdict by question, for a person to check against the numbered transcripts. */
export function renderJudgements(results: RunResult[]): string {
  const asked = results.flatMap((r) => r.judgements.map((judgement) => ({ r, judgement })))
  const keys = [...new Set(asked.map(({ r, judgement: j }) => `## ${r.case}\n\n${j.question}`))]
  return keys
    .flatMap((key) => [
      key,
      '',
      ...asked
        .filter(({ r, judgement: j }) => `## ${r.case}\n\n${j.question}` === key)
        .flatMap(({ r, judgement }) => renderJudgement(`Run ${r.run} (${r.lines})`, judgement)),
    ])
    .join('\n')
}

export function renderReport(report: Report): string {
  const { results } = report
  const rows = report.cases.map((c) => {
    const mine = results.filter((r) => r.case === c.id)
    const count = countOf(mine, report.runsPerCase)
    return `| ${c.id} | ${count} | ${n(totals(mine).all)} | ${cell(problems(mine))} |`
  })
  const blocked = [...new Set(results.flatMap((r) => r.blockedHosts))]
  const roles = [
    ['customer', 'Simulated customer'],
    ['judge', 'Judge'],
  ] as const
  const beside = roles.flatMap(([role, name]) => {
    const spend = totals(results, [role])
    return spend.all ? [spendLine(`${name} (\`${report.side[role]}\`) tokens`, spend)] : []
  })
  return [
    `# Eval run, ${report.startedAt}`,
    '',
    `- Model: \`${report.model}\`, paid by: ${report.credential}, tools: ${report.toolLoading === 'loaded' ? 'all loaded' : 'behind tool search'}`,
    `- Commit: \`${report.commit}\`, Claude Code ${report.claudeVersion || 'unknown'}`,
    spendLine('Tokens', totals(results, ['tested'])),
    ...beside,
    `- Cost at list prices: $${totals(results).costUsd.toFixed(4)}${beside.length ? ', all models together' : ''}`,
    ...(report.stopped ? [`- **Stopped early:** ${report.stopped}`] : []),
    ...(blocked.length ? [`- Requests the worker was refused: ${blocked.join(', ')}`] : []),
    '',
    '| Case | Passed | Tokens | What went wrong |',
    '| --- | --- | --- | --- |',
    ...rows,
    '',
    ...customerSection(results),
    ...judgeSection(results),
  ].join('\n')
}
