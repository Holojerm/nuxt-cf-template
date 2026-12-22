// Reads a headless run's `stream-json` output: what the model called, what it said,
// what it cost, and whether the run can be graded at all. Pure.
//
// `problem` is the line between an error and a fail. A run that never reached the
// model, lost the server or had tools it should not have says nothing about the
// model, so it must not lower a score.
//
// A session with a simulated customer has one `init` and one `result` line per reply.
// `usage` counts that reply, `total_cost_usd` the whole session so far.

export interface ToolCall {
  /** The app's own name for the tool, without Claude Code's `mcp__<server>__`. */
  name: string
  input: unknown
  /** The tool answered without an error. */
  ok: boolean
}

/** One thing that was said or done, in order. */
export type Entry =
  | { from: 'person' | 'assistant'; text: string }
  | { from: 'tool'; name: string; input: unknown; ok: boolean; result: string }

export interface Tokens {
  input: number
  cacheWrite: number
  cacheRead: number
  output: number
}

export interface Spend {
  tokens: Tokens
  /** Claude Code's own estimate at list prices, whichever credential paid. */
  costUsd: number
}

export interface RunSummary extends Spend {
  problem: string | null
  calls: ToolCall[]
  answer: string
  claudeVersion: string
}

interface Block {
  type: string
  text?: string
  content?: Block[] | string
  id?: string
  name?: string
  input?: unknown
  tool_use_id?: string
  is_error?: boolean
}
interface Line {
  type?: string
  subtype?: string
  tools?: string[]
  mcp_servers?: { name: string; status: string }[]
  model?: string
  claude_code_version?: string
  message?: { content?: Block[] | string }
  is_error?: boolean
  result?: string
  structured_output?: unknown
  stop_reason?: string
  errors?: string[]
  total_cost_usd?: number
  usage?: Record<string, unknown>
  permission_denials?: unknown[]
}

/** The one built-in tool a run may have, and only when it is testing tool search. */
export const TOOL_SEARCH = 'ToolSearch'
/** How Claude Code collects an answer that has to fit a schema. */
const STRUCTURED_OUTPUT = 'StructuredOutput'

export const totalTokens = (t: Tokens) => t.input + t.cacheWrite + t.cacheRead + t.output
export const nothingSpent = (): Spend => ({
  tokens: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 },
  costUsd: 0,
})
export function addSpend(a: Spend, b: Spend): Spend {
  const tokens = { ...a.tokens }
  for (const key of Object.keys(tokens) as (keyof Tokens)[]) tokens[key] += b.tokens[key]
  return { tokens, costUsd: a.costUsd + b.costUsd }
}

function parseLines(output: string): Line[] {
  return output.split('\n').flatMap((line) => {
    if (!line.startsWith('{')) return []
    try {
      return [JSON.parse(line) as Line]
    } catch {
      return [] // A line cut short by a killed process.
    }
  })
}

interface Expected {
  /** The one MCP server, or null for a session that must have none. */
  server: string | null
  model: string
  /** Built-in tools it may have. */
  builtIn: string[]
  /** Local servers it was given (session.ts). Each has to be connected. */
  localServers?: string[]
}

const isInit = (line: Line) => line.type === 'system' && line.subtype === 'init'

/** True for the line that ends a reply. Parsed, since a tool's input may hold the same words. */
export const endsReply = (line: string) => parseLines(line)[0]?.type === 'result'

function initProblem(
  init: Line,
  { server, model, builtIn, localServers = [] }: Expected,
): string | null {
  const servers = init.mcp_servers ?? []
  if (server !== null) {
    const status = servers.find((s) => s.name === server)?.status
    if (status !== 'connected') return `The MCP server was ${status ?? 'missing'}, not connected`
  }
  for (const name of localServers) {
    const status = servers.find((s) => s.name === name)?.status
    if (status !== 'connected') return `The local server ${name} was ${status ?? 'missing'}`
  }
  const known = [server, ...localServers]
  const others = servers.filter((s) => !known.includes(s.name))
  if (others.length) return `Other MCP servers were loaded: ${others.map((s) => s.name).join(', ')}`
  const extra = (init.tools ?? []).filter(
    (tool) =>
      !known.some((name) => name !== null && tool.startsWith(`mcp__${name}__`)) &&
      !builtIn.includes(tool),
  )
  if (extra.length) return `Built-in tools were loaded: ${extra.join(', ')}`
  if (init.model !== model) return `Ran on ${init.model}, not ${model}`
  return null
}

function resultProblem(result: Line): string | null {
  if (result.is_error || result.subtype !== 'success')
    return `Claude Code stopped (${result.subtype === 'success' ? 'API error' : result.subtype}): ${(result.result ?? result.errors?.join('; ') ?? '').slice(0, 300)}`
  if (result.permission_denials?.length) return 'Claude Code refused a tool call'
  return null
}

