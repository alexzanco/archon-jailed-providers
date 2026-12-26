/**
 * The plugins use a supervisor's exit code only as zero or non-zero; the envelope's `status`
 * classifies a failed turn. zai-core 0.13.0 renumbers the exit codes and keeps the statuses, so
 * both generations must end a turn the same way, also when the report is missing or cut off.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, test } from 'bun:test';
import type { SendQueryOptions } from '@archon/provider-contract';
import { AgyProvider } from '../src/agy/provider';
import { ClaudeCliProvider } from '../src/claude-cli/provider';
import { collect, expectFailure, writeExecutable } from '../src/testing/helpers';

const root = mkdtempSync(join(tmpdir(), 'archon-exit-codes-'));
const previous = process.env.ARCHON_PROVIDER_SESSIONS_DIR;
process.env.ARCHON_PROVIDER_SESSIONS_DIR = join(root, 'sessions');
afterAll(() => {
  if (previous === undefined) delete process.env.ARCHON_PROVIDER_SESSIONS_DIR;
  else process.env.ARCHON_PROVIDER_SESSIONS_DIR = previous;
  rmSync(root, { recursive: true, force: true });
});

/** status, the failure class, the exit code of zai-core before 0.13.0 and from it. */
const CASES = [
  ['SANDBOX_FAIL_CLOSED', 'misconfigured', 2, 120],
  ['BROKER_FAILED', 'misconfigured', 3, 121],
  ['AUTHOR_EXIT_NONZERO', 'unknown', 2, 122],
  ['SOMETHING_ELSE', 'unknown', 2, 123],
  ['BUDGET_ABORT', 'budget_exceeded', 124, 124],
  ['AUTHOR_TURN_EXIT_STALLED', 'unknown', 125, 125],
] as const;

const policy = join(root, 'policy.json');
writeFileSync(policy, '{}');
const cli = writeExecutable(root, 'cli', '#!/bin/sh\nexit 97\n');
let count = 0;

function options(stdout: string, code: number): SendQueryOptions {
  count += 1;
  const supervisor = writeExecutable(
    root,
    `supervisor-${count}`,
    `#!/bin/sh\ncat <<'REPORT'\n${stdout}\nREPORT\nexit ${code}\n`
  );
  return {
    assistantConfig: { supervisorPaths: [root] },
    nodeConfig: { sandbox: { os: 'bwrap', policy_path: policy, supervisor_bin: supervisor } },
  };
}

const PROVIDERS = {
  'claude-cli': (stdout: string, code: number) => {
    const base = options(stdout, code);
    return collect(
      new ClaudeCliProvider().sendQuery('hi', root, undefined, {
        ...base,
        env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-stub' },
        assistantConfig: { ...base.assistantConfig, auth: 'subscription', claudeBinaryPath: cli },
      })
    );
  },
  agy: (stdout: string, code: number) => {
    const base = options(stdout, code);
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
};

const report = (status: string): string =>
  JSON.stringify({ status, returncode: 1, stdout: '', stderr: 'why' });

for (const [provider, turn] of Object.entries(PROVIDERS)) {
  describe(`${provider}: supervisor exit codes of zai-core before and from 0.13.0`, () => {
    for (const [status, failure, oldCode, newCode] of CASES) {
      for (const code of [oldCode, newCode]) {
        test(`${status}, exit ${code}`, async () => {
          expectFailure(await turn(report(status), code), failure);
        });
        test(`no report, exit ${code}`, async () => {
          expectFailure(await turn('', code), 'misconfigured');
        });
        test(`cut-off report of ${status}, exit ${code}`, async () => {
          expectFailure(await turn(report(status).slice(0, -5), code), 'misconfigured');
        });
      }
    }
  });
}
