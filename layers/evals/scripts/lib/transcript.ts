// Reads a headless run's `stream-json` output: what the model called, what it said,
// what it cost, and whether the run can be graded at all. Pure.
//
// `problem` is the line between an error and a fail. A run that never reached the
// model, lost the server or had tools it should not have says nothing about the
// model, so it must not lower a score.

export interface ToolCall {
  /** The app's own name for the tool, without Claude Code's `mcp__<server>__`. */
  name: string
  input: unknown
  /** The tool answered without an error. */
  ok: boolean
}

export interface Tokens {
  input: number
  cacheWrite: number
  cacheRead: number
  output: number
}

export interface RunSummary {
  problem: string | null
  calls: ToolCall[]
  answer: string
  tokens: Tokens
  /** Claude Code's own estimate at list prices, whichever credential paid. */
  costUsd: number
  claudeVersion: string
}

interface Block {
  type: string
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
  errors?: string[]
  total_cost_usd?: number
  usage?: Record<string, unknown>
  permission_denials?: unknown[]
}

/** The one built-in tool a run may have, and only when it is testing tool search. */
export const TOOL_SEARCH = 'ToolSearch'

export const totalTokens = (t: Tokens) => t.input + t.cacheWrite + t.cacheRead + t.output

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

function problemOf(
  init: Line | undefined,
  result: Line | undefined,
  expected: { server: string; model: string; toolSearch: boolean },
): string | null {
  if (!init) return 'Claude Code did not start a session'
  const status = init.mcp_servers?.find((s) => s.name === expected.server)?.status
  if (status !== 'connected') return `The MCP server was ${status ?? 'missing'}, not connected`
  const others = init.mcp_servers!.filter((s) => s.name !== expected.server)
  if (others.length) return `Other MCP servers were loaded: ${others.map((s) => s.name).join(', ')}`
  const extra = (init.tools ?? []).filter(
    (tool) =>
      !tool.startsWith(`mcp__${expected.server}__`) &&
      !(expected.toolSearch && tool === TOOL_SEARCH),
  )
  if (extra.length) return `Built-in tools were loaded: ${extra.join(', ')}`
  if (init.model !== expected.model) return `Ran on ${init.model}, not ${expected.model}`
  if (!result) return 'The run ended without a result'
  if (result.is_error || result.subtype !== 'success')
    return `Claude Code stopped (${result.subtype === 'success' ? 'API error' : result.subtype}): ${(result.result ?? result.errors?.join('; ') ?? '').slice(0, 300)}`
  if (result.permission_denials?.length) return 'Claude Code refused a tool call'
  return null
}

export function summarize(
  output: string,
  expected: { server: string; model: string; toolSearch: boolean },
): RunSummary {
  const lines = parseLines(output)
  const init = lines.find((l) => l.type === 'system' && l.subtype === 'init')
  const result = lines.findLast((l) => l.type === 'result')
  const blocks = (type: string) =>
    lines
      .filter((l) => l.type === type)
      .flatMap((l) => (Array.isArray(l.message?.content) ? l.message.content : []))

  const results = new Map(
    blocks('user')
      .filter((b) => b.type === 'tool_result')
      .map((b) => [b.tool_use_id, !b.is_error]),
  )
  const prefix = `mcp__${expected.server}__`
  const calls = blocks('assistant')
    .filter((b) => b.type === 'tool_use' && b.name?.startsWith(prefix))
    .map((b) => ({
      name: b.name!.slice(prefix.length),
      input: b.input,
      ok: results.get(b.id) ?? false,
    }))

  const count = (key: string) => Number(result?.usage?.[key] ?? 0)
  return {
    problem: problemOf(init, result, expected),
    calls,
    answer: result?.result ?? '',
    tokens: {
      input: count('input_tokens'),
      cacheWrite: count('cache_creation_input_tokens'),
      cacheRead: count('cache_read_input_tokens'),
      output: count('output_tokens'),
    },
    costUsd: result?.total_cost_usd ?? 0,
    claudeVersion: init?.claude_code_version ?? '',
  }
}