/** The first thing wrong in any reply. */
function problemOf(lines: Line[], expected: Expected): string | null {
  const inits = lines.filter(isInit)
  const results = lines.filter((l) => l.type === 'result')
  if (!inits.length) return 'Claude Code did not start a session'
  const first = <T>(all: T[], check: (one: T) => string | null) =>
    all.map(check).find((problem) => problem !== null) ?? null
  return (
    first(inits, (init) => initProblem(init, expected)) ??
    first(results, resultProblem) ??
    (results.length < inits.length ? 'The run ended without a result' : null)
  )
}

function spendOf(lines: Line[]): Spend {
  const results = lines.filter((l) => l.type === 'result')
  const count = (key: string) => results.reduce((sum, r) => sum + Number(r.usage?.[key] ?? 0), 0)
  return {
    tokens: {
      input: count('input_tokens'),
      cacheWrite: count('cache_creation_input_tokens'),
      cacheRead: count('cache_read_input_tokens'),
      output: count('output_tokens'),
    },
    costUsd: results.at(-1)?.total_cost_usd ?? 0,
  }
}

const blocksOf = (line: Line): Block[] =>
  Array.isArray(line.message?.content) ? line.message.content : []

function toolResults(lines: Line[]): Map<string | undefined, Block> {
  return new Map(
    lines
      .filter((l) => l.type === 'user')
      .flatMap(blocksOf)
      .filter((b) => b.type === 'tool_result')
      .map((b) => [b.tool_use_id, b]),
  )
}

const textOf = (content: Block['content']): string =>
  typeof content === 'string'
    ? content
    : (content ?? []).map((b) => (b.type === 'text' ? (b.text ?? '') : `[${b.type}]`)).join('\n')

/**
 * The conversation: what the person sent (Claude Code does not repeat it, so the caller
 * passes it), what the assistant said, and what the app's tools were given and returned.
 */
export function entriesOf(output: string, server: string, sent: string[]): Entry[] {
  const lines = parseLines(output)
  const results = toolResults(lines)
  const prefix = `mcp__${server}__`
  const person = (text: string | undefined): Entry[] =>
    text === undefined ? [] : [{ from: 'person', text }]
  let replies = 0
  return [
    ...person(sent[0]),
    ...lines.flatMap((line): Entry[] => {
      if (line.type === 'result') return person(sent[++replies])
      if (line.type !== 'assistant') return []
      return blocksOf(line).flatMap((block): Entry[] => {
        if (block.type === 'text') return [{ from: 'assistant', text: block.text ?? '' }]
        if (block.type !== 'tool_use' || !block.name?.startsWith(prefix)) return []
        const result = results.get(block.id)
        return [
          {
            ...{ from: 'tool', name: block.name.slice(prefix.length), input: block.input },
            ...{ ok: result ? !result.is_error : false, result: textOf(result?.content) },
          },
        ]
      })
    }),
  ]
}

/** A session that had to answer once, to a schema: the customer's and the judge's. */
export function readStructured(
  output: string,
  model: string,
): Spend & { problem: string | null; value: unknown } {
  const lines = parseLines(output)
  const result = lines.findLast((l) => l.type === 'result')
  const problem =
    problemOf(lines, { server: null, model, builtIn: [STRUCTURED_OUTPUT] }) ??
    (result?.stop_reason === 'refusal' || result?.structured_output === undefined
      ? `Gave no structured answer (${result?.stop_reason}): ${(result?.result ?? '').slice(0, 300)}`
      : null)
  return { ...spendOf(lines), problem, value: result?.structured_output }
}

export function summarize(
  output: string,
  expected: { server: string; model: string; toolSearch: boolean; localServers?: string[] },
): RunSummary {
  const { server, model, toolSearch, localServers = [] } = expected
  const lines = parseLines(output)
  const results = toolResults(lines)
  const prefix = `mcp__${server}__`
  const calls = lines
    .filter((l) => l.type === 'assistant')
    .flatMap(blocksOf)
    .filter((b) => b.type === 'tool_use' && b.name?.startsWith(prefix))
    .map((b) => {
      const result = results.get(b.id)
      return {
        name: b.name!.slice(prefix.length),
        input: b.input,
        ok: result ? !result.is_error : false,
      }
    })
  return {
    problem: problemOf(lines, {
      ...{ server, model, localServers },
      builtIn: toolSearch ? [TOOL_SEARCH] : [],
    }),
    calls,
    answer: lines.findLast((l) => l.type === 'result')?.result ?? '',
    ...spendOf(lines),
    claudeVersion: lines.find(isInit)?.claude_code_version ?? '',
  }
}
