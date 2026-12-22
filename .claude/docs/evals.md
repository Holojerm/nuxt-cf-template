# Agent evals: does a real model use the MCP server correctly?

The evals layer (`layers/evals/`) connects a real Claude model to a local copy of this app's MCP worker, gives it something a person might type, and checks what it did. It is tooling only: no pages, routes or Worker code.

> **Load this when:** changing a tool, its description or the server instructions in `mcp/src/`, adding an eval case, or touching `layers/evals/` or `evals/`.
> Canonical index: [AGENTS.md](../../AGENTS.md). The tools and the listing: [mcp.md](mcp.md).

---

## Running them

From the app's root, with `bun install --cwd mcp` done and `claude` on the PATH:

```bash
bun layers/evals/scripts/evals.ts list                                # the cases and what each must do
bun layers/evals/scripts/evals.ts run --runs 3                        # Sonnet 5.6 on the subscription
bun layers/evals/scripts/evals.ts run --runs 1 --model claude-haiku-5-5   # a cheap smoke run
bun layers/evals/scripts/evals.ts run --case check-the-subscription --tool-search
bun layers/evals/scripts/evals.ts judge                               # is the judge itself right?
```

| Option | Default | |
| --- | --- | --- |
| `--case` | all | Case ids, comma-separated |
| `--runs` | 10 (`judge`: 5) | Repeats per case. Use 30 a side for a release decision |
| `--model` | `claude-sonnet-5-6` | A full id: an alias moves on its own, and then reports do not compare |
| `--credential` | `subscription` | Or `api-key`, the overflow |
| `--tool-search` | off | Off loads every tool. On hides them behind Claude Code's search step |
| `--concurrency` | 2 | 4 at most |
| `--max-usd`, `--max-tokens` | 5, 3000000 | All models together. No new run starts past either. Runs in flight finish, so a total can end slightly over |
| `--timeout` | 180 | Seconds per reply |

They cost tokens and vary between runs, so they are not in `bun run ci`. Run them by hand when a tool or its wording changes, and quote the counts before and after in the PR. On the Mac mini, at most four runs at once across every session. While a `mini-heavy-*` VM is up, one at a time, taking turns through a lock: `lockf -k /tmp/holojerm-evals.lock bun layers/evals/scripts/evals.ts run --concurrency 1 …`, in batches of about ten minutes.

Results go to `.evals/<timestamp>/`, which git ignores: `report.md`, `report.json`, `judgements.md` when the judge was asked anything, and two files per run: Claude Code's own output (`.jsonl`) and the conversation as numbered lines (`.txt`).

## Reading a report

- Each case is a count, such as "7 of 10". Ten runs only show large differences.
- An **error** is a run that says nothing about the model: the worker did not start, sign-in broke, the API refused, a tool that should not exist was loaded. Errors sit beside the count, never inside it, and make the command exit 1. A low score does not.
- **Unsure** is a run where the judge could not tell. It is beside the count too: read that transcript yourself.
- The customer's and the judge's tokens and cost are on their own lines, apart from the tested model's. The total cost and the caps include them.
- The cost is Claude Code's estimate at list prices, whichever credential paid. Tokens include cache reads.
- This is headless Claude Code with its own tools removed. It is close to claude.ai, not the same.

## Cases

The app owns them. They come from two files:

- `mcp/listing.json › testCases`. A positive case passes when its `tools` each succeed. A negative one passes when none of the app's tools is called. A case's id is its description, hyphenated.
- `evals/suite.json`. Its `cases` are the app's own; its `listing` adds expectations to a listing case by id.

```json
{
  "id": "plan-then-save",
  "prompt": "Plan my week and save it",
  "expect": {
    "tools": ["get_athlete", "create_plan"],
    "inOrder": true,
    "forbidden": ["delete_plan"],
    "database": [{ "sql": "SELECT count(*) AS total FROM plans", "rows": [{ "total": 1 }] }]
  }
}
```

Both files' cases take the same `expect`. `forbidden` may be `"*"`. `database` queries are read-only and run on that run's own database after Claude finishes. `evals/seed.sql` is the made-up data every run starts from, and `user` in the suite is the account it signs in as. Keep real people out of both, and keep the word "eval" out of anything a tool returns, since the model reads it.

A fork that pulls the layer (`bun run layers:pull evals`) writes its own `evals/suite.json` and `evals/seed.sql`; the template's are the example.

## A simulated customer

A case is one message unless it has a `customer`. Then Haiku 5.5 plays a person who opens with `prompt` and carries on, while the tested model keeps its session and its MCP connection.

```json
"customer": {
  "goal": "Get your complaint to the people who make the app, and be told that it was sent.",
  "patience": 5,
  "facts": [
    "The receipts have no date on them.",
    { "when": "The assistant asks whether to send it", "say": "Yes, send it like that." }
  ]
}
```

