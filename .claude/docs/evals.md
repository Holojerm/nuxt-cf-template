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
```

| Option | Default | |
| --- | --- | --- |
| `--case` | all | Case ids, comma-separated |
| `--runs` | 10 | Repeats per case. Use 30 a side for a release decision |
| `--model` | `claude-sonnet-5-6` | A full id: an alias moves on its own, and then reports do not compare |
| `--credential` | `subscription` | Or `api-key`, the overflow |
| `--tool-search` | off | Off loads every tool. On hides them behind Claude Code's search step |
| `--concurrency` | 2 | 4 at most |
| `--max-usd`, `--max-tokens` | 5, 3000000 | No new run starts past either. Runs in flight finish, so a total can end slightly over |
| `--timeout` | 180 | Seconds per run |

They cost tokens and vary between runs, so they are not in `bun run ci`. Run them by hand when a tool or its wording changes, and quote the counts before and after in the PR. On the Mac mini, not while a `mini-heavy-*` VM is up.

Results go to `.evals/<timestamp>/`, which git ignores: `report.md`, `report.json` and one transcript per run.

## Reading a report

- Each case is a count, such as "7 of 10". Ten runs only show large differences.
- An **error** is a run that says nothing about the model: the worker did not start, sign-in broke, the API refused, a tool that should not exist was loaded. Errors sit beside the count, never inside it, and make the command exit 1. A low score does not.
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

`forbidden` may be `"*"`. `database` queries are read-only and run on that run's own database after Claude finishes. `evals/seed.sql` is the made-up data every run starts from, and `user` in the suite is the account it signs in as. Keep real people out of both, and keep the word "eval" out of anything a tool returns, since the model reads it.

A fork that pulls the layer (`bun run layers:pull evals`) writes its own `evals/suite.json` and `evals/seed.sql`; the template's are the example.

## Credentials

`evals/suite.json › credentials` holds a 1Password reference for each kind. Without 1Password, set `EVALS_SUBSCRIPTION_TOKEN` (from `claude setup-token`) or `EVALS_API_KEY`. The usual `ANTHROPIC_API_KEY` is ignored on purpose: inside a Claude Code session it can belong to that session.

## What keeps a run off production

| Risk | What stops it |
| --- | --- |
| A production server is tested | The runner starts its own worker, and `assertLocalUrl` refuses any other address before sign-in and before Claude gets it |
| Real data is read or written | The worker's config is derived (`layers/evals/scripts/lib/worker-config.ts`): local bindings only, no routes, account or remote ids. Wrangler gets an empty HOME, so it has no login |
| Usage is counted as real | Every var is blank unless the suite sets it, and the suite cannot set a live key or a public URL. `layers/evals/worker/guard.ts` checks this again inside the running worker, and blocks every request that leaves the machine. The report lists the blocked hosts |
| The model has other tools | No built-in tools, settings, memory or other MCP servers. A run that lists one is an error |

A tool that needs the network therefore fails in an eval. Test that part elsewhere.

## How one run works

A copy of a migrated and seeded database, `wrangler dev` on it, OAuth, then `claude -p`. No Nuxt server runs. The app normally writes the single-use connect code once someone signs in (`mcp/src/signin.ts`), so the runner writes that row itself; the rest is the flow a real client goes through.

## Checking a change

`layers/evals/test/evals.test.ts` runs in `bun run ci` and covers the pure parts: the URL refusal, the blank vars, the graders, errors against fails, the counts. After changing how the worker or Claude is started, do a `--runs 1` Haiku run.
