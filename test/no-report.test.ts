/**
 * A jailed turn whose supervisor gives no readable report and does not exit zero has failed,
 * whatever the CLI printed: the supervisor may have been killed or have failed after the turn,
 * so nothing confirms that the jail held. Both plugins end it the same way.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';
import type { ProviderChunk, SendQueryOptions } from '@archon/provider-contract';
import { AgyProvider } from '../src/agy/provider';
import { ClaudeCliProvider } from '../src/claude-cli/provider';
import { collect, expectFailure, resultOf, writeExecutable } from '../src/testing/helpers';

const root = mkdtempSync(join(tmpdir(), 'archon-no-report-'));
const previous = process.env.ARCHON_PROVIDER_SESSIONS_DIR;
process.env.ARCHON_PROVIDER_SESSIONS_DIR = join(root, 'sessions');
afterAll(() => {
  if (previous === undefined) delete process.env.ARCHON_PROVIDER_SESSIONS_DIR;
  else process.env.ARCHON_PROVIDER_SESSIONS_DIR = previous;
  rmSync(root, { recursive: true, force: true });
});

const policy = join(root, 'policy.json');
writeFileSync(policy, '{}');
let count = 0;

const END = { 'exit 0': 'exit 0', 'exit 1': 'exit 1', 'a signal': 'kill -KILL $$' } as const;
type End = keyof typeof END;

/** A program that prints `stdout` and ends as `end` says. */
function program(stdout: string, end: End): string {
  count += 1;
  return writeExecutable(
    root,
    `program-${count}`,
    `#!/bin/sh\ncat <<'OUT'\n${stdout}\nOUT\n${END[end]}\n`
  );
}

interface Run {
  stdout: string;
  end: End;
  jailed: boolean;
}

/** Jailed, the program is the supervisor; unjailed, it is the CLI. Either passes stdout on. */
function options({ stdout, end, jailed }: Run): { base: SendQueryOptions; cli: string } {
  const path = program(stdout, end);
  if (!jailed) return { base: { assistantConfig: { allowUnjailed: true } }, cli: path };
  return {
    base: {
      assistantConfig: { supervisorPaths: [root] },
      nodeConfig: { sandbox: { os: 'bwrap', policy_path: policy, supervisor_bin: path } },
    },
    cli: program('', 'exit 1'),
  };
}

const claudeResult = (text: string, isError = false): string =>
  JSON.stringify({ type: 'result', is_error: isError, result: text });

const PROVIDERS = {
  'claude-cli': {
    success: claudeResult('done'),
    cliError: claudeResult('API Error: 529 overloaded_error', true),
    authError: 'Invalid API key · Please run /login',
    turn: (run: Run): Promise<ProviderChunk[]> => {
      const { base, cli } = options(run);
      return collect(
        new ClaudeCliProvider().sendQuery('hi', root, undefined, {
          ...base,
          env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-stub' },
          assistantConfig: { ...base.assistantConfig, auth: 'subscription', claudeBinaryPath: cli },
        })
      );
    },
  },
  agy: {
    success: 'done',
    cliError: 'AGY_ERROR: {"status":"UNAVAILABLE","error_code":529,"retryable":true}',
    authError: 'You are not logged into Antigravity',
    turn: (run: Run): Promise<ProviderChunk[]> => {
      const { base, cli } = options(run);
      return collect(
        new AgyProvider().sendQuery('hi', root, undefined, {
          ...base,
          assistantConfig: {
            ...base.assistantConfig,
            agyBinaryPath: cli,
            transcriptToolEvents: false,
          },
        })
      );
    },
  },
};

for (const [name, { success, cliError, authError, turn }] of Object.entries(PROVIDERS)) {
  describe(`${name}: a jailed turn without a supervisor report`, () => {
    const jailed = (stdout: string, end: End) => turn({ stdout, end, jailed: true });

    for (const end of ['exit 1', 'a signal'] as const) {
      test(`with a result and ${end} fails unknown, so it is not paid for again`, async () => {
        const failure = expectFailure(await jailed(success, end), 'unknown');
        expect(failure.evidence).toContain('without a report');
      });
      test(`without a result and ${end} is misconfigured`, async () => {
        const failure = expectFailure(await jailed('', end), 'misconfigured');
        expect(failure.evidence).toContain('without a report');
      });
    }

    test('with a result and exit 0 succeeds', async () => {
      const chunks = await jailed(success, 'exit 0');
      expect(resultOf(chunks).isError).toBeUndefined();
      expect(chunks).toContainEqual({ type: 'agent_message_chunk', text: 'done' });
    });

    test('keeps the class of an error the CLI reported itself', async () => {
      expectFailure(await jailed(cliError, 'exit 1'), name === 'agy' ? 'transient' : 'overloaded');
      expectFailure(await jailed(authError, 'exit 1'), 'auth');
    });
  });

  describe(`${name}: an unjailed turn is judged as before`, () => {
    const unjailed = (end: End) => turn({ stdout: success, end, jailed: false });

    for (const end of ['exit 1', 'a signal'] as const) {
      test(`with a result and ${end}`, async () => {
        const chunks = await unjailed(end);
        // claude says itself whether it succeeded; agy has only its exit to say so.
        if (name === 'claude-cli') expect(resultOf(chunks)).toMatchObject({ text: 'done' });
        else expectFailure(chunks, 'transient');
      });
    }
  });
}
