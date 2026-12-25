/**
 * The README is the interface: its key tables must name exactly the keys the schemas accept,
 * and its workflow example must work as written (test/archon.test.ts also runs it).
 */
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync } from 'node:fs';
import { existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';
import { agyConfigSchema } from '../src/agy/config';
import { claudeCliConfigSchema } from '../src/claude-cli/config';
import { budgetSchema } from '../src/fuse/budget-fuse';
import { resolveBudget } from '../src/fuse/resolve';
import { jailSandboxSchema, resolveSandbox } from '../src/jail/sandbox';
import { documentedKeys, readmeExample } from './readme';

describe('the README lists every key, and only keys that exist', () => {
  for (const [table, schema] of [
    ['claude-cli', claudeCliConfigSchema],
    ['agy', agyConfigSchema],
    ['sandbox', jailSandboxSchema],
    ['budget', budgetSchema],
  ] as const) {
    test(table, () => {
      expect(documentedKeys(table).sort()).toEqual(Object.keys(schema.shape).sort());
    });
  }
});

describe('the README workflow example', () => {
  const root = mkdtempSync(join(tmpdir(), 'archon-readme-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const env = {
    PATH: process.env.PATH as string,
    HOME: join(root, 'home'),
    XDG_RUNTIME_DIR: join(root, 'runtime'),
    WORKFLOW_ID: '0f0e0d0c-0000-4000-8000-000000000001',
  };
  const slot = join(env.XDG_RUNTIME_DIR, 'archon-jail', env.WORKFLOW_ID, 'write');

  test('has a jailed node on the per-run convention, with a valid budget', () => {
    const jailedNodes = readmeExample().nodes.filter(node => node.sandbox);
    expect(jailedNodes).toHaveLength(1);
    const { supervisor, budget } = resolveSandbox(jailedNodes[0]?.sandbox, env);
    expect(supervisor).toEqual({
      policyPath: join(slot, 'policy.json'),
      supervisorBin: join(slot, 'supervisor'),
    });
    expect(resolveBudget(budget)).toBeDefined();
  });

  test('publishes a private slot, and cleans the run folder up whatever happened', () => {
    const [publish, , cleanup] = readmeExample().nodes;
    mkdirSync(env.XDG_RUNTIME_DIR, { recursive: true, mode: 0o700 });
    mkdirSync(join(env.HOME, '.config', 'my-jail'), { recursive: true });
    mkdirSync(join(env.HOME, '.local', 'lib', 'my-jail'), { recursive: true });
    writeFileSync(join(env.HOME, '.config', 'my-jail', 'policy.json'), '{}', { mode: 0o644 });
    const run = (script: string | undefined) =>
      Bun.spawnSync(['bash', '-c', script ?? 'exit 1'], { env }).exitCode;

    expect(run(publish?.bash)).toBe(0);
    // A second run over an existing slot (a resumed run) must work too.
    expect(run(publish?.bash)).toBe(0);
    for (const folder of [slot, join(slot, '..'), join(slot, '..', '..')]) {
      expect(statSync(folder).mode & 0o777).toBe(0o700);
    }
    expect(statSync(join(slot, 'policy.json')).mode & 0o777).toBe(0o600);
    expect(readlinkSync(join(slot, 'supervisor'))).toBe(
      join(env.HOME, '.local', 'lib', 'my-jail', 'supervisor')
    );

    expect(cleanup).toMatchObject({ trigger_rule: 'all_done' });
    expect(run(cleanup?.bash)).toBe(0);
    expect(existsSync(join(slot, '..'))).toBe(false);
  });

  test('the README says how to verify a release', () => {
    const readme = readFileSync(join(import.meta.dir, '..', 'README.md'), 'utf8');
    expect(readme).toContain('## Verify a release');
    expect(readme).toContain(
      'gh attestation verify <file> --repo alexzanco/archon-jailed-providers'
    );
  });
});
