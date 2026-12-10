import { lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { expandTilde } from '../jail/os-jail';

/**
 * Authentication for the jailed `claude -p`: a long-lived `claude setup-token` token handed
 * into the jail by name (`--pass-env CLAUDE_CODE_OAUTH_TOKEN`), never the host's own rotating
 * login (a jailed copy of it could log the host session out). `ANTHROPIC_API_KEY` never
 * reaches the CLI, so a run cannot silently bill the API.
 */

export const TOKEN_ENV = 'CLAUDE_CODE_OAUTH_TOKEN';

// Archon strips most CLAUDE_CODE_* variables, so the file setting has its own prefix; the
// old name is a fallback.
const TOKEN_FILE_ENV = 'CLAUDE_OAUTH_TOKEN_FILE';
const LEGACY_TOKEN_FILE_ENV = 'CLAUDE_CODE_OAUTH_TOKEN_FILE';
const DEFAULT_TOKEN_FILE = '.config/claude/oauth-token';

export const SETUP_HINT =
  'Run `claude setup-token` and save the token on one line in ~/.config/claude/oauth-token ' +
  '(chmod 600), or set CLAUDE_CODE_OAUTH_TOKEN.';

/** Quiet, non-secret settings the jailed CLI needs; passed by name with the token. */
export const JAIL_ENV: Record<string, string> = {
  IS_SANDBOX: '1',
  DISABLE_AUTOUPDATER: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
};

/** Host variables that must never reach the CLI. */
const STRIPPED_ENV = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_API_KEY',
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
];

export type TokenSource =
  | { kind: 'env' }
  | { kind: 'file'; path: string }
  | { kind: 'missing'; path: string; problem?: string };

/** Where the setup token comes from: the env var, else the configured or default file. */
export function locateClaudeSetupToken(
  env: Readonly<Record<string, string | undefined>>,
  configuredPath?: string
): TokenSource {
  if (env[TOKEN_ENV]?.trim()) return { kind: 'env' };
  const path = configuredPath
    ? expandTilde(configuredPath)
    : env[TOKEN_FILE_ENV] ||
      env[LEGACY_TOKEN_FILE_ENV] ||
      join(env.HOME || homedir(), DEFAULT_TOKEN_FILE);
  try {
    const info = lstatSync(path);
    if (!info.isFile()) return { kind: 'missing', path, problem: 'is not a regular file' };
    if ((info.mode & 0o077) !== 0) {
      return { kind: 'missing', path, problem: 'is readable by group/other (chmod 600)' };
    }
    return { kind: 'file', path };
  } catch {
    return { kind: 'missing', path };
  }
}

/** The setup token from CLAUDE_CODE_OAUTH_TOKEN or a private (0600) token file. */
export function readClaudeSetupToken(
  env: Readonly<Record<string, string | undefined>> = process.env,
  configuredPath?: string
): string | undefined {
  const source = locateClaudeSetupToken(env, configuredPath);
  if (source.kind === 'env') return env[TOKEN_ENV]?.trim();
  if (source.kind === 'missing') return undefined;
  try {
    return readFileSync(source.path, 'utf8').trim() || undefined;
  } catch {
    return undefined;
  }
}

export function buildEnv(
  turnEnv: Readonly<Record<string, string | undefined>>,
  token: string
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(turnEnv)) {
    if (value !== undefined && !STRIPPED_ENV.includes(name)) env[name] = value;
  }
  return { ...env, ...JAIL_ENV, [TOKEN_ENV]: token };
}

export function isAuthFailure(text: string): boolean {
  const normalized = text.toLowerCase();
  return (
    normalized.includes('not logged in') ||
    normalized.includes('please run /login') ||
    normalized.includes('invalid api key') ||
    normalized.includes('oauth token has expired') ||
    normalized.includes('authentication_error')
  );
}
