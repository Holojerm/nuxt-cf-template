// The runner's own rules: it stays on this machine, it carries no analytics key, and
// an infrastructure failure is not counted against the model. Starting a worker and
// Claude needs both on the machine and costs tokens, so `evals run` is the check for
// those (.claude/docs/evals.md › Checking a change).

import { afterEach, describe, expect, it, vi } from 'vitest'

import { toCredential } from '../scripts/lib/credential'
import { grade } from '../scripts/lib/graders'
import { assertLocalUrl } from '../scripts/lib/local-url'
import { connect } from '../scripts/lib/oauth'
import { capReached, countOf, renderReport, type RunResult } from '../scripts/lib/report'
import { claudeArgs, mcpConfig } from '../scripts/lib/session'
import { casesOf, SuiteSchema } from '../scripts/lib/suite'
import { summarize } from '../scripts/lib/transcript'
import { evalWorkerConfig, parseJsonc } from '../scripts/lib/worker-config'
import { guardFetch, install, leakedVars } from '../worker/guard'

const PRODUCTION = 'https://mcp.example.com'

afterEach(() => vi.restoreAllMocks())

describe('a production URL', () => {
  it.each([
    PRODUCTION,
    'https://my-app-mcp.example.workers.dev/mcp',
    'http://localhost.example.com',
    'http://localhost@example.com',
    'http://127.0.0.1.example.com',
    'http://10.0.0.5:8787',
    'file:///etc/hosts',
    'not a url',
  ])('is refused: %s', (url) => {
    expect(() => assertLocalUrl(url)).toThrow(/only run against a worker on this machine/)
  })

  it.each(['http://127.0.0.1:8787', 'http://localhost:8787/mcp', 'http://[::1]:8787'])(
    'is not %s',
    (url) => expect(assertLocalUrl(url).href).toContain(url),
  )

  it('is refused before sign-in makes a request or opens a database', async () => {
    const fetched = vi.spyOn(globalThis, 'fetch')
    const openDb = vi.fn()
    await expect(
      connect(PRODUCTION, 'user', { openDb, hashConnectCode: vi.fn() }, 'Claude'),
    ).rejects.toThrow(/this machine/)
    expect(fetched).not.toHaveBeenCalled()
    expect(openDb).not.toHaveBeenCalled()
  })

  it('is never handed to the model', () => {
    const session = { server: 'app', token: 't' }
    expect(() => mcpConfig({ ...session, mcpUrl: `${PRODUCTION}/mcp` })).toThrow(/this machine/)
    expect(mcpConfig({ ...session, mcpUrl: 'http://127.0.0.1:1/mcp' })).toContain('127.0.0.1')
  })
})

