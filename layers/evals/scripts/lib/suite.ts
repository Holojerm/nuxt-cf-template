// What an eval asks and what counts as passing. Two sources, one shape:
//
//   mcp/listing.json › testCases   the prompts a directory reviewer runs. A positive
//                                  case passes when its tools ran; a negative one
//                                  when none of the app's tools did.
//   evals/suite.json               the fork's own cases, and stricter expectations
//                                  for the listing's.
//
// Pure functions: scripts/evals.ts reads the files.

import { z } from 'zod'

import { CustomerSchema, type Customer } from './customer'
import { QuestionSchema } from './judge'

/**
 * No defaults here: they would survive `.partial()`-style merging and let a listing
 * override that sets one field silently empty the others. `complete()` adds them.
 */
const ExpectSchema = z.strictObject({
  /** Tools that must each succeed at least once. */
  tools: z.array(z.string().min(1)).optional(),
  /** The tools above must succeed in the order they are listed. */
  inOrder: z.boolean().optional(),
  /** Tools that must not be called, or "*" for any of the app's. */
  forbidden: z.union([z.literal('*'), z.array(z.string().min(1))]).optional(),
  /** Read-only queries on the run's own database, each with the exact rows it must return. */
  database: z
    .array(
      z.strictObject({
        sql: z.string().min(1),
        rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()]))),
      }),
    )
    .optional(),
  /** Only what code cannot decide. Asked once every check above has passed. */
  judge: z.array(QuestionSchema).optional(),
})
type PartialExpect = z.infer<typeof ExpectSchema>
export type Expect = Required<PartialExpect>

/** A case that checks nothing would pass every time, so it is refused. */
function complete(id: string, given: PartialExpect): Expect {
  const expect = { tools: [], inOrder: false, forbidden: [], database: [], judge: [], ...given }
  const { tools, forbidden, database, judge } = expect
  if (![tools, forbidden, database, judge].some((checks) => checks.length))
    throw new Error(`Eval case ${id} checks nothing`)
  return expect
}

const CaseId = z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'lowercase words joined by hyphens')

export const SuiteSchema = z.strictObject({
  /** `users.id` of the account evals/seed.sql creates and every run signs in as. */
  user: z.string().min(1),
  /** Vars the worker needs to work. Every other var is blank. No live key, no public URL. */
  vars: z.record(z.string(), z.string()).default({}),
  /** 1Password references for the two ways to pay (scripts/lib/credential.ts). */
  credentials: z
    .strictObject({ subscription: z.string().optional(), 'api-key': z.string().optional() })
    .default({}),
  /** Extra expectations for a listing case, by its id. */
  listing: z.record(CaseId, ExpectSchema).default({}),
  cases: z
    .array(
      z.strictObject({
        id: CaseId,
        prompt: z.string().min(1),
        /** Someone to carry on the chat after `prompt`. Without one the run is a single message. */
        customer: CustomerSchema.optional(),
        expect: ExpectSchema,
      }),
    )
    .default([]),
})
export type Suite = z.infer<typeof SuiteSchema>

/** The part of mcp/listing.json read here; `bun run mcp:check` holds the file to its schema. */
const ListingCasesSchema = z.object({
  testCases: z.object({
    positive: z
      .array(z.object({ description: z.string(), prompt: z.string(), tools: z.array(z.string()) }))
      .default([]),
    negative: z.array(z.object({ description: z.string(), prompt: z.string() })).default([]),
  }),
})

export interface EvalCase {
  id: string
  prompt: string
  customer?: Customer | undefined
  expect: Expect
}

const slug = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')

export function casesOf(listing: unknown, suite: Suite): EvalCase[] {
  const { positive, negative } = ListingCasesSchema.parse(listing).testCases
  const listed = [
    ...positive.map((c) => ({ ...c, expect: { tools: c.tools } })),
    ...negative.map((c) => ({ ...c, expect: { forbidden: '*' as const } })),
  ].map(({ description, prompt, expect }) => {
    const id = slug(description)
    return { id, prompt, expect: complete(id, { ...expect, ...suite.listing[id] }) }
  })

  const unknown = Object.keys(suite.listing).filter((id) => !listed.some((c) => c.id === id))
  if (unknown.length)
    throw new Error(`evals/suite.json › listing names no listing case: ${unknown.join(', ')}`)
  const own = suite.cases.map((c) => ({ ...c, expect: complete(c.id, c.expect) }))
  const cases = [...listed, ...own]
  const ids = cases.map((c) => c.id)
  const twice = ids.find((id, i) => ids.indexOf(id) !== i)
  if (twice) throw new Error(`Two eval cases are called ${twice}`)
  return cases
}
