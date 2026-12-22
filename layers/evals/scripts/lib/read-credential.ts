// Fetches a run's credential, from 1Password through the references in
// evals/suite.json, or from EVALS_SUBSCRIPTION_TOKEN / EVALS_API_KEY.
//
// CLAUDE_CODE_OAUTH_TOKEN and ANTHROPIC_API_KEY are not read from the environment on
// purpose: inside a Claude Code session they belong to that session. A value is never
// printed, only its kind.

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { CREDENTIALS, toCredential, type Credential, type CredentialKind } from './credential'
import type { Suite } from './suite'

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
  const read = spawnSync(existsSync(wrapper) ? wrapper : 'op', ['read', ref], {
    encoding: 'utf8',
    timeout: 30_000,
  })
  if (read.status !== 0)
    throw new Error(`1Password could not read ${ref}: ${read.error?.message ?? read.stderr}`)
  return toCredential(kind, read.stdout)
}
