import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';

import { thirdPartyNotices } from '../scripts/notices';

const ROOT = join(import.meta.dir, '..');

describe('third-party notices', () => {
  test('the build ships them and lists them in checksums.txt', () => {
    const out = mkdtempSync(join(tmpdir(), 'archon-notices-'));
    try {
      const built = Bun.spawnSync([process.execPath, 'scripts/build.ts', '--out', out], {
        cwd: ROOT,
      });
      expect(built.exitCode).toBe(0);
      const notices = readFileSync(join(out, 'THIRD_PARTY_NOTICES.txt'), 'utf8');
      for (const expected of [
        '@archon/provider-contract',
        'Cole Medin',
        'zod',
        'Colin McDonnell',
        'jsonrepair',
        'Jos de Jong',
        'Bun itself is MIT-licensed.',
        'JavaScriptCore',
        'GNU LIBRARY GENERAL PUBLIC LICENSE',
        'GNU LESSER GENERAL PUBLIC LICENSE',
        `https://github.com/oven-sh/bun/tree/bun-v${Bun.version}`,
        'https://github.com/oven-sh/WebKit/tree/',
        'relink',
      ]) {
        expect(notices).toContain(expected);
      }
      const digest = createHash('sha256').update(notices).digest('hex');
      expect(readFileSync(join(out, 'checksums.txt'), 'utf8')).toContain(
        `${digest}  THIRD_PARTY_NOTICES.txt\n`
      );
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 120_000);

  test('fail on a bundled package without a license text, also a transitive one', () => {
    const root = mkdtempSync(join(tmpdir(), 'archon-notices-'));
    try {
      const add = (dir: string, manifest: object, license?: string): void => {
        mkdirSync(join(root, dir), { recursive: true });
        writeFileSync(join(root, dir, 'package.json'), JSON.stringify(manifest));
        if (license) writeFileSync(join(root, dir, 'LICENSE'), license);
      };
      add('.', { dependencies: { a: '1.0.0' } });
      add('node_modules/a', { dependencies: { b: '1.0.0' } }, 'license of a');
      add('node_modules/b', {});
      expect(() => thirdPartyNotices(root)).toThrow('No license file in the installed package b');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('refuse another Bun version than the one they describe', () => {
    expect(() => thirdPartyNotices(ROOT, '0.0.0')).toThrow(/not 0\.0\.0/);
  });
});
