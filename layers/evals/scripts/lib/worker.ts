// The MCP worker of one run: `wrangler dev` on a copy of a migrated, seeded local
// database, in a temporary folder that goes away with it. No Nuxt server.
//
// Wrangler gets a clean environment and an empty HOME, so it has no Cloudflare
// login, finds no `.dev.vars`, and could not reach a remote binding if one slipped
// through worker-config.ts.

import { Database } from 'bun:sqlite'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { BLOCKED } from '../../worker/guard'
import { evalWorkerConfig, type EvalWorkerConfig } from './worker-config'

const READY_TIMEOUT_MS = 90_000
const LAYER = join(import.meta.dir, '../..')

export interface PreparedWorker extends EvalWorkerConfig {
  wrangler: string
  configFile: string
  /** The migrated and seeded storage every run starts from a copy of. */
  storage: string
  home: string
}

export interface RunningWorker {
  origin: string
  /** Read or write the run's own database while the worker is up. */
  db: (readonly?: boolean) => Database
  /** Hosts the worker tried to reach and was refused. */
  blocked: () => string[]
  stop: () => Promise<void>
}

const cleanEnv = (home: string) => ({
  PATH: process.env.PATH ?? '',
  HOME: home,
  CI: '1',
  NO_COLOR: '1',
  WRANGLER_SEND_METRICS: 'false',
  WRANGLER_LOG_PATH: join(home, 'logs'),
  WRANGLER_REGISTRY_PATH: join(home, 'registry'),
})

function databaseFile(storage: string): string {
  const dir = join(storage, 'v3/d1/miniflare-D1DatabaseObject')
  const files = existsSync(dir)
    ? readdirSync(dir).filter((f) => f.endsWith('.sqlite') && f !== 'metadata.sqlite')
    : []
  if (files.length !== 1)
    throw new Error(`Expected one local D1 file in ${dir}, found ${files.length}`)
  return join(dir, files[0]!)
}

/** Write the derived config, then migrate and seed one database for every run to copy. */
export async function prepareWorker(
  root: string,
  work: string,
  opts: { vars?: Record<string, string>; seed: string },
): Promise<PreparedWorker> {
  const mcpDir = join(root, 'mcp')
  const wrangler = join(mcpDir, 'node_modules/.bin/wrangler')
  if (!existsSync(wrangler)) throw new Error('mcp/ is not installed: run `bun install --cwd mcp`')

  const entry = join(work, 'entry.ts')
  const configFile = join(work, 'wrangler.json')
  const storage = join(work, 'storage')
  const home = join(work, 'home')
  mkdirSync(home, { recursive: true })

  const source = Bun.JSONC.parse(readFileSync(join(mcpDir, 'wrangler.jsonc'), 'utf8')) as Record<
    string,
    unknown
  >
  const derived = evalWorkerConfig(source, {
    mcpDir,
    entry,
    ...(opts.vars ? { vars: opts.vars } : {}),
  })
  writeFileSync(configFile, JSON.stringify(derived.config, null, 2))
  // Imports run in order, so the guard is in place before the app's modules load.
  writeFileSync(
    join(work, 'install.ts'),
    `import { env } from 'cloudflare:workers'
import { install } from ${JSON.stringify(join(LAYER, 'worker/guard.ts'))}
install(env as unknown as Record<string, unknown>, ${JSON.stringify(derived.vars)})
`,
  )
  writeFileSync(
    entry,
    `import './install'
export * from ${JSON.stringify(derived.main)}
export { default } from ${JSON.stringify(derived.main)}
`,
  )

  const migrate = Bun.spawnSync(
    [
      wrangler,
      ...['d1', 'migrations', 'apply', derived.database, '--local'],
      ...['--persist-to', storage, '-c', configFile],
    ],
    { cwd: work, env: cleanEnv(home), stdout: 'pipe', stderr: 'pipe' },
  )
  if (migrate.exitCode !== 0)
    throw new Error(`Local migrations failed:\n${migrate.stdout}${migrate.stderr}`)

  const db = new Database(databaseFile(storage))
  try {
    db.run('PRAGMA foreign_keys = ON')
    db.exec(opts.seed)
  } finally {
    db.close()
  }
  return { ...derived, wrangler, configFile, storage, home }
}

function freePort(): number {
  const server = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
  const { port } = server
  server.stop(true)
  return port
}

const running = new Set<number>()
/** Wrangler leads its own process group, so workerd and esbuild go with it. */
function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal)
  } catch {
    // Already gone.
  }
}
/** For a runner that is itself being stopped: leave no worker behind. */
export function killWorkers(): void {
  for (const pid of running) killGroup(pid, 'SIGKILL')
}

export async function startWorker(
  prepared: PreparedWorker,
  runDir: string,
): Promise<RunningWorker> {
  const storage = join(runDir, 'storage')
  cpSync(prepared.storage, storage, { recursive: true })
  const log = join(runDir, 'worker.log')
  const origin = `http://127.0.0.1:${freePort()}`

  const child = Bun.spawn(
    [
      prepared.wrangler,
      ...['dev', '-c', prepared.configFile, '--local', '--persist-to', storage],
      ...['--ip', '127.0.0.1', '--port', new URL(origin).port, '--inspector-port', `${freePort()}`],
      '--show-interactive-dev-session=false',
    ],
    {
      cwd: runDir,
      env: cleanEnv(prepared.home),
      stdin: 'ignore',
      stdout: Bun.file(log),
      stderr: Bun.file(`${log}.err`),
      detached: true,
    },
  )
  running.add(child.pid)
  const output = () =>
    [log, `${log}.err`].map((f) => (existsSync(f) ? readFileSync(f, 'utf8') : '')).join('\n')
  const stop = async () => {
    killGroup(child.pid, 'SIGTERM')
    const late = setTimeout(() => killGroup(child.pid, 'SIGKILL'), 5000)
    await child.exited
    clearTimeout(late)
    killGroup(child.pid, 'SIGKILL')
    running.delete(child.pid)
  }

  try {
    const deadline = Date.now() + READY_TIMEOUT_MS
    for (;;) {
      if (child.exitCode !== null) throw new Error(`The worker exited:\n${output().slice(-2000)}`)
      const response = await fetch(origin, {
        redirect: 'manual',
        signal: AbortSignal.timeout(5000),
      }).catch(() => null)
      // Wrangler answers 5xx itself while the script fails to load.
      if (response && response.status < 500) break
      if (Date.now() > deadline || output().includes('[evals] refusing to start'))
        throw new Error(`The worker did not start:\n${output().slice(-2000)}`)
      await Bun.sleep(200)
    }
  } catch (error) {
    await stop()
    throw error
  }

  return {
    origin,
    db: (readonly = false) => {
      const db = new Database(databaseFile(storage), readonly ? { readonly: true } : undefined)
      db.run('PRAGMA busy_timeout = 5000')
      return db
    },
    blocked: () => [
      ...new Set(
        output()
          .split('\n')
          .filter((line) => line.includes(BLOCKED))
          .map((line) => line.split(BLOCKED)[1]!.trim()),
      ),
    ],
    stop,
  }
}
