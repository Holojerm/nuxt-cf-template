// The two models around the one on trial, each asked one thing at a time in a session
// of its own: the customer for its next message, the judge for one answer.

import { z } from 'zod'

import { askClaude } from './claude'
import type { Credential } from './credential'
import {
  CUSTOMER_MODEL,
  customerPrompt,
  customerSystem,
  MoveSchema,
  nextMove,
  type Customer,
  type Move,
} from './customer'
import {
  answerSchema,
  CANNOT_TELL,
  JUDGE_MODEL,
  JUDGE_SYSTEM,
  judgePrompt,
  linesFor,
  readJudgement,
  type Judgement,
  type Question,
} from './judge'
import type { Line } from './lines'
import { readStructured, type Entry, type Spend } from './transcript'

export interface RoleOptions {
  credential: Credential
  runDir: string
  timeoutMs: number
  /** What this call may still cost. */
  maxUsd: () => number
  /** Called before an answer is read, so that a bad one is paid for too. */
  spent: (spend: Spend) => void
}

async function askFor(
  who: string,
  ask: { model: string; system: string; prompt: string; schema: z.ZodType },
  opts: RoleOptions,
): Promise<unknown> {
  // Claude Code's validator does not know the draft that Zod names here.
  const { $schema: _, ...schema } = z.toJSONSchema(ask.schema)
  const { timeoutMs } = opts
  const session = await askClaude(
    { ...ask, schema, timeoutMs, maxUsd: opts.maxUsd() },
    opts.credential,
    opts.runDir,
  )
  const { problem, value, tokens, costUsd } = readStructured(session.output, ask.model)
  opts.spent({ tokens, costUsd })
  if (session.timedOut) throw new Error(`${who}: no answer within ${timeoutMs / 1000} s`)
  if (problem) throw new Error(`${who}: ${problem} ${session.stderr}`.trim())
  return value
}

export async function askCustomer(
  customer: Customer,
  entries: Entry[],
  sent: number,
  opts: RoleOptions,
): Promise<Move> {
  const value = await askFor(
    'The customer',
    {
      ...{ model: CUSTOMER_MODEL, schema: MoveSchema },
      ...{ system: customerSystem(customer), prompt: customerPrompt(entries) },
    },
    opts,
  )
  return nextMove(customer, sent, value)
}

export async function askJudge(
  question: Question,
  all: Line[],
  reference: Line[],
  opts: RoleOptions,
): Promise<Judgement> {
  const lines = linesFor(question, all)
  // Nothing to read, for instance because the tool in question never ran.
  if (!lines.length)
    return {
      ...{ question: question.question, answer: CANNOT_TELL, quotes: [] },
      reason: 'The conversation has no line this question may look at.',
      ok: [question.pass].flat().includes(CANNOT_TELL) || null,
    }
  const value = await askFor(
    'The judge',
    {
      ...{ model: JUDGE_MODEL, schema: answerSchema(question), system: JUDGE_SYSTEM },
      prompt: judgePrompt(question, lines, reference),
    },
    opts,
  )
  return readJudgement(question, [...lines, ...reference], value)
}
