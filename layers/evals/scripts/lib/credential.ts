// Who pays for a run: the Claude subscription by default, an API key as the overflow.
//
// Read from 1Password through the references in evals/suite.json, or from
// EVALS_SUBSCRIPTION_TOKEN / EVALS_API_KEY. CLAUDE_CODE_OAUTH_TOKEN and
// ANTHROPIC_API_KEY are not read from the environment on purpose: inside a Claude
// Code session they belong to that session. A value is never printed, only its kind.

import { existsSync } from 'node:fs'
import { join } from 'node:path'

import type { Suite } from './suite'

export const CREDENTIALS = {
  subscription: {
    env: 'EVALS_SUBSCRIPTION_TOKEN',
    passedAs: 'CLAUDE_CODE_OAUTH_TOKEN',
    shape: /^sk-ant-oat/,
  },
  // Keys come in more than one kind (`api`, `usr`); a subscription token is not one.
  'api-key': {
    env: 'EVALS_API_KEY',
    passedAs: 'ANTHROPIC_API_KEY',
    shape: /^sk-ant-(?!oat)/,
  },
} as const
export type CredentialKind = keyof typeof CREDENTIALS

export interface Credential {
  kind: CredentialKind
  /** The one variable Claude Code is started with. */
  env: Record<string, string>
  secret: string
}

export function toCredential(kind: CredentialKind, value: string): Credential {
  const { passedAs, shape } = CREDENTIALS[kind]
  const secret = value.trim()
  if (!shape.test(secret))
    throw new Error(`The saved ${kind} credential is not one: expected ${shape.source}`)
  return { kind, env: { [passedAs]: secret }, secret }
}

export function readCredential(kind: CredentialKind, refs: Suite['credentials']): Credential {
  const fromEnv = process.env[CREDENTIALS[kind].env]
  if (fromEnv) return toCredential(kind, fromEnv)
  const ref = refs[kind]
  if (!ref)
    throw new Error(
      `No ${kind} credential: set ${CREDENTIALS[kind].env}, or evals/suite.json › credentials`,
    )
  // A machine with a service account keeps its wrapper here; the app's own `op`
  // comes first on PATH and waits for someone to approve a prompt.
  const wrapper = join(process.env.HOME ?? '', '.local/bin/op')
  const read = Bun.spawnSync([existsSync(wrapper) ? wrapper : 'op', 'read', ref], {
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 30_000,
  })
  if (read.exitCode !== 0) throw new Error(`1Password could not read ${ref}: ${read.stderr}`)
  return toCredential(kind, read.stdout.toString())
}
