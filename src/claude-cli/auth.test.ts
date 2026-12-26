import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { locateApiKeyFile } from './auth';

function home(): string {
  return mkdtempSync(join(tmpdir(), 'auth-test-'));
}

function keyFile(root: string, dir: string): string {
  mkdirSync(join(root, dir), { recursive: true });
  const path = join(root, dir, 'anthropic-api-key');
  writeFileSync(path, 'sk-ant-canary\n');
  chmodSync(path, 0o600);
  return path;
}

describe('locateApiKeyFile', () => {
  test('defaults to the zai-core config directory', () => {
    const root = home();
    const path = keyFile(root, '.config/zai-core');
    expect(locateApiKeyFile({ HOME: root })).toEqual({ kind: 'file', path });
  });

  test('an old zanco path that is not a folder is no problem', () => {
    const root = home();
    mkdirSync(join(root, '.config'));
    writeFileSync(join(root, '.config/zanco'), '');
    const path = join(root, '.config/zai-core/anthropic-api-key');
    expect(locateApiKeyFile({ HOME: root })).toEqual({ kind: 'missing', path });
  });

  test('does not use a key in the old zanco directory, and says to move it', () => {
    const root = home();
    const old = keyFile(root, '.config/zanco');
    // Unreadable to us: it must be reported without being opened.
    chmodSync(old, 0o000);
    const source = locateApiKeyFile({ HOME: root });
    expect(source).toMatchObject({
      kind: 'missing',
      path: join(root, '.config/zai-core/anthropic-api-key'),
    });
    expect(source.kind === 'missing' && source.problem).toContain(
      'move ~/.config/zanco/anthropic-api-key to ~/.config/zai-core/'
    );
    expect(statSync(old).mode & 0o777).toBe(0);
  });

  test('prefers the zai-core directory when both exist', () => {
    const root = home();
    keyFile(root, '.config/zanco');
    const path = keyFile(root, '.config/zai-core');
    expect(locateApiKeyFile({ HOME: root })).toEqual({ kind: 'file', path });
  });

  test('reports the zai-core path when neither exists', () => {
    const root = home();
    expect(locateApiKeyFile({ HOME: root })).toEqual({
      kind: 'missing',
      path: join(root, '.config/zai-core/anthropic-api-key'),
    });
  });

  test('a group-readable zai-core file is reported, not skipped for the legacy one', () => {
    const root = home();
    keyFile(root, '.config/zanco');
    const path = keyFile(root, '.config/zai-core');
    chmodSync(path, 0o640);
    expect(locateApiKeyFile({ HOME: root }).kind).toBe('missing');
    expect(locateApiKeyFile({ HOME: root }).path).toBe(path);
  });

  test('reads $ZAI_CORE_ANTHROPIC_API_KEY_FILE, not the old zanco variable', () => {
    const root = home();
    const path = keyFile(root, 'elsewhere');
    expect(locateApiKeyFile({ HOME: root, ZAI_CORE_ANTHROPIC_API_KEY_FILE: path }).path).toBe(path);
    expect(locateApiKeyFile({ HOME: root, ZANCO_ANTHROPIC_API_KEY_FILE: path })).toEqual({
      kind: 'missing',
      path: join(root, '.config/zai-core/anthropic-api-key'),
    });
  });
});
