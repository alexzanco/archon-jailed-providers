/**
 * One stub turn per plugin through the released `zai-core` supervisor and a real bubblewrap
 * jail (REV-P1-036). Runs only when `ZAI_CORE_PYTHON` names a Python with `zai-core-python`
 * installed, as in the `supervisor` CI job; the CLI is a shell stub, so no model is called.
 *
 *   python3 -m venv /tmp/zai && /tmp/zai/bin/pip install zai-core-python
 *   ZAI_CORE_PYTHON=/tmp/zai/bin/python bun test ./test/real-supervisor.test.ts
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';
import type { SendQueryOptions } from '@archon/provider-contract';
import { AgyProvider } from '../src/agy/provider';
import { ClaudeCliProvider } from '../src/claude-cli/provider';
import {
  collect,
  expectFailure,
  resultOf,
  writeExecutable,
  writeGenMetadata,
} from '../src/testing/helpers';

const PYTHON = process.env.ZAI_CORE_PYTHON;

// A skipped `describe` still runs its body, which would leave temporary folders behind.
if (PYTHON) describe('the real supervisor', suite);
else test.skip('the real supervisor (set ZAI_CORE_PYTHON)', () => {});

function suite(): void {
  const root = mkdtempSync(join(tmpdir(), 'archon-real-supervisor-'));
  const previous = process.env.ARCHON_PROVIDER_SESSIONS_DIR;
  process.env.ARCHON_PROVIDER_SESSIONS_DIR = join(root, 'sessions');
  afterAll(() => {
    if (previous === undefined) delete process.env.ARCHON_PROVIDER_SESSIONS_DIR;
    else process.env.ARCHON_PROVIDER_SESSIONS_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });

  const supervisor = writeExecutable(
    root,
    'supervisor',
    `#!/bin/sh\nexec "${PYTHON}" "${join(import.meta.dir, 'supervisor', 'stub_supervisor.py')}" "$@"\n`
  );
  const secret = join(root, 'host-secret');
  writeFileSync(secret, 'HOST-ONLY');
  const packet = join(root, 'packet.json');
  writeFileSync(packet, JSON.stringify({ packet: 'stub.v1', runId: 'ci', externalId: 'ci' }));
  const output = join(root, 'output');
  mkdirSync(output);
  const policy = join(root, 'policy.json');
  // zai-core 0.13.0 or later refuses an `agy` command whose policy does not name the engine. Releases
  // before 0.12.0 do not know the key and refuse it.
  const namesEngine = PYTHON
    ? Bun.spawnSync([
        PYTHON,
        '-c',
        'import sys\nfrom zai_core.sandbox import supervisor as s\n' +
          'sys.exit("engine" not in getattr(s, "POLICY_KEYS", ()))',
      ]).exitCode === 0
    : false;
  const writePolicy = (engine: 'agy' | 'claude'): void =>
    writeFileSync(
      policy,
      JSON.stringify({
        run_id: 'ci',
        stage: 'stub',
        item_key: 'ci',
        external_id: 'ci',
        packet_type: 'stub.v1',
        packet,
        rw_output: output,
        // A CLI author needs a networked class: only then is its capture root bound.
        net: 'egress',
        capabilities: ['gate.run-deterministic'],
        max_wall_time_s: 60,
        ...(namesEngine ? { engine } : {}),
      })
    );
  const options = (assistantConfig: Record<string, unknown>): SendQueryOptions => ({
    env: {
      CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-stub',
      ARTIFACTS_DIR: join(root, 'artifacts'),
    },
    assistantConfig: {
      ...assistantConfig,
      supervisorPaths: [root],
    },
    nodeConfig: { sandbox: { os: 'bwrap', policy_path: policy, supervisor_bin: supervisor } },
  });
  /** What the stub could see of the host, as it reports it. */
  const PROBE = `if cat "${secret}" >/dev/null 2>&1; then seen=LEAKED; else seen=jailed; fi`;
  const record = (session: string): unknown =>
    JSON.parse(
      readFileSync(join(root, 'artifacts', 'provider-sessions', session, 'supervisor.json'), 'utf8')
    );

  test('a claude-cli turn runs in the jail, with its transcript and record', async () => {
    writePolicy('claude');
    const claude = writeExecutable(
      root,
      'claude',
      `#!/bin/sh
while [ "$#" -gt 0 ]; do case "$1" in --session-id) shift; s="$1" ;; esac; shift; done
${PROBE}
mkdir -p "$HOME/.claude/projects/p"
echo '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Read","input":{}}]}}' > "$HOME/.claude/projects/p/$s.jsonl"
printf '{"type":"result","is_error":false,"result":"%s","session_id":"%s"}\\n' "$seen" "$s"
`
    );
    const chunks = await collect(
      new ClaudeCliProvider().sendQuery(
        'hi',
        root,
        undefined,
        options({ claudeBinaryPath: claude, auth: 'subscription' })
      )
    );
    const result = resultOf(chunks);
    expect(result).toMatchObject({ text: 'jailed' });
    expect(chunks.filter(chunk => chunk.type === 'tool_call')).toHaveLength(1);
    expect(record(result.sessionId as string)).toMatchObject({ status: 'ok', returncode: 0 });
  }, 90_000);

  test('an agy turn runs in the jail, with its token usage and record', async () => {
    const database = join(output, 'tokens.db');
    writeGenMetadata(database, [{ newInput: 10, output: 4, cached: 6 }]);
    const conversation = 'c0ffee00-0e1d-4f02-baa6-061587e90cd4';
    writePolicy('agy');
    const agy = writeExecutable(
      root,
      'agy',
      `#!/bin/sh
while [ "$#" -gt 0 ]; do if [ "$1" = "--log-file" ]; then shift; log="$1"; fi; shift; done
${PROBE}
app="$HOME/.gemini/antigravity-cli"
mkdir -p "$app/conversations"
cp /workspace/output/tokens.db "$app/conversations/${conversation}.db"
printf 'CLI app data directory: %s\\nPrint mode: conversation=%s\\n' "$app" "${conversation}" > "$log"
printf '%s' "$seen"
`
    );
    const chunks = await collect(
      new AgyProvider().sendQuery('hi', root, undefined, options({ agyBinaryPath: agy }))
    );
    expect(chunks).toContainEqual({ type: 'agent_message_chunk', text: 'jailed' });
    expect(resultOf(chunks).tokens).toMatchObject({ input: 16, output: 4 });
    expect(record(conversation)).toMatchObject({ status: 'ok' });
  }, 90_000);

  test('a long prompt reaches the CLI, or the supervisor is named as too old', async () => {
    writePolicy('claude');
    const claude = writeExecutable(
      root,
      'claude-count',
      `#!/bin/sh
while [ "$#" -gt 0 ]; do case "$1" in --session-id) shift; s="$1" ;; esac; shift; done
printf '{"type":"result","is_error":false,"result":"%s","session_id":"%s"}\\n' "$(wc -c)" "$s"
`
    );
    const prompt = '€'.repeat(100 * 1024);
    const chunks = await collect(
      new ClaudeCliProvider().sendQuery(
        prompt,
        root,
        undefined,
        options({ claudeBinaryPath: claude, auth: 'subscription' })
      )
    );
    const help = execFileSync(supervisor, ['run', '--help'], { encoding: 'utf8' });
    if (help.includes('--stdin-file')) {
      expect(resultOf(chunks)).toMatchObject({ text: String(Buffer.byteLength(prompt)) });
    } else {
      expect(expectFailure(chunks, 'misconfigured').evidence).toContain('0.11.0');
    }
  }, 90_000);
}