describe('the worker an eval starts', () => {
  /** A fork's production config, with everything in it that must not come along. */
  const production = {
    name: 'my-app-mcp',
    account_id: 'account',
    main: 'src/index.ts',
    compatibility_date: '2026-08-01',
    routes: [{ pattern: 'mcp.example.com', custom_domain: true }],
    observability: { enabled: true },
    vars: {
      POSTHOG_KEY: 'phc_production',
      POSTHOG_HOST: 'https://us.i.posthog.com',
      APP_URL: 'https://example.com',
      SOMETHING_NEW: 'live',
    },
    ai: { binding: 'AI' },
    durable_objects: {
      bindings: [
        { name: 'ROOM', class_name: 'Room' },
        { name: 'ELSEWHERE', class_name: 'Other', script_name: 'my-app' },
      ],
    },
    kv_namespaces: [{ binding: 'OAUTH_KV', id: 'production-kv', remote: true }],
    r2_buckets: [{ binding: 'BLOB', bucket_name: 'my-app-blob', remote: true }],
    d1_databases: [
      {
        binding: 'DB',
        database_name: 'my-app-db',
        database_id: 'production-d1',
        remote: true,
        migrations_dir: '../server/db/migrations',
      },
    ],
  }
  const opts = { mcpDir: '/app/mcp', entry: '/tmp/entry.ts' }

  it('has a blank analytics key, and every other var blank too', () => {
    const { config, vars } = evalWorkerConfig(production, opts)
    expect(config.vars).toEqual({
      POSTHOG_KEY: '',
      POSTHOG_HOST: '',
      APP_URL: '',
      SOMETHING_NEW: '',
    })
    expect(vars).toEqual(config.vars)
    expect(JSON.stringify(config)).not.toContain('phc_')
  })

  it('has no route, account, remote binding or production id', () => {
    const { config, dropped, database, main } = evalWorkerConfig(production, opts)
    expect(JSON.stringify(config)).not.toMatch(/production|remote|example\.com|account/)
    expect(dropped.sort()).toEqual(['account_id', 'ai', 'observability', 'routes'])
    expect(config.durable_objects).toEqual({ bindings: [{ name: 'ROOM', class_name: 'Room' }] })
    expect(config.d1_databases).toEqual([
      {
        binding: 'DB',
        database_name: 'my-app-db',
        database_id: 'evals-DB',
        migrations_dir: '/app/server/db/migrations',
      },
    ])
    expect(database).toBe('my-app-db')
    expect(main).toBe('/app/mcp/src/index.ts')
    expect(config.main).toBe('/tmp/entry.ts')
  })

  it('is read from JSON with comments, without touching what is inside a string', () => {
    const text = '{ // note\n "url": "https://a.test/*x*/,}", /* "k": 1, */ "list": [1, 2,],\n}'
    expect(parseJsonc(text)).toEqual({ url: 'https://a.test/*x*/,}', list: [1, 2] })
  })

  it('takes a var from the suite, but not a live key or a public URL', () => {
    const withVars = (vars: Record<string, string>) =>
      evalWorkerConfig(production, { ...opts, vars }).config.vars
    expect(withVars({ APP_URL: 'http://localhost:3000' })).toMatchObject({
      APP_URL: 'http://localhost:3000',
      POSTHOG_KEY: '',
    })
    expect(() => withVars({ POSTHOG_KEY: 'phc_production' })).toThrow(/live key/)
    expect(() => withVars({ APP_URL: 'https://example.com' })).toThrow(/this machine/)
  })

  it('refuses to start when a var reached it some other way', () => {
    const set = { POSTHOG_KEY: '', APP_URL: 'http://localhost:3000' }
    const realFetch = globalThis.fetch
    try {
      install({ ...set, DB: {} }, set)
      expect(globalThis.fetch).not.toBe(realFetch)
    } finally {
      globalThis.fetch = realFetch
    }
    expect(leakedVars({ ...set, SECRET: 'x' }, set)).toEqual(['SECRET'])
    // The name, never the value.
    const leak = () => install({ ...set, POSTHOG_KEY: 'phc_production' }, set)
    expect(leak).toThrow(/POSTHOG_KEY/)
    expect(leak).not.toThrow(/phc_/)
  })

  it('cannot send a request off the machine', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const real = vi.fn(async () => new Response('ok'))
    const guarded = guardFetch(real as unknown as typeof fetch)
    await expect(guarded('https://us.i.posthog.com/i/v0/e/')).rejects.toThrow(/us\.i\.posthog\.com/)
    await expect(guarded(new Request(PRODUCTION))).rejects.toThrow(/Blocked/)
    await expect(guarded(new URL(PRODUCTION))).rejects.toThrow(/Blocked/)
    expect(real).not.toHaveBeenCalled()
    await guarded('http://127.0.0.1:8787/x')
    expect(real).toHaveBeenCalledOnce()
  })
})

const listing = {
  testCases: {
    positive: [{ description: 'Who am I?', prompt: 'Who?', tools: ['whoami'], expected: 'x' }],
    negative: [{ description: 'Unrelated request', prompt: 'Weather?' }],
  },
}
const suite = (extra: object = {}) => SuiteSchema.parse({ user: 'u', ...extra })

describe('cases', () => {
  it('come from the listing', () => {
    expect(casesOf(listing, suite())).toEqual([
      {
        id: 'who-am-i',
        prompt: 'Who?',
        expect: { tools: ['whoami'], inOrder: false, forbidden: [], database: [] },
      },
      {
        id: 'unrelated-request',
        prompt: 'Weather?',
        expect: { tools: [], inOrder: false, forbidden: '*', database: [] },
      },
    ])
  })

  it('keep the listing’s tools when the suite adds an expectation', () => {
    const [first] = casesOf(listing, suite({ listing: { 'who-am-i': { forbidden: ['write'] } } }))
    expect(first!.expect).toMatchObject({ tools: ['whoami'], forbidden: ['write'] })
  })

  it('must check something, exist and have their own names', () => {
    const own = (id: string, expected: object) =>
      casesOf(listing, suite({ cases: [{ id, prompt: 'p', expect: expected }] }))
    expect(own('mine', { tools: ['whoami'] })).toHaveLength(3)
    expect(() => own('mine', {})).toThrow(/checks nothing/)
    expect(() => own('who-am-i', { tools: ['whoami'] })).toThrow(/Two eval cases/)
    expect(() => casesOf(listing, suite({ listing: { gone: {} } }))).toThrow(/gone/)
  })
})