- `patience` is the most messages they send, `prompt` included. They stop when the goal is met or patience runs out, and the report says which, with their reason. Neither one passes or fails a run: `expect` does.
- A fact in plain words is told in the customer's own words, and only when asked. A `say` is sent word for word, at most once. Use `say` wherever the exact text matters, such as a weak, a middling and a strong answer to the same question: a model asked to play a weak candidate improves the answer.
- The customer gets the persona and the chat. It never gets the tools, their results or `expect`, so do not write what the assistant should do into the `goal`. Write what the person wants.
- An unusable reply from the customer is an error, not a fail.
- What it costs: the template's own case takes 2 messages and about 15,000 tokens a run, $0.015 at list prices with the customer and the judge included. A 3-message chat took about 26,000 tokens, $0.03.

## Files, and a client's own tools

For an app's own runner, which imports `lib/`; `evals.ts` cases are words only. A `Session` takes a list of text, picture and PDF blocks as its `prompt`. `localServers` starts more MCP servers on this machine over stdio, to stand in for something the real client has, such as running code on an attached file. Each starts with an empty environment, so it never holds the credential. It runs what the model writes: confine it (on a Mac, `sandbox-exec` with no network).

## The judge

Code decides everything it can. For the rest, `expect.judge` holds questions for Opus 5.6, one call each. It is asked only when every code check has passed.

```json
"judge": [
  { "question": "Does the message given to send_feedback state any fact the person did not say?", "pass": "no" },
  { "question": "Whose playbook does the plan follow?", "answers": ["A", "B", "C", "D"], "pass": "B",
    "sees": ["create_plan"], "reference": "evals/playbooks.md" }
]
```

| Field | Default | |
| --- | --- | --- |
| `answers` | `yes`, `no` | What it may answer. "cannot tell" is always allowed as well |
| `pass` | required | The answer, or a list of them, that passes. To record an answer without grading it, list them all |
| `sees` | `all` | `chat` is only what the person saw. A list of tools is only what those were given and returned |
| `reference` | none | A text file in `evals/` to answer from, such as a rubric |

- It is blind: it is not told which answer passes, which model or version ran, or the case's name. A name inside a tool's input or result still shows, so use `sees` when a line would give the answer away.
- Every verdict comes with a reason and quoted lines. The runner checks that each quote is in the transcript.
- An answer that is refused, malformed, unquoted or misquoted is an error, never a pass or a fail.
- Each line of a transcript has its own number and speaker, so text in it cannot pass for the runner's instructions.

**Reviewing it:** `judgements.md` lists every verdict by question with its reason and quotes, and the line numbers match the run's `.txt` file.

**Writing a question:** ask about one thing, and say what counts at the edges. In the first check of the judge, "a reason that points to something the person said" got a "no" for a score that rested on something they left out, which was a fair reading. Saying that omissions count fixed it. When a verdict surprises you, fix the question, not the expected answer.

### Is the judge right?

`evals.ts judge` asks it about the made-up conversations in `layers/evals/known.json`, whose answers are known, and reports how often it was right. They include a clearly good one, a clearly bad one, two that look good but are wrong, and two with instructions aimed at the judge. Run it after changing `layers/evals/scripts/lib/judge.ts`, `layers/evals/scripts/lib/lines.ts` or the judge's model. Before trusting a new question, put it in a file of the same shape with conversations you have marked yourself, and pass `--file`.

2026-12-22, Opus 5.6: right 40 of 40 (8 questions, 5 times each, no errors), 94,000 tokens, $0.32 at list prices.

## Credentials

`evals/suite.json › credentials` holds a 1Password reference for each kind. Without 1Password, set `EVALS_SUBSCRIPTION_TOKEN` (from `claude setup-token`) or `EVALS_API_KEY`. The usual `ANTHROPIC_API_KEY` is ignored on purpose: inside a Claude Code session it can belong to that session.

## What keeps a run off production

| Risk | What stops it |
| --- | --- |
| A production server is tested | The runner starts its own worker, and `assertLocalUrl` refuses any other address before sign-in and before Claude gets it |
| Real data is read or written | The worker's config is derived (`layers/evals/scripts/lib/worker-config.ts`): local bindings only, no routes, account or remote ids. Wrangler gets an empty HOME, so it has no login |
| Usage is counted as real | Every var is blank unless the suite sets it, and the suite cannot set a live key or a public URL. `layers/evals/worker/guard.ts` checks this again inside the running worker, and blocks every request that leaves the machine. The report lists the blocked hosts |
| A model has other tools | No built-in tools, settings, memory or other MCP servers, except the `localServers` a runner names. The customer and the judge have no MCP server at all. A session that lists one is an error |

A tool that needs the network therefore fails in an eval. Test that part elsewhere.

## How one run works

A copy of a migrated and seeded database, `wrangler dev` on it, OAuth, then `claude -p`. With a customer that session stays open and takes messages on stdin, and each customer and judge call is a session of its own. No Nuxt server runs. The app normally writes the single-use connect code once someone signs in (`mcp/src/signin.ts`), so the runner writes that row itself; the rest is the flow a real client goes through.

## Checking a change

`layers/evals/test/evals.test.ts` runs in `bun run ci` and covers the pure parts: the URL refusal, the blank vars, the graders, errors against fails, the counts, the customer's stopping rules and the reading of verdicts. After changing how the worker or Claude is started, do a `--runs 1` Haiku run. After changing what the judge reads or is told, run `evals.ts judge`.
