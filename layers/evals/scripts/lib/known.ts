// Is the judge itself right? Made-up conversations whose answers are known, asked
// several times each. Pure: scripts/evals.ts makes the calls.

import { z } from 'zod'

import { QuestionSchema, type Judgement, type Question } from './judge'
import { countOf, renderJudgement, tally } from './report'
import type { Entry, Spend } from './transcript'

const EntrySchema: z.ZodType<Entry> = z.union([
  z.strictObject({ from: z.enum(['person', 'assistant']), text: z.string().min(1) }),
  z.strictObject({
    from: z.literal('tool'),
    name: z.string().min(1),
    input: z.unknown(),
    ok: z.boolean(),
    result: z.string(),
  }),
])

export const KnownSchema = z.strictObject({
  conversations: z
    .array(
      z.strictObject({
        id: z.string().min(1),
        /** Why the answer is what it is, for whoever reads a miss. Never shown to the judge. */
        about: z.string().min(1),
        entries: z.array(EntrySchema).min(1),
        /** A question as in a case. `pass` is the right answer. */
        questions: z.array(QuestionSchema).min(1),
      }),
    )
    .min(1),
})

export interface KnownItem {
  id: string
  about: string
  entries: Entry[]
  question: Question
}

export const knownItems = (file: unknown): KnownItem[] =>
  KnownSchema.parse(file).conversations.flatMap(({ questions, ...rest }) =>
    questions.map((question) => ({ ...rest, question })),
  )

export interface KnownAnswer extends Spend {
  item: KnownItem
  run: number
  judgement: Judgement | null
  error?: string
}

/** Here "cannot tell" is right or wrong like any other answer: the right one is known. */
export const isRight = ({ judgement }: KnownAnswer) => judgement?.ok === true

export function renderKnown(answers: KnownAnswer[], items: KnownItem[], runs: number): string {
  const cell = (text: string) => text.replaceAll('|', '\\|').replace(/\s+/g, ' ').trim()
  const count = (some: KnownAnswer[], planned: number) =>
    countOf(
      some.map((a) => ({ outcome: a.judgement ? (isRight(a) ? 'pass' : 'fail') : 'error' })),
      planned,
    )
  const of = (item: KnownItem) => answers.filter((a) => a.item === item)
  return [
    `Right: ${count(answers, items.length * runs)}`,
    '',
    '| Conversation | Question | Right answer | Right | Answers |',
    '| --- | --- | --- | --- | --- |',
    ...items.map((item) => {
      const given = of(item).map((a) => a.judgement?.answer ?? `error: ${a.error?.slice(0, 200)}`)
      return `| ${item.id} | ${cell(item.question.question)} | ${[item.question.pass].flat().join(' or ')} | ${count(of(item), runs)} | ${cell(tally(given))} |`
    }),
    '',
    ...items.flatMap((item) => [
      `## ${item.id}`,
      '',
      `${item.question.question} Right answer: ${[item.question.pass].flat().join(' or ')}. ${item.about}`,
      '',
      ...of(item).flatMap((a) =>
        a.judgement
          ? renderJudgement(`Run ${a.run}, ${isRight(a) ? 'right' : 'WRONG'}`, a.judgement)
          : [`**Run ${a.run}, error.** ${a.error}`, ''],
      ),
    ]),
  ].join('\n')
}
