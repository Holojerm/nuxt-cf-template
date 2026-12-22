// A conversation as numbered lines, `12 | Assistant | text`: what the customer and the
// judge read, and what a person checks a verdict against. Pure.
//
// Every line of what somebody typed, or a tool returned, gets a number and a label of
// its own. So nothing inside a conversation can end it early or pass for the runner's
// own words, whatever line breaks or closing tags it holds.

import type { Entry } from './transcript'

export interface Line {
  /** Its number, or `R` and a number in a judge question's reference text. */
  id: string
  who: string
  text: string
  /** The tool a line belongs to; absent on what the person and the assistant said. */
  tool?: string
}

const split = (text: string) =>
  text.split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/).filter((line) => line.trim() !== '')

export function linesOf(entries: Entry[]): Line[] {
  const lines = entries.flatMap((entry): Omit<Line, 'id'>[] => {
    if (entry.from !== 'tool') {
      const who = entry.from === 'person' ? 'Person' : 'Assistant'
      return split(entry.text).map((text) => ({ who, text }))
    }
    const { name: tool, input, result, ok } = entry
    const label = ok ? 'Tool result' : 'Tool error'
    return [
      ...split(JSON.stringify(input ?? {}, null, 2)).map((text) => ({
        ...{ who: `Tool call ${tool}`, text, tool },
      })),
      ...split(result || '(empty)').map((text) => ({ who: `${label} ${tool}`, text, tool })),
    ]
  })
  return lines.map((line, i) => ({ id: String(i + 1), ...line }))
}

/** What the person saw: no tool call, no tool result. */
export const chatLines = (entries: Entry[]): Line[] =>
  linesOf(entries.filter((entry) => entry.from !== 'tool'))

export const referenceLines = (text: string): Line[] =>
  split(text).map((line, i) => ({ id: `R${i + 1}`, who: 'Reference', text: line }))

export const render = (lines: Line[]): string =>
  lines.map(({ id, who, text }) => `${id} | ${who} | ${text}`).join('\n')
