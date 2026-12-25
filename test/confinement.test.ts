/**
 * What a node may not decide for itself (REV-L7-013, REV-P1-037): a node that declares a
 * jail never runs unconfined, and only the operator's config says which supervisor builds
 * it. No macOS builds are published (REV-L6-010).
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';
import type { IAgentProvider } from '@archon/provider-contract';
import { AgyProvider } from '../src/agy/provider';
import { ClaudeCliProvider } from '../src/claude-cli/provider';
import {
  collect,
  EXEC_SUPERVISOR,
  expectFailure,
  resultOf,
  writeExecutable,
} from '../src/testing/helpers';

const root = mkdtempSync(join(tmpdir(), 'archon-confinement-'));
const previous = process.env.ARCHON_PROVIDER_SESSIONS_DIR;
process.env.ARCHON_PROVIDER_SESSIONS_DIR = join(root, 'sessions');
const trusted = join(root, 'trusted');
const other = join(root, 'other');
const trustedLookalike = join(root, 'trusted-not');
for (const directory of [trusted, other, trustedLookalike]) mkdirSync(directory);
const policy = join(root, 'policy.json');
writeFileSync(policy, '{}');

afterAll(() => {
  if (previous === undefined) delete process.env.ARCHON_PROVIDER_SESSIONS_DIR;
  else process.env.ARCHON_PROVIDER_SESSIONS_DIR = previous;
  rmSync(root, { recursive: true, force: true });
});

/** A CLI that answers in both formats and leaves a mark when it ran. */
const cli = writeExecutable(
  root,
  'cli',
  '#!/bin/sh\n' +
    'while [ "$#" -gt 0 ]; do case "$1" in --session-id) shift; s="$1" ;; esac; shift; done\n' +
    'printf \'{"type":"result","is_error":false,"result":"ran","session_id":"%s"}\\n\' "$s"\n'
);

const PLUGINS: [string, IAgentProvider, Record<string, unknown>][] = [
  ['agy', new AgyProvider(), { agyBinaryPath: cli }],
  ['claude-cli', new ClaudeCliProvider(), { claudeBinaryPath: cli, auth: 'subscription' }],
];

describe.each(PLUGINS)('%s', (_, provider, base) => {
  const run = (config: Record<string, unknown>, sandbox: Record<string, unknown>) =>
    collect(
      provider.sendQuery('x', root, undefined, {
        env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-test' },
        assistantConfig: { ...base, ...config },
        nodeConfig: { sandbox: { os: 'bwrap', policy_path: policy, ...sandbox } },
      })
    );
  const supervisor = (directory: string, name: string): string =>
    writeExecutable(directory, `${name}-${String(base.auth ?? 'agy')}`, EXEC_SUPERVISOR);

  test('a jail-declared node never runs unconfined', async () => {
    const chunks = await run(
      { allowUnjailed: true, supervisorPaths: [trusted] },
      { supervisor_bin: join(trusted, 'missing'), fail_closed: false }
    );
    expect(expectFailure(chunks, 'misconfigured').evidence).toContain('is unavailable');
  });

  test('runs a supervisor below a listed directory', async () => {
    const chunks = await run(
      { supervisorPaths: [`${trusted}/`] },
      { supervisor_bin: supervisor(trusted, 'good') }
    );
    expect(resultOf(chunks).isError).toBeUndefined();
  });

  test.each([
    ['another directory', other],
    ['a directory that only starts like a listed one', trustedLookalike],
  ])('refuses a supervisor in %s', async (__, directory) => {
    const chunks = await run(
      { supervisorPaths: [trusted] },
      { supervisor_bin: supervisor(directory, 'bad') }
    );
    expect(expectFailure(chunks, 'misconfigured').evidence).toContain('supervisorPaths');
  });

  test('checks where a symlink leads, not where it is', async () => {
    const out = join(trusted, `link-out-${String(base.auth ?? 'agy')}`);
    symlinkSync(supervisor(other, 'target-out'), out);
    expectFailure(
      await run({ supervisorPaths: [trusted] }, { supervisor_bin: out }),
      'misconfigured'
    );
    const into = join(other, `link-in-${String(base.auth ?? 'agy')}`);
    symlinkSync(supervisor(trusted, 'target-in'), into);
    const chunks = await run({ supervisorPaths: [trusted] }, { supervisor_bin: into });
    expect(resultOf(chunks).isError).toBeUndefined();
  });

  test('without supervisorPaths only the configured supervisorBin runs', async () => {
    const configured = supervisor(other, 'configured');
    const named = await run({ supervisorBin: configured }, {});
    expect(resultOf(named).isError).toBeUndefined();
    const chunks = await run(
      { supervisorBin: configured },
      { supervisor_bin: supervisor(other, 'from-yaml') }
    );
    expect(expectFailure(chunks, 'misconfigured').evidence).toContain('supervisorPaths');
  });

  test('a bare supervisorBin means the one on the plugin PATH, not on the turn PATH', async () => {
    const name = `bare-sup-${String(base.auth ?? 'agy')}`;
    writeExecutable(other, name, EXEC_SUPERVISOR);
    const planted = join(root, `planted-${name}`);
    mkdirSync(planted);
    writeExecutable(planted, name, EXEC_SUPERVISOR);
    const before = process.env.PATH;
    process.env.PATH = `${other}:${before}`;
    try {
      expect(resultOf(await run({ supervisorBin: name }, {})).isError).toBeUndefined();
      const chunks = await collect(
        provider.sendQuery('x', root, undefined, {
          env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-test', PATH: `${planted}:${before}` },
          assistantConfig: { ...base, supervisorBin: name },
          nodeConfig: { sandbox: { os: 'bwrap', policy_path: policy } },
        })
      );
      expect(expectFailure(chunks, 'misconfigured').evidence).toContain('supervisorPaths');
    } finally {
      process.env.PATH = before;
    }
  });

  test('a relative entry is misconfigured', async () => {
    const chunks = await run(
      { supervisorPaths: ['trusted'] },
      { supervisor_bin: supervisor(trusted, 'relative') }
    );
    expect(expectFailure(chunks, 'misconfigured').evidence).toContain('absolute');
  });
});

test('release builds are Linux only', () => {
  const build = readFileSync(join(import.meta.dir, '..', 'scripts', 'build.ts'), 'utf8');
  expect(/const ALL_TARGETS = \[[^\]]*\]/.exec(build)?.[0]).not.toContain('darwin');
});
