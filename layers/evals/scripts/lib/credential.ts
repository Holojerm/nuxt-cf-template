// Who pays for a run: the Claude subscription by default, an API key as the overflow.
// Pure: read-credential.ts fetches the value.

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