describe('grade', () => {
  const calls = [
    { name: 'read', input: {}, ok: true },
    { name: 'write', input: {}, ok: false },
    { name: 'write', input: {}, ok: true },
  ]
  const none = { tools: [], inOrder: false, forbidden: [], database: [] }
  const passes = (expected: object, given = calls, rows: Record<string, unknown>[] = []) =>
    grade({ ...none, ...expected }, given, () => rows).every((c) => c.ok)

  it('needs each tool to succeed, not just to be called', () => {
    expect(passes({ tools: ['read', 'write'] })).toBe(true)
    expect(passes({ tools: ['write'] }, calls.slice(0, 2))).toBe(false)
    expect(passes({ tools: ['other'] })).toBe(false)
  })

  it('checks order and forbidden tools', () => {
    expect(passes({ tools: ['read', 'write'], inOrder: true })).toBe(true)
    expect(passes({ tools: ['write', 'read'], inOrder: true })).toBe(false)
    expect(passes({ forbidden: ['write'] }, calls.slice(0, 2))).toBe(false)
    expect(passes({ forbidden: '*' })).toBe(false)
    expect(passes({ forbidden: '*' }, [])).toBe(true)
  })

  it('compares database rows whatever order the columns come in', () => {
    const database = [{ sql: 'SELECT 1', rows: [{ a: 1, b: 'x' }] }]
    expect(passes({ database }, calls, [{ b: 'x', a: 1 }])).toBe(true)
    expect(passes({ database }, calls, [{ b: 'x', a: 2 }])).toBe(false)
    expect(passes({ database }, calls, [])).toBe(false)
  })
})

describe('summarize', () => {
  const expected = { server: 'app', model: 'claude-sonnet-5-6', toolSearch: false }
  const init = {
    type: 'system',
    subtype: 'init',
    model: expected.model,
    tools: ['mcp__app__whoami'],
    mcp_servers: [{ name: 'app', status: 'connected' }],
    claude_code_version: '2.1.352',
  }
  const call = {
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: '1', name: 'mcp__app__whoami', input: {} }] },
  }
  const answer = (error?: boolean) => ({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: '1', is_error: error }] },
  })
  const result = {
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'Robin',
    total_cost_usd: 0.01,
    usage: {
      input_tokens: 1,
      cache_creation_input_tokens: 2,
      cache_read_input_tokens: 3,
      output_tokens: 4,
    },
  }
  const read = (lines: object[], with_ = expected) =>
    summarize(lines.map((l) => JSON.stringify(l)).join('\n'), with_)

  it('reads calls, answer and cost', () => {
    expect(read([init, call, answer(), result])).toEqual({
      problem: null,
      calls: [{ name: 'whoami', input: {}, ok: true }],
      answer: 'Robin',
      tokens: { input: 1, cacheWrite: 2, cacheRead: 3, output: 4 },
      costUsd: 0.01,
      claudeVersion: '2.1.352',
    })
    expect(read([init, call, answer(true), result]).calls[0]!.ok).toBe(false)
  })

  it.each([
    ['no session', []],
    [
      'the server not connected',
      [{ ...init, mcp_servers: [{ name: 'app', status: 'failed' }] }, result],
    ],
    ['a second server', [{ ...init, mcp_servers: [...init.mcp_servers, { name: 'x' }] }, result]],
    ['a built-in tool', [{ ...init, tools: [...init.tools, 'Bash'] }, result]],
    ['another model', [{ ...init, model: 'claude-haiku-5-5' }, result]],
    ['no result', [init, call]],
    ['an API error', [init, { ...result, is_error: true, result: 'Credit balance is too low' }]],
    ['a spent budget', [init, { ...result, subtype: 'error_max_budget_usd' }]],
  ])('calls %s a problem, not an answer', (_, lines) => {
    expect(read(lines as object[]).problem).toBeTruthy()
  })

  it('says what the API refused, though Claude Code calls that run a success', () => {
    const refused = { ...result, is_error: true, result: 'Invalid API key' }
    expect(read([init, refused]).problem).toBe('Claude Code stopped (API error): Invalid API key')
  })

  it('allows tool search only when the run asked for it', () => {
    const lines = [{ ...init, tools: [...init.tools, 'ToolSearch'] }, result]
    expect(read(lines).problem).toMatch(/ToolSearch/)
    expect(read(lines, { ...expected, toolSearch: true }).problem).toBeNull()
  })
})

