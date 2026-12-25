/**
 * Loaded before every `bun test` (see bunfig.toml). No test may reach a real, paid CLI or the
 * developer's own files: the variables that name a CLI or a credential are removed, HOME is a
 * temporary folder, and `claude` and `agy` on PATH are stubs that only fail.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll } from 'bun:test';

const REMOVED = [
  'CLAUDE_BIN_PATH',
  'AGY_BIN_PATH',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_OAUTH_TOKEN_FILE',
  'CLAUDE_CODE_OAUTH_TOKEN_FILE',
  'ZAI_CORE_ANTHROPIC_API_KEY_FILE',
  'ZANCO_ANTHROPIC_API_KEY_FILE',
  'ARCHON_HOME',
  'ARCHON_PROVIDER_SESSIONS_DIR',
  'XDG_RUNTIME_DIR',
];
for (const name of REMOVED) delete process.env[name];

const root = mkdtempSync(join(tmpdir(), 'archon-jailed-test-env-'));
export const TEST_HOME = join(root, 'home');
export const GUARD_BIN = join(root, 'bin');
mkdirSync(TEST_HOME, { mode: 0o700 });
mkdirSync(GUARD_BIN, { mode: 0o700 });
for (const name of ['claude', 'agy']) {
  const path = join(GUARD_BIN, name);
  writeFileSync(path, '#!/bin/sh\necho "a test reached the CLI on PATH" >&2\nexit 97\n');
  chmodSync(path, 0o755);
}
process.env.HOME = TEST_HOME;
process.env.PATH = `${GUARD_BIN}${delimiter}${process.env.PATH ?? '/usr/bin:/bin'}`;
process.env.ARCHON_JAILED_TEST_HOME = TEST_HOME;

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});
