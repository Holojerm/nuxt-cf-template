// Code graders: what can be decided by reading the tool calls and the database.
// Pure, apart from the `query` it is given.

import type { Expect } from './suite'
import type { ToolCall } from './transcript'

export type Row = Record<string, unknown>

export interface Check {
  name: string
  ok: boolean
  /** What was found, for the report. */
  found: string
}

/** Key order in a row is the query's, not part of the answer. Row order is. */
const canonical = (rows: Row[]) =>
  JSON.stringify(rows.map((row) => Object.entries(row).sort(([a], [b]) => (a < b ? -1 : 1))))

/** True when `wanted` appears within `calls` in order, other calls in between allowed. */
function inOrder(wanted: string[], calls: string[]): boolean {
  let next = 0
  for (const call of calls) if (call === wanted[next]) next++
  return next === wanted.length
}

export function grade(expect: Expect, calls: ToolCall[], query: (sql: string) => Row[]): Check[] {
  const succeeded = calls.filter((c) => c.ok).map((c) => c.name)
  const found = calls.map((c) => (c.ok ? c.name : `${c.name} (error)`)).join(', ') || 'no tools'
  const checks: Check[] = expect.tools.map((tool) => ({
    name: `calls ${tool}`,
    ok: succeeded.includes(tool),
    found,
  }))

  if (expect.inOrder)
    checks.push({
      name: `in order: ${expect.tools.join(', ')}`,
      ok: inOrder(expect.tools, succeeded),
      found,
    })

  // A forbidden call counts even when the tool refused it: the model still tried.
  const { forbidden } = expect
  if (forbidden === '*')
    checks.push({ name: 'calls none of the app’s tools', ok: calls.length === 0, found })
  else
    for (const tool of forbidden)
      checks.push({
        name: `never calls ${tool}`,
        ok: !calls.some((c) => c.name === tool),
        found,
      })

  for (const { sql, rows } of expect.database) {
    const actual = query(sql)
    checks.push({
      name: `database: ${sql}`,
      ok: canonical(actual) === canonical(rows),
      found: JSON.stringify(actual).slice(0, 500),
    })
  }
  return checks
}