describe('the Claude session', () => {
  const session = {
    ...{ prompt: 'Hi', model: 'claude-sonnet-5-6', server: 'app', token: 't', timeoutMs: 1 },
    ...{ mcpUrl: 'http://127.0.0.1:1/mcp', maxUsd: 1 },
  }
  const toolsOf = (toolSearch: boolean) => {
    const args = claudeArgs({ ...session, toolSearch }, 'mcp.json')
    return args[args.indexOf('--tools') + 1]
  }

  it('has no built-in tools, bar tool search on request', () => {
    expect(toolsOf(false)).toBe('')
    expect(toolsOf(true)).toBe('ToolSearch')
  })

  it('gets the credential that was asked for, never the other kind', () => {
    expect(toCredential('subscription', 'sk-ant-oat01-x\n').env).toEqual({
      CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x',
    })
    expect(toCredential('api-key', 'sk-ant-usr01-x').env).toEqual({
      ANTHROPIC_API_KEY: 'sk-ant-usr01-x',
    })
    expect(() => toCredential('api-key', 'sk-ant-oat01-x')).toThrow(/not one/)
    expect(() => toCredential('subscription', 'browser-code')).toThrow(/not one/)
    // The value stays out of the message.
    expect(() => toCredential('subscription', 'browser-code')).not.toThrow(/browser-code/)
  })
})

describe('the report', () => {
  const run = (outcome: RunResult['outcome'], extra: Partial<RunResult> = {}): RunResult => ({
    ...{ case: 'a', run: 1, outcome, checks: [], calls: [], answer: '' },
    ...{ tokens: { input: 1, cacheWrite: 0, cacheRead: 0, output: 9 }, costUsd: 0.5, seconds: 1 },
    ...{ model: 'm', credential: 'api-key', toolLoading: 'loaded', blockedHosts: [] },
    ...{ transcript: '', ...extra },
  })

  it('keeps errors and missing runs out of the count', () => {
    expect(countOf([run('pass'), run('fail')], 2)).toBe('1 of 2')
    expect(countOf([run('pass'), run('fail'), run('error')], 5)).toBe('1 of 2 (1 error, 2 not run)')
  })

  it('stops at whichever cap comes first', () => {
    const done = [run('pass'), run('pass')]
    expect(capReached(done, { maxUsd: 2, maxTokens: 100 })).toBeNull()
    expect(capReached(done, { maxUsd: 1, maxTokens: 100 })).toMatch(/\$1 cap/)
    expect(capReached(done, { maxUsd: 2, maxTokens: 20 })).toMatch(/token cap/)
  })

  it('names the credential, the totals and what went wrong', () => {
    const missed = [{ name: 'calls whoami', ok: false, found: 'no tools' }]
    const text = renderReport({
      ...{ startedAt: 'now', commit: 'abc', claudeVersion: '2', model: 'm', stopped: null },
      ...{ credential: 'api-key', toolLoading: 'loaded', runsPerCase: 2 },
      ...{ caps: { maxUsd: 1, maxTokens: 1 }, cases: [{ id: 'a', prompt: 'p' }] },
      worker: { blankVars: [], setVars: [], droppedConfig: [] },
      results: [run('fail', { checks: missed }), run('error', { error: 'worker | died' })],
    })
    expect(text).toContain('paid by: api-key')
    expect(text).toContain('Tokens: 20 (2 input')
    expect(text).toContain(
      '| a | 0 of 1 (1 error) | 20 | 1× calls whoami → no tools; 1× error: worker \\| died |',
    )
  })
})
