// The directory-review demo, written from mcp/listing.json: the test cases a
// reviewer will run are exactly the ones the video shows, in the same words.
// `demo review` writes it to demos/<ui>-review.json; edit the copy, not this.
//
// Pure: no fs, so the workerd test pool can import it.

import type { Spec, Step } from './spec'

type TestCase = { description: string; prompt: string; tools?: string[]; expected?: string }

export type ListingInput = {
  appName: string
  listing: {
    url: string
    reviewAccount?: string
    testCases: { positive: TestCase[]; negative?: TestCase[] }
  }
}

const UI = {
  chatgpt: { label: 'ChatGPT', url: 'https://chatgpt.com/' },
  claude: { label: 'Claude', url: 'https://claude.ai/new' },
} as const

export function reviewSpec(input: ListingInput, ui: keyof typeof UI = 'chatgpt'): Spec {
  const { appName, listing } = input
  const { label } = UI[ui]
  const positive = listing.testCases.positive
  if (!positive.length) throw new Error('mcp/listing.json › testCases.positive is empty')

  const steps: Step[] = [
    {
      caption: `${appName} in ${label}: the review test cases, recorded live`,
      do: `Open ${UI[ui].url} in a new chat with the ${appName} app enabled. Show the app's entry in ${label}'s app settings`,
      holdMs: 2500,
    },
    {
      caption: 'Signed in as the review account',
      do: `Show that ${appName} is connected as the review account (${listing.reviewAccount || 'mcp/listing.json › reviewAccount'}). If it is not connected yet, connect it now and let the 1Password autofill tools fill the sign-in; never type the password`,
      holdMs: 2000,
    },
    ...positive.map((test, i): Step => ({
      caption: `Test ${i + 1} of ${positive.length}: ${test.description}`,
      chat: {
        prompt: test.prompt,
        ...(test.tools ? { tools: test.tools } : {}),
        ...(test.expected ? { expected: test.expected } : {}),
      },
      holdMs: 2500,
    })),
  ]
  // Reviewers re-run the negative cases too (ChatGPT asks for three), so the
  // video shows each one being declined or answered without the app.
  const negative = listing.testCases.negative ?? []
  negative.forEach((test, i) =>
    steps.push({
      caption: `Should not act ${i + 1} of ${negative.length}: ${test.description}`,
      chat: { prompt: test.prompt },
      holdMs: 2000,
    }),
  )

  return {
    title: `${appName} — ${label} review demo`,
    capture: 'screen',
    // Screen mode checks the visible tab is on this site at start and every mark.
    baseUrl: UI[ui].url,
    viewport: 'wide',
    scale: 2,
    colorScheme: 'light',
    pace: { typeDelayMs: 45, stepPauseMs: 700, mouseSteps: 24 },
    chatUi: { kind: ui },
    intro: {
      title: appName,
      subtitle: `Running in ${label} through its MCP server, ${new URL(listing.url).host}`,
      ms: 2500,
    },
    outro: {
      title: appName,
      subtitle: `The ${positive.length + negative.length} test cases from the submission, in order`,
      ms: 3000,
    },
    presets: ['review'],
    steps,
  }
}
