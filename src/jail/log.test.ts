import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';
import type { ProviderLog } from '@archon/provider-contract/plugin';
import { createPluginLog } from './log';

const tmpRoot = mkdtempSync(join(tmpdir(), 'archon-plugin-log-'));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

describe('plugin log', () => {
  test('writes JSON lines with serialized errors', () => {
    const file = join(tmpRoot, 'nested', 'provider.log');
    const log = createPluginLog({ file, component: 'agy' });
    log.info('turn.started', { resumed: false });
    log.warn('turn.copy_failed', { err: new Error('boom') });
    const lines = readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    expect(lines[0]).toMatchObject({ level: 'info', component: 'agy', event: 'turn.started' });
    expect(lines[1].err).toEqual({ name: 'Error', message: 'boom' });
  });

  test('sends the host only the enum binding', async () => {
    const records: ProviderLog[] = [];
    const log = createPluginLog({
      sink: async record => {
        records.push(record);
      },
    });
    await log.host('error', { failureClass: 'misconfigured' });
    expect(records).toEqual([
      { level: 'error', msg: 'provider.event', bindings: { failureClass: 'misconfigured' } },
    ]);
  });

  test('never fails when it cannot write', () => {
    const log = createPluginLog({ file: '/proc/forbidden/provider.log' });
    expect(() => log.error('x')).not.toThrow();
  });
});
