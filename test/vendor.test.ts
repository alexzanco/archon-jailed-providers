import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { PROVIDER_PLUGIN_PROTOCOL } from '@archon/provider-contract/plugin';

describe('vendored provider contract', () => {
  test('speaks the protocol recorded in vendor/README.md', () => {
    const readme = readFileSync(join(import.meta.dir, '..', 'vendor', 'README.md'), 'utf8');
    const row = readme.split('\n').find(line => line.startsWith('| `packages/provider-contract`'));
    expect(row).toBeDefined();
    const cells = (row ?? '').split('|').map(cell => cell.trim());
    expect(cells.at(-2)).toBe(String(PROVIDER_PLUGIN_PROTOCOL));
    expect(PROVIDER_PLUGIN_PROTOCOL).toBe(8);
  });
});
