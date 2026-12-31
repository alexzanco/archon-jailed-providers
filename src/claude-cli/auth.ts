import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { userHome } from '../jail/home';
import { expandTilde } from '../jail/os-jail';

/**
 * Authentication for the jailed `claude -p`. `assistants.claude-cli.auth` picks one of three
 * modes (see {@link AuthMode}); there is no default, the choice is the operator's:
 *
 * - `subscription`: a long-lived `claude setup-token` token
 *   handed into the jail by name (`--pass-env CLAUDE_CODE_OAUTH_TOKEN`). The jailed CLI holds
 *   the real token, so a prompt-injected step can read and exfiltrate it. Never the host's own
 *   rotating login (a jailed copy of it could log the host session out). `ANTHROPIC_API_KEY`
 *   never reaches the CLI, so a run cannot silently bill the API.
 * - `api-key`: the key stays in a host file. The supervisor relays the API for the run
 *   (`--credential anthropic-api-key:<file>`); the jail holds no real credential.
 * - `subscription-relay` (opt-in, read the terms note in README first): as `api-key`, but the
 *   relayed credential is the setup token (`--credential claude-setup-token:<file>`).
 *
 * The plugin never reads a relayed secret: it only names the file for the supervisor.
 */

export const TOKEN_ENV = 'CLAUDE_CODE_OAUTH_TOKEN';

// Archon strips most CLAUDE_CODE_* variables, so the file setting has its own prefix; the
// old name is a fallback.
const TOKEN_FILE_ENV = 'CLAUDE_OAUTH_TOKEN_FILE';
const LEGACY_TOKEN_FILE_ENV = 'CLAUDE_CODE_OAUTH_TOKEN_FILE';
const DEFAULT_TOKEN_FILE = '.config/claude/oauth-token';

export const AUTH_MODES = ['subscription', 'api-key', 'subscription-relay'] as const;
export type AuthMode = (typeof AUTH_MODES)[number];

export const AUTH_CHOICE_HINT =
  'assistants.claude-cli.auth is not set and has no default. Choose one: ' +
  '`api-key` (recommended): your API key stays on the host and the supervisor relays it; the ' +
  'jail holds no real credential, though a running step can spend quota through the relay. ' +
  '`subscription-relay`: the same relay for your `claude setup-token` token; read the README ' +
  "note on Anthropic's terms first. " +
  '`subscription`: the setup token is put into the jail, where a step can read it and send ' +
  'it wherever the jail can connect.';

export const API_KEY_ENV = 'ANTHROPIC_API_KEY';
const API_KEY_FILE_ENV = 'ZAI_CORE_ANTHROPIC_API_KEY_FILE';
const DEFAULT_API_KEY_FILE = '.config/zai-core/anthropic-api-key';
// Where the key lived before zai-core 0.8.0. It is not read, only named to whoever still has it.
const OLD_API_KEY_FILE = '.config/zanco/anthropic-api-key';

export const API_KEY_HINT =
  'Run `zai-core setup` (or save the key on one line in ~/.config/zai-core/anthropic-api-key, ' +
  'chmod 600).';

export const SETUP_HINT =
  'Run `claude setup-token` and save the token on one line in ~/.config/claude/oauth-token ' +
  '(chmod 600), or set CLAUDE_CODE_OAUTH_TOKEN.';

/** Quiet, non-secret settings the jailed CLI needs; passed by name with the token. */
export const JAIL_ENV: Record<string, string> = {
  IS_SANDBOX: '1',
  DISABLE_AUTOUPDATER: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
};

/** Names the model the CLI uses for its side work, such as reading a page for WebFetch. */
export const HELPER_MODEL_ENV = 'ANTHROPIC_DEFAULT_HAIKU_MODEL';
export const DEFAULT_HELPER_MODEL = 'claude-haiku-5-5';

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

export type FileSource =
  { kind: 'file'; path: string } | { kind: 'missing'; path: string; problem?: string };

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
      join(env.HOME || userHome(), DEFAULT_TOKEN_FILE);
  return checkPrivateFile(path);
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

/**
 * The API key file: configured path, `$ZAI_CORE_ANTHROPIC_API_KEY_FILE`, else the zai-core
 * default.
 */
export function locateApiKeyFile(
  env: Readonly<Record<string, string | undefined>>,
  configuredPath?: string
): FileSource {
  if (configuredPath) return checkPrivateFile(expandTilde(configuredPath));
  const fromEnv = env[API_KEY_FILE_ENV];
  if (fromEnv) return checkPrivateFile(fromEnv);
  const home = env.HOME || userHome();
  const current = checkPrivateFile(join(home, DEFAULT_API_KEY_FILE));
  if (current.kind === 'missing' && current.problem === undefined) {
    // `lstat` only: the old file is never opened, moved or changed.
    if (isThere(join(home, OLD_API_KEY_FILE))) {
      const problem =
        `does not exist. ~/${OLD_API_KEY_FILE} is no longer read: ` +
        `move ~/${OLD_API_KEY_FILE} to ~/.config/zai-core/`;
      return { ...current, problem };
    }
  }
  return current;
}

/** False also when the folder above it cannot be searched: this only words a hint. */
function isThere(path: string): boolean {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return false;
  }
}

function checkPrivateFile(path: string): FileSource {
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

/** The API key, read only for `allowUnjailed` runs (a jailed run never reads it). */
export function readApiKey(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8').trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The child environment. `secrets` is the one place a real credential may enter it: the setup
 * token for `subscription`, or the API key for an unjailed `api-key` run. A relayed run passes
 * none.
 */
export function buildEnv(
  turnEnv: Readonly<Record<string, string | undefined>>,
  secrets: Readonly<Record<string, string>> = {}
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(turnEnv)) {
    if (value !== undefined && !STRIPPED_ENV.includes(name)) env[name] = value;
  }
  return { ...env, ...JAIL_ENV, ...secrets };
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
