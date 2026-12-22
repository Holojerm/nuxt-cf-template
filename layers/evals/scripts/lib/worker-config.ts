// The Wrangler config an eval run uses, derived from the app's mcp/wrangler.jsonc.
//
// Derived rather than used as it is, because that file describes production: a
// fork's carries its live analytics key, its routes and the ids of its real
// databases. What is kept is a list, so a key nobody has thought about is left
// out instead of let through. Every var is blank unless evals/suite.json sets it.
// Pure, so test/evals.test.ts can hold it to that.

import { dirname, relative, resolve } from 'node:path'

import { assertLocalUrl } from './local-url'

type Json = Record<string, unknown>

/** JSON with comments and trailing commas. A string is matched first, so one holding `//` survives. */
export function parseJsonc(text: string): Json {
  const plain = text
    .replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '$1')
    .replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, '$1')
  return JSON.parse(plain) as Json
}

/** Copied as they are: how the code is built and which local classes it has. */
const KEPT = ['compatibility_date', 'compatibility_flags', 'rules', 'define', 'migrations'] as const
/** Bindings Wrangler simulates on disk, with the keys that name them and nothing else. */
const LOCAL_BINDINGS = {
  kv_namespaces: ['binding'],
  r2_buckets: ['binding', 'bucket_name'],
  d1_databases: ['binding', 'database_name', 'migrations_dir', 'migrations_table'],
} as const
const HANDLED = new Set<string>([
  ...KEPT,
  ...Object.keys(LOCAL_BINDINGS),
  ...['$schema', 'name', 'main', 'tsconfig', 'vars', 'durable_objects'],
])

export interface EvalWorkerConfig {
  config: Json
  /** Every var the worker gets, blank or set by the suite. */
  vars: Record<string, string>
  /** The app's `main`, absolute. */
  main: string
  /** Name of the database the runner migrates, seeds and grades. */
  database: string
  /** Top-level keys of the app's config that an eval run leaves out. */
  dropped: string[]
}

/** A var the suite may set: anything but a live key or an address off this machine. */
function assertSafeVar(name: string, value: string): void {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) assertLocalUrl(value)
  if (/^(phc_|phx_|sk_live|rk_live|pk_live|whsec_|re_)/.test(value))
    throw new Error(`evals/suite.json › vars.${name} looks like a live key`)
}

export function evalWorkerConfig(
  source: Json,
  opts: { mcpDir: string; entry: string; vars?: Record<string, string> },
): EvalWorkerConfig {
  const set = opts.vars ?? {}
  for (const [name, value] of Object.entries(set)) assertSafeVar(name, value)
  const names = Object.keys((source.vars as Json | undefined) ?? {})
  const vars = { ...Object.fromEntries(names.map((name) => [name, ''])), ...set }

  const config: Json = { name: `${String(source.name ?? 'mcp')}-evals`, main: opts.entry, vars }
  for (const key of KEPT) if (key in source) config[key] = source[key]
  // Wrangler reads this one relative to the config file, even when it is absolute.
  if (typeof source.tsconfig === 'string')
    config.tsconfig = relative(dirname(opts.entry), resolve(opts.mcpDir, source.tsconfig))

  for (const [key, fields] of Object.entries(LOCAL_BINDINGS)) {
    const bindings = source[key] as Json[] | undefined
    if (!bindings) continue
    config[key] = bindings.map((binding) => {
      const local: Json = {}
      for (const field of fields) if (field in binding) local[field] = binding[field]
      if (key === 'kv_namespaces') local.id = `evals-${String(binding.binding)}`
      if (key === 'd1_databases') {
        local.database_id = `evals-${String(binding.binding)}`
        local.migrations_dir = resolve(opts.mcpDir, String(binding.migrations_dir ?? 'migrations'))
      }
      return local
    })
  }

  // A class served by another worker (`script_name`) is not running here.
  const objects = (source.durable_objects as { bindings?: Json[] } | undefined)?.bindings
  if (objects)
    config.durable_objects = { bindings: objects.filter((binding) => !binding.script_name) }

  const databases = (config.d1_databases as { binding: string; database_name: string }[]) ?? []
  const database = databases.find((d) => d.binding === 'DB') ?? databases[0]
  if (!database) throw new Error('mcp/wrangler.jsonc has no d1_databases to sign in through')

  return {
    config,
    vars,
    main: resolve(opts.mcpDir, String(source.main ?? 'src/index.ts')),
    database: database.database_name,
    dropped: Object.keys(source).filter((key) => !HANDLED.has(key)),
  }
}
