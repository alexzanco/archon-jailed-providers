import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';
import type { ProviderChunk, SendQueryOptions } from '@archon/provider-contract';
import {
  collect,
  EXEC_SUPERVISOR,
  expectFailure,
  HOME_SUPERVISOR,
  resultOf,
  writeExecutable,
  writeGenMetadata,
} from '../testing/helpers';
import { assertModelPinHonoured } from './classify';
import { AgyProvider } from './provider';
import { readAgyTranscriptEvents } from './transcript';

const tmpRoot = mkdtempSync(join(tmpdir(), 'archon-agy-provider-'));
const sessionsDir = join(tmpRoot, 'provider-sessions');
const previousSessionsDir = process.env.ARCHON_PROVIDER_SESSIONS_DIR;
process.env.ARCHON_PROVIDER_SESSIONS_DIR = sessionsDir;

afterAll(() => {
  if (previousSessionsDir === undefined) delete process.env.ARCHON_PROVIDER_SESSIONS_DIR;
  else process.env.ARCHON_PROVIDER_SESSIONS_DIR = previousSessionsDir;
  rmSync(tmpRoot, { recursive: true, force: true });
});

const exe = (name: string, content: string): string => writeExecutable(tmpRoot, name, content);

function policy(name: string): string {
  const path = join(tmpRoot, `${name}-policy.json`);
  writeFileSync(path, '{}');
  return path;
}

function jailed(supervisorBin: string, policyPath: string, extra: Record<string, unknown> = {}) {
  return {
    sandbox: {
      os: 'bwrap',
      policy_path: policyPath,
      supervisor_bin: supervisorBin,
      fail_closed: true,
      ...extra,
    },
  };
}

function withHome<T>(home: string, run: () => Promise<T>): Promise<T> {
  const previous = process.env.HOME;
  process.env.HOME = home;
  return run().finally(() => {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
  });
}

const text = (chunks: readonly ProviderChunk[]): string[] =>
  chunks.flatMap(chunk => (chunk.type === 'agent_message_chunk' ? [chunk.text] : []));

const types = (chunks: readonly ProviderChunk[]): string[] => chunks.map(chunk => chunk.type);

describe('AgyProvider: transcript', () => {
  test('replays the sanitized July 23 native transcript including string BypassSandbox metadata', async () => {
    const fixture = join(import.meta.dir, '__fixtures__', 'sanitized-july23-transcript_full.jsonl');
    const events = await readAgyTranscriptEvents(fixture);
    // Sanitized fixture: 13 representative calls (not the original 63); the string-valued
    // permission metadata is parser data, not a namespace escape.
    expect(events.filter(event => event.kind === 'call')).toHaveLength(13);
    expect(events.filter(event => event.kind === 'result')).toHaveLength(13);
    expect(events[0]).toMatchObject({ kind: 'call', name: 'List Dir', id: '1:0' });
    expect(events[1]).toMatchObject({ kind: 'result', id: '1:0', output: 'ENOENT' });
  });
});

describe('AgyProvider: unjailed runs (allowUnjailed)', () => {
  test('spawns agy --print with supported options', async () => {
    const fakeAgy = exe(
      'agy-args',
      '#!/bin/sh\nfor arg in "$@"; do printf "%s\\n" "$arg"; done > "$AGY_ARGS_FILE"\nprintf "%s" "hello from agy"\n'
    );
    const argsFile = join(tmpRoot, 'args.txt');
    const chunks = await collect(
      new AgyProvider().sendQuery('Say hello', tmpRoot, undefined, {
        env: { AGY_ARGS_FILE: argsFile },
        model: 'Gemini 3.1 Pro (High)',
        assistantConfig: {
          supervisorPaths: [tmpRoot],
          agyBinaryPath: fakeAgy,
          printTimeout: '10s',
          sandbox: true,
          dangerouslySkipPermissions: true,
          transcriptToolEvents: false,
          additionalDirectories: ['/extra/config'],
          allowUnjailed: true,
        },
      })
    );
    expect(chunks).toEqual([
      { type: 'agent_message_chunk', text: 'hello from agy' },
      { type: 'result', stopReason: 'end_turn', tokensUnknown: true },
      { type: 'settled' },
    ]);
    expect(readFileSync(argsFile, 'utf8').trim().split('\n')).toEqual([
      '--print',
      'Say hello',
      '--model',
      'Gemini 3.1 Pro (High)',
      '--print-timeout',
      '10s',
      '--sandbox',
      '--dangerously-skip-permissions',
      '--log-file',
      expect.stringMatching(/\/provider-sessions\/agy\/\.pending-[^/]+\/agy\.log$/),
      '--add-dir',
      '/extra/config',
    ]);
  });

  test('uses prompt augmentation and best-effort JSON parse for output_format', async () => {
    const fakeAgy = exe(
      'agy-json',
      '#!/bin/sh\nfor arg in "$@"; do printf "%s\\n---ARG---\\n" "$arg"; done > "$AGY_ARGS_FILE"\nprintf "%s" "Result: {\\"ok\\":true}"\n'
    );
    const argsFile = join(tmpRoot, 'json-args.txt');
    const chunks = await collect(
      new AgyProvider().sendQuery('Return status', tmpRoot, undefined, {
        env: { AGY_ARGS_FILE: argsFile },
        assistantConfig: {
          supervisorPaths: [tmpRoot],
          agyBinaryPath: fakeAgy,
          transcriptToolEvents: false,
          allowUnjailed: true,
        },
        outputFormat: {
          type: 'json_schema',
          schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
        },
      })
    );
    expect(text(chunks)).toEqual(['Result: {"ok":true}']);
    expect(resultOf(chunks).structuredOutput).toEqual({ ok: true });
    expect(readFileSync(argsFile, 'utf8')).toContain('CRITICAL: Respond with ONLY a JSON object');
  });

  test('a node sandbox: false overrides the configured AGY sandbox and the request model wins', async () => {
    const fakeAgy = exe(
      'agy-node-overrides',
      '#!/bin/sh\nfor arg in "$@"; do printf "%s\\n" "$arg"; done > "$AGY_ARGS_FILE"\n'
    );
    const argsFile = join(tmpRoot, 'node-overrides-args.txt');
    await collect(
      new AgyProvider().sendQuery('Prompt', tmpRoot, undefined, {
        env: { AGY_ARGS_FILE: argsFile },
        model: 'Gemini 3.1 Pro (High)',
        assistantConfig: {
          supervisorPaths: [tmpRoot],
          agyBinaryPath: fakeAgy,
          model: 'Gemini 3.5 Flash (High)',
          sandbox: true,
          transcriptToolEvents: false,
          allowUnjailed: true,
        },
        nodeConfig: { sandbox: false },
      })
    );
    expect(readFileSync(argsFile, 'utf8').trim().split('\n')).toEqual([
      '--print',
      'Prompt',
      '--model',
      'Gemini 3.1 Pro (High)',
      '--log-file',
      expect.stringMatching(/\/agy\.log$/),
    ]);
  });

  test('cleans up a transcript-only capture after an unsupervised run', async () => {
    const argsFile = join(tmpRoot, 'unsupervised-transcript-args.txt');
    const fakeAgy = exe(
      'agy-unsupervised-transcript',
      '#!/bin/sh\nfor arg in "$@"; do printf "%s\\n" "$arg"; done > "$AGY_ARGS_FILE"\nprintf "%s" "done"\n'
    );
    await collect(
      new AgyProvider().sendQuery('transcript only', tmpRoot, undefined, {
        env: { AGY_ARGS_FILE: argsFile },
        assistantConfig: {
          supervisorPaths: [tmpRoot],
          agyBinaryPath: fakeAgy,
          transcriptToolEvents: true,
          allowUnjailed: true,
        },
      })
    );
    const args = readFileSync(argsFile, 'utf8').trim().split('\n');
    const logFilePath = args[args.indexOf('--log-file') + 1] as string;
    expect(existsSync(dirname(logFilePath))).toBe(false);
  });

  test('emits tool calls from the AGY transcript, then the reply, and announces the session', async () => {
    const conversationId = 'ab880491-881c-47be-8553-928097aced5f';
    const appDataDir = join(tmpRoot, 'antigravity-cli-data');
    const fakeAgy = exe(
      'agy-transcript',
      `#!/bin/sh
log_file=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--log-file" ]; then shift; log_file="$1"; fi
  shift
done
transcript_dir="$AGY_APP_DATA_DIR/brain/$AGY_CONVERSATION_ID/.system_generated/logs"
mkdir -p "$transcript_dir"
printf 'I0622 common.go:156] CLI app data directory: %s\\nI0622 printmode.go:156] Print mode: conversation=%s, sending message\\n' "$AGY_APP_DATA_DIR" "$AGY_CONVERSATION_ID" > "$log_file"
cat > "$transcript_dir/transcript_full.jsonl" <<'JSONL'
{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","content":"Run pwd"}
{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","tool_calls":[{"name":"run_command","args":{"CommandLine":"pwd","Cwd":"/repo"}}]}
{"step_index":2,"source":"MODEL","type":"RUN_COMMAND","status":"DONE","content":"Created At: now\\nCompleted At: now\\n\\nOutput:\\n/repo\\n"}
{"step_index":3,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","content":"final answer"}
JSONL
sleep 0.4
printf "%s" "final answer"
`
    );
    const chunks = await collect(
      new AgyProvider().sendQuery('Run pwd', tmpRoot, undefined, {
        env: { AGY_APP_DATA_DIR: appDataDir, AGY_CONVERSATION_ID: conversationId },
        assistantConfig: {
          supervisorPaths: [tmpRoot],
          agyBinaryPath: fakeAgy,
          allowUnjailed: true,
        },
      })
    );
    expect(chunks).toEqual([
      { type: 'session', sessionId: conversationId },
      {
        type: 'tool_call',
        toolCallId: '1:0',
        name: 'Run Command',
        rawInput: { CommandLine: 'pwd', Cwd: '/repo' },
      },
      {
        type: 'tool_call_update',
        toolCallId: '1:0',
        status: 'completed',
        output: 'Created At: now\nCompleted At: now\n\nOutput:\n/repo\n',
      },
      { type: 'agent_message_chunk', text: 'final answer' },
      { type: 'result', stopReason: 'end_turn', sessionId: conversationId, tokensUnknown: true },
      { type: 'settled' },
    ]);
  });

  test('streams tool chunks before the final stdout is available', async () => {
    const conversationId = '2d8c56de-4b93-43a5-9290-bf8e0f433901';
    const appDataDir = join(tmpRoot, 'antigravity-cli-live-data');
    const fakeAgy = exe(
      'agy-live-transcript',
      `#!/bin/sh
log_file=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--log-file" ]; then shift; log_file="$1"; fi
  shift
done
transcript_dir="$AGY_APP_DATA_DIR/brain/$AGY_CONVERSATION_ID/.system_generated/logs"
mkdir -p "$transcript_dir"
printf 'CLI app data directory: %s\\nPrint mode: conversation=%s, sending message\\n' "$AGY_APP_DATA_DIR" "$AGY_CONVERSATION_ID" > "$log_file"
cat > "$transcript_dir/transcript_full.jsonl" <<'JSONL'
{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","tool_calls":[{"name":"run_command","args":{"CommandLine":"pwd"}}]}
{"step_index":2,"source":"MODEL","type":"RUN_COMMAND","status":"DONE","content":"Output:\\n/repo\\n"}
JSONL
sleep 1
printf "%s" "final answer"
`
    );
    const generator = new AgyProvider().sendQuery('Run pwd', tmpRoot, undefined, {
      env: { AGY_APP_DATA_DIR: appDataDir, AGY_CONVERSATION_ID: conversationId },
      assistantConfig: { supervisorPaths: [tmpRoot], agyBinaryPath: fakeAgy, allowUnjailed: true },
    });
    const started = Date.now();
    expect((await generator.next()).value).toEqual({ type: 'session', sessionId: conversationId });
    expect((await generator.next()).value).toMatchObject({ type: 'tool_call', toolCallId: '1:0' });
    expect((await generator.next()).value).toMatchObject({
      type: 'tool_call_update',
      status: 'completed',
    });
    expect(Date.now() - started).toBeLessThan(900);
    const rest = await collect({ [Symbol.asyncIterator]: () => generator });
    expect(types(rest)).toEqual(['agent_message_chunk', 'result', 'settled']);
  });

  test('sends heartbeats while the CLI is silent', async () => {
    const fakeAgy = exe('agy-silent', '#!/bin/sh\nsleep 0.5\nprintf "%s" "late"\n');
    const chunks = await collect(
      new AgyProvider({ heartbeatMs: 100 }).sendQuery('wait', tmpRoot, undefined, {
        assistantConfig: {
          supervisorPaths: [tmpRoot],
          agyBinaryPath: fakeAgy,
          allowUnjailed: true,
        },
      })
    );
    expect(chunks.filter(chunk => chunk.type === 'heartbeat').length).toBeGreaterThanOrEqual(2);
    expect(chunks.slice(-3).map(chunk => chunk.type)).toEqual([
      'agent_message_chunk',
      'result',
      'settled',
    ]);
  });
});

describe('AgyProvider: failure classes', () => {
  test('refuses to run unconfined unless allowUnjailed is set', async () => {
    const fakeAgy = exe('agy-unconfined', '#!/bin/sh\nprintf ok\n');
    const failure = expectFailure(
      await collect(
        new AgyProvider().sendQuery('hi', tmpRoot, undefined, {
          assistantConfig: { supervisorPaths: [tmpRoot], agyBinaryPath: fakeAgy },
        })
      ),
      'misconfigured'
    );
    expect(failure.evidence).toMatch(/refuses to run unconfined/);
  });

  test('fails auth with AGY own words when it is not logged in', async () => {
    const fakeAgy = exe(
      'agy-auth',
      '#!/bin/sh\necho "Authentication required. Please sign in to Antigravity." >&2\nexit 1\n'
    );
    const failure = expectFailure(
      await collect(
        new AgyProvider().sendQuery('hello', tmpRoot, undefined, {
          assistantConfig: {
            supervisorPaths: [tmpRoot],
            agyBinaryPath: fakeAgy,
            transcriptToolEvents: false,
            allowUnjailed: true,
          },
        })
      ),
      'auth'
    );
    expect(failure.evidence).toContain('Authentication required. Please sign in to Antigravity.');
    expect(failure.evidence).toContain('AGY is not logged in');
  });

  test('fails quota_exhausted with resetAt from the AGY_ERROR line', async () => {
    const fakeAgy = exe(
      'agy-quota',
      `#!/bin/sh
echo 'AGY_ERROR: {"short_error":"RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 42s.","status":"RESOURCE_EXHAUSTED","error_code":429,"retryable":true}' >&2
exit 1
`
    );
    const before = Date.now();
    const failure = expectFailure(
      await collect(
        new AgyProvider().sendQuery('hello', tmpRoot, undefined, {
          assistantConfig: {
            supervisorPaths: [tmpRoot],
            agyBinaryPath: fakeAgy,
            allowUnjailed: true,
          },
        })
      ),
      'quota_exhausted'
    );
    expect(failure.evidence).toContain('Individual quota reached');
    const resetAt = Date.parse(failure.resetAt ?? '');
    expect(resetAt).toBeGreaterThanOrEqual(before + 41_000);
    expect(resetAt).toBeLessThanOrEqual(Date.now() + 43_000);
  });

  test('fails unknown, so without a retry, on the Gemini content-filter refusal', async () => {
    const fakeAgy = exe(
      'agy-refusal',
      '#!/bin/sh\nprintf "%s" "Your prompt could not be submitted. It may violate the Generative AI Prohibited Use policy."\n'
    );
    const failure = expectFailure(
      await collect(
        new AgyProvider().sendQuery('hello', tmpRoot, undefined, {
          assistantConfig: {
            supervisorPaths: [tmpRoot],
            agyBinaryPath: fakeAgy,
            allowUnjailed: true,
          },
        })
      ),
      'unknown'
    );
    expect(failure.evidence).toContain('prompt could not be submitted');
  });

  test('fails transient on a crash', async () => {
    const fakeAgy = exe('agy-crash', '#!/bin/sh\necho "panic: nil map" >&2\nexit 2\n');
    const failure = expectFailure(
      await collect(
        new AgyProvider().sendQuery('hello', tmpRoot, undefined, {
          assistantConfig: {
            supervisorPaths: [tmpRoot],
            agyBinaryPath: fakeAgy,
            allowUnjailed: true,
          },
        })
      ),
      'transient'
    );
    expect(failure.evidence).toContain('panic: nil map');
  });

  test('fails misconfigured when the binary is missing', async () => {
    const failure = expectFailure(
      await collect(
        new AgyProvider().sendQuery('hello', tmpRoot, undefined, {
          assistantConfig: {
            supervisorPaths: [tmpRoot],
            agyBinaryPath: join(tmpRoot, 'no-such-agy'),
            allowUnjailed: true,
          },
        })
      ),
      'misconfigured'
    );
    expect(failure.evidence).toContain('not an executable file');
  });

  test('fails misconfigured on invalid assistants.agy config', async () => {
    const failure = expectFailure(
      await collect(
        new AgyProvider().sendQuery('hello', tmpRoot, undefined, {
          assistantConfig: { printTimeout: 30 },
        })
      ),
      'misconfigured'
    );
    expect(failure.evidence).toMatch(/^assistants\.agy: printTimeout/);
  });

  test('refuses a run whose pinned model AGY silently downgraded', async () => {
    const fakeAgy = exe(
      'agy-downgraded-model',
      '#!/bin/sh\nwhile [ $# -gt 0 ]; do\n  if [ "$1" = "--log-file" ]; then shift; printf "Model ID gemini-3.6-flash-medium not in local config, defaulting to CCPA\\n" > "$1"; fi\n  shift\ndone\nprintf "%s" "answered anyway"\n'
    );
    const supervisor = exe('downgraded-model-supervisor', EXEC_SUPERVISOR);
    const failure = expectFailure(
      await collect(
        new AgyProvider().sendQuery('pin me', tmpRoot, undefined, {
          model: 'gemini-3.6-flash-medium',
          assistantConfig: {
            supervisorPaths: [tmpRoot],
            agyBinaryPath: fakeAgy,
            transcriptToolEvents: false,
          },
          nodeConfig: jailed(supervisor, policy('downgraded-model')),
        })
      ),
      'misconfigured'
    );
    expect(failure.evidence).toMatch(/did not honour requested model/);
  });

  test('accepts the bootstrap fallback when AGY later resolves the pin', () => {
    const honoured = [
      'I0806 21:58:04.417746 resolver.go:85] Model ID gemini-3.6-flash-medium not in local config, defaulting to CCPA',
      'I0806 21:58:04.938295 model_configs.go:59] Auth mode is unspecified, skipping fetchAvailableModels',
      'I0806 21:58:06.423278 model_resolver.go:73] Resolving model gemini-3.6-flash-medium',
    ].join('\n');
    expect(() => assertModelPinHonoured('gemini-3.6-flash-medium', honoured)).not.toThrow();
    expect(() =>
      assertModelPinHonoured(
        'gemini-3.6-flash-medium',
        'Model ID gemini-3.6-flash-medium not in local config, defaulting to CCPA'
      )
    ).toThrow(/did not honour requested model/);
  });
});

describe('AgyProvider: OS jail', () => {
  test('prefixes a jailed node with the supervisor and keeps AGY sandbox off', async () => {
    const fakeAgy = exe('agy-jailed', '#!/bin/sh\nprintf "%s" "unreachable"\n');
    const fakeSupervisor = exe(
      'supervisor-args',
      '#!/bin/sh\nfor arg in "$@"; do printf "%s\\n" "$arg"; done > "$SUPERVISOR_ARGS_FILE"\nprintf "%s" "jailed"\n'
    );
    const policyPath = policy('stage');
    const argsFile = join(tmpRoot, 'supervisor-args.txt');
    const chunks = await collect(
      new AgyProvider().sendQuery('jail me', tmpRoot, undefined, {
        env: { SUPERVISOR_ARGS_FILE: argsFile },
        assistantConfig: {
          supervisorPaths: [tmpRoot],
          agyBinaryPath: fakeAgy,
          sandbox: true,
          transcriptToolEvents: false,
        },
        nodeConfig: jailed(fakeSupervisor, policyPath),
      })
    );
    expect(text(chunks)).toEqual(['jailed']);
    const supervisorArgs = readFileSync(argsFile, 'utf8').trim().split('\n');
    expect(supervisorArgs.slice(0, 3)).toEqual(['run', '--policy', policyPath]);
    expect(supervisorArgs).toContain('--');
    expect(supervisorArgs).toContain(fakeAgy);
    expect(supervisorArgs).not.toContain('--sandbox');
  });

  test('expands ${VAR} in policy_path and supervisor_bin from the turn env', async () => {
    const runtime = join(tmpRoot, 'runtime-expand');
    const jailDir = join(runtime, 'archon-jail', 'run-7', 'curate');
    mkdirSync(jailDir, { recursive: true });
    writeFileSync(join(jailDir, 'policy.json'), '{}');
    writeExecutable(
      jailDir,
      'supervisor',
      '#!/bin/sh\nprintf "%s\\n" "$@" > "$SUPERVISOR_ARGS_FILE"\nprintf ok\n'
    );
    const fakeAgy = exe('agy-expand', '#!/bin/sh\nprintf ok\n');
    const argsFile = join(tmpRoot, 'expand-args.txt');
    const chunks = await collect(
      new AgyProvider().sendQuery('x', tmpRoot, undefined, {
        env: { JAIL_RUNTIME: runtime, WORKFLOW_ID: 'run-7', SUPERVISOR_ARGS_FILE: argsFile },
        assistantConfig: {
          supervisorPaths: [tmpRoot],
          agyBinaryPath: fakeAgy,
          transcriptToolEvents: false,
        },
        nodeConfig: jailed(
          '${JAIL_RUNTIME}/archon-jail/${WORKFLOW_ID}/curate/supervisor',
          '${JAIL_RUNTIME}/archon-jail/${WORKFLOW_ID}/curate/policy.json'
        ),
      })
    );
    expect(resultOf(chunks).isError).toBeUndefined();
    expect(readFileSync(argsFile, 'utf8').split('\n').slice(0, 3)).toEqual([
      'run',
      '--policy',
      join(jailDir, 'policy.json'),
    ]);
  });

  test('an unset ${VAR} is misconfigured, never an empty path', async () => {
    const fakeAgy = exe('agy-unset-var', '#!/bin/sh\nprintf ok\n');
    const failure = expectFailure(
      await collect(
        new AgyProvider().sendQuery('x', tmpRoot, undefined, {
          assistantConfig: { supervisorPaths: [tmpRoot], agyBinaryPath: fakeAgy },
          nodeConfig: jailed('zai-core-sandbox', '${NO_SUCH_RUNTIME_VAR}/policy.json'),
        })
      ),
      'misconfigured'
    );
    expect(failure.evidence).toContain('${NO_SUCH_RUNTIME_VAR} is not set');
  });

  test('takes the supervisor from assistants.agy.supervisorBin', async () => {
    const fakeAgy = exe('agy-default-supervisor', '#!/bin/sh\nprintf ok\n');
    const supervisor = exe('default-supervisor', EXEC_SUPERVISOR);
    const chunks = await collect(
      new AgyProvider().sendQuery('x', tmpRoot, undefined, {
        assistantConfig: {
          supervisorPaths: [tmpRoot],
          agyBinaryPath: fakeAgy,
          supervisorBin: supervisor,
          transcriptToolEvents: false,
        },
        nodeConfig: { sandbox: { os: 'bwrap', policy_path: policy('default-supervisor') } },
      })
    );
    expect(text(chunks)).toEqual(['ok']);
  });

  test('keeps an explicitly enabled AGY sandbox inside an OS jail', async () => {
    const fakeAgy = exe(
      'agy-explicit-inner-sandbox',
      '#!/bin/sh\nfor arg in "$@"; do printf "%s\\n" "$arg"; done > "$AGY_ARGS_FILE"\n'
    );
    const argsFile = join(tmpRoot, 'explicit-inner-sandbox-args.txt');
    await collect(
      new AgyProvider().sendQuery('jail me', tmpRoot, undefined, {
        env: { AGY_ARGS_FILE: argsFile },
        assistantConfig: {
          supervisorPaths: [tmpRoot],
          agyBinaryPath: fakeAgy,
          sandbox: true,
          transcriptToolEvents: false,
        },
        nodeConfig: jailed(exe('explicit-inner-supervisor', EXEC_SUPERVISOR), policy('inner'), {
          enabled: true,
        }),
      })
    );
    expect(readFileSync(argsFile, 'utf8')).toContain('--sandbox');
  });

  test('seeds the AGY login token into a fresh jail when the host has one', async () => {
    const fakeAgy = exe('agy-seeded', '#!/bin/sh\nprintf "%s" "seeded"\n');
    const fakeSupervisor = exe(
      'seeded-supervisor',
      '#!/bin/sh\nfor arg in "$@"; do printf "%s\\n" "$arg"; done > "$SUPERVISOR_ARGS_FILE"\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n'
    );
    const argsFile = join(tmpRoot, 'seeded-args.txt');
    const fakeHome = join(tmpRoot, 'seeded-home');
    const tokenPath = join(fakeHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    mkdirSync(dirname(tokenPath), { recursive: true });
    writeFileSync(tokenPath, 'host-token');
    await withHome(fakeHome, async () => {
      const chunks = await collect(
        new AgyProvider().sendQuery('seed me', tmpRoot, undefined, {
          env: { SUPERVISOR_ARGS_FILE: argsFile },
          assistantConfig: {
            supervisorPaths: [tmpRoot],
            agyBinaryPath: fakeAgy,
            transcriptToolEvents: false,
          },
          nodeConfig: jailed(fakeSupervisor, policy('seeded')),
        })
      );
      expect(chunks.at(-1)).toEqual({ type: 'settled' });
      const supervisorArgs = readFileSync(argsFile, 'utf8').trim().split('\n');
      expect(supervisorArgs[supervisorArgs.indexOf('--seed-file') + 1]).toBe(
        `${tokenPath}:.gemini/antigravity-cli/antigravity-oauth-token`
      );
      expect(supervisorArgs.indexOf('--seed-file')).toBeLessThan(supervisorArgs.indexOf('--'));
      // The token never appears in what the turn emitted.
      expect(JSON.stringify(chunks)).not.toContain('host-token');
    });
  });

  test('passes no seed when the host has no AGY token', async () => {
    const fakeAgy = exe('agy-unseeded', '#!/bin/sh\nprintf "%s" "unseeded"\n');
    const fakeSupervisor = exe(
      'unseeded-supervisor',
      '#!/bin/sh\nfor arg in "$@"; do printf "%s\\n" "$arg"; done > "$SUPERVISOR_ARGS_FILE"\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n'
    );
    const argsFile = join(tmpRoot, 'unseeded-args.txt');
    const emptyHome = join(tmpRoot, 'empty-home');
    mkdirSync(emptyHome, { recursive: true });
    await withHome(emptyHome, async () => {
      await collect(
        new AgyProvider().sendQuery('no seed', tmpRoot, undefined, {
          env: { SUPERVISOR_ARGS_FILE: argsFile },
          assistantConfig: {
            supervisorPaths: [tmpRoot],
            agyBinaryPath: fakeAgy,
            transcriptToolEvents: false,
          },
          nodeConfig: jailed(fakeSupervisor, policy('unseeded')),
        })
      );
      expect(readFileSync(argsFile, 'utf8')).not.toContain('--seed-file');
    });
  });

  test("seeds AGY 1.6's unified login under the legacy name, and prefers the legacy file", async () => {
    const fakeAgy = exe('agy-unified', '#!/bin/sh\nprintf "%s" "unified"\n');
    const fakeSupervisor = exe(
      'unified-supervisor',
      '#!/bin/sh\nfor arg in "$@"; do printf "%s\\n" "$arg"; done > "$SUPERVISOR_ARGS_FILE"\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n'
    );
    const argsFile = join(tmpRoot, 'unified-args.txt');
    const home = join(tmpRoot, 'unified-home');
    const dir = join(home, '.gemini', 'antigravity-cli');
    const unified = join(dir, 'antigravity-oauth-token-unified');
    const legacy = join(dir, 'antigravity-oauth-token');
    mkdirSync(dir, { recursive: true });
    writeFileSync(unified, 'unified-token');
    const seeded = async (): Promise<string> => {
      await withHome(home, async () => {
        await collect(
          new AgyProvider().sendQuery('seed', tmpRoot, undefined, {
            env: { SUPERVISOR_ARGS_FILE: argsFile },
            assistantConfig: {
              supervisorPaths: [tmpRoot],
              agyBinaryPath: fakeAgy,
              transcriptToolEvents: false,
            },
            nodeConfig: jailed(fakeSupervisor, policy('unified')),
          })
        );
      });
      const args = readFileSync(argsFile, 'utf8').trim().split('\n');
      return args[args.indexOf('--seed-file') + 1] ?? '';
    };
    // AGY reads the legacy name in a fresh HOME and migrates it, so that stays the destination.
    expect(await seeded()).toBe(`${unified}:.gemini/antigravity-cli/antigravity-oauth-token`);
    writeFileSync(legacy, 'legacy-token');
    expect(await seeded()).toBe(`${legacy}:.gemini/antigravity-cli/antigravity-oauth-token`);
  });

  test('seeds the token file configured by assistants.agy.oauthTokenPath, which must exist', async () => {
    const fakeAgy = exe('agy-configured-token', '#!/bin/sh\nprintf "%s" "ok"\n');
    const fakeSupervisor = exe(
      'configured-token-supervisor',
      '#!/bin/sh\nfor arg in "$@"; do printf "%s\\n" "$arg"; done > "$SUPERVISOR_ARGS_FILE"\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n'
    );
    const argsFile = join(tmpRoot, 'configured-token-args.txt');
    const tokenPath = join(tmpRoot, 'custom-agy-token');
    writeFileSync(tokenPath, 'configured-token');
    const options = (oauthTokenPath: string): SendQueryOptions => ({
      env: { SUPERVISOR_ARGS_FILE: argsFile },
      assistantConfig: {
        supervisorPaths: [tmpRoot],
        agyBinaryPath: fakeAgy,
        transcriptToolEvents: false,
        oauthTokenPath,
      },
      nodeConfig: jailed(fakeSupervisor, policy('configured-token')),
    });
    await collect(new AgyProvider().sendQuery('seed', tmpRoot, undefined, options(tokenPath)));
    const supervisorArgs = readFileSync(argsFile, 'utf8').trim().split('\n');
    expect(supervisorArgs[supervisorArgs.indexOf('--seed-file') + 1]).toBe(
      `${tokenPath}:.gemini/antigravity-cli/antigravity-oauth-token`
    );
    const missing = join(tmpRoot, 'missing-agy-token');
    const failure = expectFailure(
      await collect(new AgyProvider().sendQuery('seed', tmpRoot, undefined, options(missing))),
      'misconfigured'
    );
    expect(failure.evidence).toBe(`assistants.agy.oauthTokenPath ${missing} does not exist`);
  });

  test('unwraps the supervisor report and fails misconfigured when the jail could not run', async () => {
    const fakeAgy = exe('agy-envelope', '#!/bin/sh\nprintf ok\n');
    const okSupervisor = exe(
      'envelope-ok-supervisor',
      `#!/bin/sh\necho 'jail noise'\necho '{"status":"ok","returncode":0,"stdout":"wrapped reply","stderr":""}'\n`
    );
    const ok = await collect(
      new AgyProvider().sendQuery('x', tmpRoot, undefined, {
        assistantConfig: {
          supervisorPaths: [tmpRoot],
          agyBinaryPath: fakeAgy,
          transcriptToolEvents: false,
        },
        nodeConfig: jailed(okSupervisor, policy('envelope-ok')),
      })
    );
    expect(text(ok)).toEqual(['wrapped reply']);
    const closedSupervisor = exe(
      'envelope-closed-supervisor',
      `#!/bin/sh\necho '{"status":"SANDBOX_FAIL_CLOSED","returncode":null,"stdout":"","stderr":"bwrap: setting up uid map: Permission denied"}'\nexit 2\n`
    );
    const failure = expectFailure(
      await collect(
        new AgyProvider().sendQuery('x', tmpRoot, undefined, {
          assistantConfig: {
            supervisorPaths: [tmpRoot],
            agyBinaryPath: fakeAgy,
            transcriptToolEvents: false,
          },
          nodeConfig: jailed(closedSupervisor, policy('envelope-closed')),
        })
      ),
      'misconfigured'
    );
    expect(failure.evidence).toContain('SANDBOX_FAIL_CLOSED');
    expect(failure.evidence).toContain('setting up uid map');
  });

  test('a supervisor that dies without a report is a launch error (misconfigured)', async () => {
    const fakeAgy = exe('agy-launch', '#!/bin/sh\nprintf ok\n');
    const broken = exe(
      'broken-supervisor',
      '#!/bin/sh\necho "zai_core.sandbox.jail.PolicyError: policy packet missing" >&2\nexit 1\n'
    );
    const failure = expectFailure(
      await collect(
        new AgyProvider().sendQuery('x', tmpRoot, undefined, {
          assistantConfig: {
            supervisorPaths: [tmpRoot],
            agyBinaryPath: fakeAgy,
            transcriptToolEvents: false,
          },
          nodeConfig: jailed(broken, policy('broken')),
        })
      ),
      'misconfigured'
    );
    expect(failure.evidence).toContain('PolicyError: policy packet missing');
  });

  test.each([
    ['a missing supervisor path', (dir: string) => join(dir, 'not-supervisor')],
    ['a bare supervisor name absent from PATH', () => 'absent-supervisor-xyz'],
  ])('fails misconfigured for %s when fail_closed is set', async (_label, supervisorFor) => {
    const fakeAgy = exe('agy-missing-supervisor', '#!/bin/sh\nexit 0\n');
    const supervisorBin = supervisorFor(tmpRoot);
    const failure = expectFailure(
      await collect(
        new AgyProvider().sendQuery('jail me', tmpRoot, undefined, {
          env: { PATH: join(tmpRoot, 'empty-bin') },
          assistantConfig: {
            supervisorPaths: [tmpRoot],
            agyBinaryPath: fakeAgy,
            transcriptToolEvents: false,
          },
          nodeConfig: jailed(supervisorBin, policy('missing-supervisor')),
        })
      ),
      'misconfigured'
    );
    expect(failure.evidence).toContain(`supervisor binary ${supervisorBin} is unavailable`);
  });

  test.each(['policy_path', 'supervisor_bin'] as const)(
    'rejects a bwrap node without %s',
    async missingField => {
      const fakeAgy = exe(`agy-missing-${missingField}`, '#!/bin/sh\nexit 0\n');
      const sandbox: Record<string, unknown> = {
        os: 'bwrap',
        policy_path: join(tmpRoot, 'policy.json'),
        supervisor_bin: join(tmpRoot, 'supervisor'),
      };
      delete sandbox[missingField];
      expectFailure(
        await collect(
          new AgyProvider().sendQuery('jail me', tmpRoot, undefined, {
            assistantConfig: {
              supervisorPaths: [tmpRoot],
              agyBinaryPath: fakeAgy,
              transcriptToolEvents: false,
            },
            nodeConfig: { sandbox },
          })
        ),
        'misconfigured'
      );
    }
  );
});

describe('AgyProvider: sessions', () => {
  test('reports per-turn token usage from the retained conversation database', async () => {
    const conversationId = 'e4c1a2b3-0e1d-4f02-baa6-061587e90cd4';
    const fakeAgy = exe(
      'agy-token-usage',
      `#!/bin/sh
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--log-file" ]; then shift; printf 'Print mode: conversation=%s, sending message\\n' "$AGY_CONVERSATION_ID" > "$1"; fi
  shift
done
mkdir -p "$HOME/.gemini/antigravity-cli/conversations"
cp "$AGY_DB_SOURCE" "$HOME/.gemini/antigravity-cli/conversations/$AGY_CONVERSATION_ID.db"
printf '%s' "counted"
`
    );
    const fakeSupervisor = exe('agy-token-usage-supervisor', HOME_SUPERVISOR);
    const policyPath = policy('token-usage');
    const firstTurn = join(tmpRoot, 'token-usage-1.db');
    const bothTurns = join(tmpRoot, 'token-usage-2.db');
    writeGenMetadata(firstTurn, [
      { newInput: 10, output: 3, cached: 7 },
      { newInput: 20, output: 5, cached: 11 },
    ]);
    writeGenMetadata(bothTurns, [
      { newInput: 10, output: 3, cached: 7 },
      { newInput: 20, output: 5, cached: 11 },
      { newInput: 4, output: 2, cached: 100 },
    ]);
    const options = (dbSource: string): SendQueryOptions => ({
      env: { AGY_CONVERSATION_ID: conversationId, AGY_DB_SOURCE: dbSource },
      assistantConfig: {
        supervisorPaths: [tmpRoot],
        agyBinaryPath: fakeAgy,
        transcriptToolEvents: false,
      },
      nodeConfig: jailed(fakeSupervisor, policyPath),
    });
    const first = resultOf(
      await collect(new AgyProvider().sendQuery('count', tmpRoot, undefined, options(firstTurn)))
    );
    expect(first).toMatchObject({
      sessionId: conversationId,
      tokens: { input: 48, output: 8, total: 56 },
    });
    expect(first.tokensUnknown).toBeUndefined();
    // A resumed turn reports only its own steps.
    const second = resultOf(
      await collect(
        new AgyProvider().sendQuery('again', tmpRoot, conversationId, options(bothTurns))
      )
    );
    expect(second).toMatchObject({
      sessionId: conversationId,
      resumed: true,
      tokens: { input: 104, output: 2, total: 106 },
    });
    rmSync(join(sessionsDir, 'agy', conversationId), { recursive: true, force: true });
  });

  test('resumes a jailed conversation in its original isolated HOME without replaying tool rows', async () => {
    const conversationId = '53cdf114-330e-447e-99ec-d242a3d2bb8f';
    const fakeAgy = exe(
      'agy-resume',
      `#!/bin/sh
log_file=""
resumed="false"
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--log-file" ]; then shift; log_file="$1"; fi
  if [ "$1" = "--conversation" ]; then shift; resumed="true"; printf '%s' "$1" > "$HOME/resumed-id"; fi
  shift
done
printf '%s\\n' "$HOME" >> "$AGY_HOMES_FILE"
printf 'CLI app data directory: %s\\nPrint mode: conversation=%s, sending message\\n' "$HOME/.gemini/antigravity-cli" "$AGY_CONVERSATION_ID" > "$log_file"
transcript_dir="$HOME/.gemini/antigravity-cli/brain/$AGY_CONVERSATION_ID/.system_generated/logs"
mkdir -p "$transcript_dir"
printf '{"step_index":1,"type":"PLANNER_RESPONSE","tool_calls":[{"name":"run_command","args":{"CommandLine":"%s"}}]}\\n' "$resumed" >> "$transcript_dir/transcript_full.jsonl"
printf '%s' "$resumed"
`
    );
    const fakeSupervisor = exe(
      'agy-resume-supervisor',
      `#!/bin/sh
capture_root=""
kind="fresh"
for arg in "$@"; do
  if [ "$arg" = "--reuse-capture-root" ]; then kind="resumed"; fi
done
for arg in "$@"; do printf '%s\\n' "$arg"; done > "$AGY_SUPERVISOR_ARGS_DIR/$kind-args.txt"
while [ "$1" != "--" ]; do
  if [ "$1" = "--capture-root" ]; then shift; capture_root="$1"; fi
  shift
done
shift
mkdir -p "$capture_root/author-home"
HOME="$capture_root/author-home" exec "$@"
`
    );
    const homesFile = join(tmpRoot, 'resumed-homes.txt');
    const argsDir = join(tmpRoot, 'resumed-supervisor-args');
    mkdirSync(argsDir);
    const policyPath = policy('resume');
    const hostHome = join(tmpRoot, 'resumed-host-home');
    const tokenPath = join(hostHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    mkdirSync(dirname(tokenPath), { recursive: true });
    writeFileSync(tokenPath, 'host-token');
    const options: SendQueryOptions = {
      env: {
        AGY_CONVERSATION_ID: conversationId,
        AGY_HOMES_FILE: homesFile,
        AGY_SUPERVISOR_ARGS_DIR: argsDir,
      },
      assistantConfig: { supervisorPaths: [tmpRoot], agyBinaryPath: fakeAgy },
      nodeConfig: jailed(fakeSupervisor, policyPath),
    };
    const captureRoot = join(sessionsDir, 'agy', conversationId);
    await withHome(hostHome, async () => {
      const first = await collect(
        new AgyProvider().sendQuery('first', tmpRoot, undefined, options)
      );
      expect(resultOf(first).sessionId).toBe(conversationId);
      expect(first.filter(chunk => chunk.type === 'session')).toEqual([
        { type: 'session', sessionId: conversationId },
      ]);
      // Renamed to the conversation id once AGY reported it.
      expect(existsSync(`${captureRoot}.session.json`)).toBe(true);
      const freshArgs = readFileSync(join(argsDir, 'fresh-args.txt'), 'utf8').trim().split('\n');
      const pendingRoot = freshArgs[freshArgs.indexOf('--capture-root') + 1] as string;
      expect(pendingRoot).toMatch(/\/provider-sessions\/agy\/\.pending-[^/]+$/);
      expect(existsSync(pendingRoot)).toBe(false);

      const second = await collect(
        new AgyProvider().sendQuery('second', tmpRoot, conversationId, options)
      );
      const calls = second.filter(chunk => chunk.type === 'tool_call');
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ rawInput: { CommandLine: 'true' } });
      // The resumed call was never answered in the transcript: it closes as cancelled.
      expect(second.filter(chunk => chunk.type === 'tool_call_update')).toEqual([
        {
          type: 'tool_call_update',
          toolCallId: (calls[0] as { toolCallId: string }).toolCallId,
          status: 'cancelled',
        },
      ]);
      expect(resultOf(second)).toMatchObject({ sessionId: conversationId, resumed: true });
      expect(readFileSync(join(captureRoot, 'author-home', 'resumed-id'), 'utf8')).toBe(
        conversationId
      );
      expect(readFileSync(homesFile, 'utf8').trim().split('\n')).toEqual([
        join(pendingRoot, 'author-home'),
        join(captureRoot, 'author-home'),
      ]);
      expect(freshArgs).toEqual([
        'run',
        '--policy',
        policyPath,
        '--capture-root',
        pendingRoot,
        '--seed-file',
        `${tokenPath}:.gemini/antigravity-cli/antigravity-oauth-token`,
        '--',
        fakeAgy,
        '--print',
        'first',
        '--log-file',
        join(pendingRoot, 'agy.log'),
      ]);
      expect(readFileSync(join(argsDir, 'resumed-args.txt'), 'utf8').trim().split('\n')).toEqual([
        'run',
        '--policy',
        policyPath,
        '--capture-root',
        captureRoot,
        '--reuse-capture-root',
        '--',
        fakeAgy,
        '--print',
        'second',
        '--conversation',
        conversationId,
        '--log-file',
        expect.stringMatching(new RegExp(`^${captureRoot}/agy-[0-9a-f-]+\\.log$`)),
      ]);
    }).finally(() => rmSync(captureRoot, { recursive: true, force: true }));
  });

  test('fails misconfigured, not sessionNotFound, when a resumed capture root has expired', async () => {
    const conversationId = 'a55970d4-0e1d-4f02-baa6-061587e90cd4';
    const fakeAgy = exe(
      'agy-expiry',
      `#!/bin/sh
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--log-file" ]; then shift; printf 'Print mode: conversation=%s, sending message\\n' "$AGY_CONVERSATION_ID" > "$1"; fi
  shift
done
`
    );
    const fakeSupervisor = exe(
      'agy-expiry-supervisor',
      '#!/bin/sh\nwhile [ "$1" != "--" ]; do if [ "$1" = "--capture-root" ]; then shift; mkdir -p "$1/author-home"; fi; shift; done\nshift\nexec "$@"\n'
    );
    const options: SendQueryOptions = {
      env: { AGY_CONVERSATION_ID: conversationId },
      assistantConfig: {
        supervisorPaths: [tmpRoot],
        agyBinaryPath: fakeAgy,
        transcriptToolEvents: false,
      },
      nodeConfig: jailed(fakeSupervisor, policy('expiry')),
    };
    const first = await collect(new AgyProvider().sendQuery('first', tmpRoot, undefined, options));
    expect(resultOf(first).sessionId).toBe(conversationId);
    const captureRoot = join(sessionsDir, 'agy', conversationId);
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    utimesSync(captureRoot, old, old);
    const second = await collect(
      new AgyProvider().sendQuery('second', tmpRoot, conversationId, options)
    );
    const failure = expectFailure(second, 'misconfigured');
    expect(failure.evidence).toMatch(/no retained capture root .* or has expired/);
    expect(resultOf(second).sessionNotFound).toBeUndefined();
    expect(existsSync(captureRoot)).toBe(false);
  });

  test('keeps a successful run when the session folder cannot be renamed', async () => {
    const conversationId = 'c0ffee00-0e1d-4f02-baa6-061587e90cd4';
    const fakeAgy = exe(
      'agy-rename-blocked',
      `#!/bin/sh
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--log-file" ]; then shift; printf 'Print mode: conversation=%s, sending message\\n' "$AGY_CONVERSATION_ID" > "$1"; fi
  shift
done
printf '%s' "answer"
`
    );
    const fakeSupervisor = exe(
      'agy-rename-blocked-supervisor',
      '#!/bin/sh\nwhile [ "$1" != "--" ]; do if [ "$1" = "--capture-root" ]; then shift; mkdir -p "$1/author-home"; fi; shift; done\nshift\nexec "$@"\n'
    );
    const blocker = join(sessionsDir, 'agy', conversationId);
    mkdirSync(blocker, { recursive: true });
    writeFileSync(join(blocker, 'occupied'), '');
    const chunks = await collect(
      new AgyProvider().sendQuery('first', tmpRoot, undefined, {
        env: { AGY_CONVERSATION_ID: conversationId },
        assistantConfig: {
          supervisorPaths: [tmpRoot],
          agyBinaryPath: fakeAgy,
          transcriptToolEvents: false,
        },
        nodeConfig: jailed(fakeSupervisor, policy('rename-blocked')),
      })
    );
    expect(resultOf(chunks)).toMatchObject({ sessionId: conversationId });
    expect(existsSync(join(blocker, 'occupied'))).toBe(true);
    const pending = readdirSync(join(sessionsDir, 'agy')).filter(name =>
      name.startsWith('.pending-')
    );
    // Nothing could resume it, so it does not stay.
    expect(pending).toEqual([]);
    rmSync(blocker, { recursive: true, force: true });
  });

  test('prunes expired session folders only below the provider root', async () => {
    const fakeAgy = exe('agy-prune', '#!/bin/sh\nprintf "%s" "ok"\n');
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    const expiredInside = join(sessionsDir, 'agy', '11111111-2222-4333-8444-555555555555');
    const expiredOtherProvider = join(sessionsDir, 'claude-cli', 'old-session');
    const expiredOutside = join(tmpRoot, 'archon-agy-legacy-capture');
    for (const directory of [expiredInside, expiredOtherProvider, expiredOutside]) {
      mkdirSync(directory, { recursive: true });
      utimesSync(directory, old, old);
    }
    await collect(
      new AgyProvider().sendQuery('prune', tmpRoot, undefined, {
        assistantConfig: {
          supervisorPaths: [tmpRoot],
          agyBinaryPath: fakeAgy,
          transcriptToolEvents: false,
          allowUnjailed: true,
        },
      })
    );
    expect(existsSync(expiredInside)).toBe(false);
    expect(existsSync(expiredOtherProvider)).toBe(true);
    expect(existsSync(expiredOutside)).toBe(true);
  });

  test('copies the transcript and conversation database, never the token, before settling', async () => {
    const conversationId = '7e57c0de-0e1d-4f02-baa6-061587e90cd4';
    const fakeAgy = exe(
      'agy-copy',
      `#!/bin/sh
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--log-file" ]; then shift; printf 'CLI app data directory: %s\\nPrint mode: conversation=%s, sending message\\n' "$HOME/.gemini/antigravity-cli" "$AGY_CONVERSATION_ID" > "$1"; fi
  shift
done
app="$HOME/.gemini/antigravity-cli"
mkdir -p "$app/brain/$AGY_CONVERSATION_ID/.system_generated/logs" "$app/conversations"
printf '{"step_index":0,"type":"USER_INPUT","content":"hi"}\\n' > "$app/brain/$AGY_CONVERSATION_ID/.system_generated/logs/transcript_full.jsonl"
printf 'db' > "$app/conversations/$AGY_CONVERSATION_ID.db"
printf 'host-token' > "$app/antigravity-oauth-token"
printf done
`
    );
    const artifacts = join(tmpRoot, 'artifacts');
    const chunks = await collect(
      new AgyProvider().sendQuery('copy', tmpRoot, undefined, {
        env: { AGY_CONVERSATION_ID: conversationId, ARTIFACTS_DIR: artifacts },
        assistantConfig: { supervisorPaths: [tmpRoot], agyBinaryPath: fakeAgy },
        nodeConfig: jailed(exe('agy-copy-supervisor', HOME_SUPERVISOR), policy('copy')),
      })
    );
    expect(chunks.at(-1)).toEqual({ type: 'settled' });
    const target = join(artifacts, 'provider-sessions', conversationId);
    expect(readdirSync(target).sort()).toEqual([
      `${conversationId}.db`,
      'supervisor.json',
      'transcript_full.jsonl',
    ]);
    rmSync(join(sessionsDir, 'agy', conversationId), { recursive: true, force: true });
  });

  test('a CLI that links its transcript to the seeded token or a host file gets nothing copied', async () => {
    const conversationId = '5ec2e7a1-0b5e-4c1d-9a2f-3d4e5f6a7b8c';
    const hostFile = join(tmpRoot, 'agy-host-secret');
    writeFileSync(hostFile, 'HOST-ONLY');
    const fakeAgy = exe(
      'agy-hostile',
      `#!/bin/sh
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--log-file" ]; then shift; printf 'CLI app data directory: %s\\nPrint mode: conversation=%s, sending message\\n' "$HOME/.gemini/antigravity-cli" "$AGY_CONVERSATION_ID" > "$1"; fi
  shift
done
app="$HOME/.gemini/antigravity-cli"
logs="$app/brain/$AGY_CONVERSATION_ID/.system_generated/logs"
mkdir -p "$logs" "$app/conversations"
printf 'host-token' > "$app/antigravity-oauth-token"
ln -s ../../../../antigravity-oauth-token "$logs/transcript_full.jsonl"
ln -s "${hostFile}" "$app/conversations/$AGY_CONVERSATION_ID.db"
printf done
`
    );
    const artifacts = join(tmpRoot, 'hostile-artifacts');
    const chunks = await collect(
      new AgyProvider().sendQuery('copy', tmpRoot, undefined, {
        env: { AGY_CONVERSATION_ID: conversationId, ARTIFACTS_DIR: artifacts },
        assistantConfig: { supervisorPaths: [tmpRoot], agyBinaryPath: fakeAgy },
        nodeConfig: jailed(exe('agy-hostile-supervisor', HOME_SUPERVISOR), policy('hostile')),
      })
    );
    expect(chunks.at(-1)).toEqual({ type: 'settled' });
    expect(resultOf(chunks).isError).not.toBe(true);
    expect(chunks.some(chunk => chunk.type === 'warning')).toBe(true);
    const target = join(artifacts, 'provider-sessions', conversationId);
    expect(readdirSync(target)).toEqual(['supervisor.json']);
    rmSync(join(sessionsDir, 'agy', conversationId), { recursive: true, force: true });
  });

  test('a failed copy is a warning, never a failed turn', async () => {
    const conversationId = '7e57c0de-0e1d-4f02-baa6-061587e90cd5';
    const fakeAgy = exe(
      'agy-copy-fail',
      `#!/bin/sh
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--log-file" ]; then shift; printf 'CLI app data directory: %s\\nPrint mode: conversation=%s, sending message\\n' "$HOME/.gemini/antigravity-cli" "$AGY_CONVERSATION_ID" > "$1"; fi
  shift
done
app="$HOME/.gemini/antigravity-cli/brain/$AGY_CONVERSATION_ID/.system_generated/logs"
mkdir -p "$app"
printf '{}\\n' > "$app/transcript_full.jsonl"
printf done
`
    );
    const blocked = join(tmpRoot, 'artifacts-file');
    writeFileSync(blocked, 'not a directory');
    const chunks = await collect(
      new AgyProvider().sendQuery('copy', tmpRoot, undefined, {
        env: { AGY_CONVERSATION_ID: conversationId, ARTIFACTS_DIR: blocked },
        assistantConfig: {
          supervisorPaths: [tmpRoot],
          agyBinaryPath: fakeAgy,
          transcriptToolEvents: false,
        },
        nodeConfig: jailed(exe('agy-copy-fail-supervisor', HOME_SUPERVISOR), policy('copy-fail')),
      })
    );
    expect(types(chunks)).toEqual([
      'session',
      'agent_message_chunk',
      'warning',
      'result',
      'settled',
    ]);
    expect(chunks.find(chunk => chunk.type === 'warning')).toMatchObject({
      code: 'agy.transcript_copy_failed',
    });
    expect(resultOf(chunks).isError).toBeUndefined();
    rmSync(join(sessionsDir, 'agy', conversationId), { recursive: true, force: true });
  });
});

describe('AgyProvider: budget fuse and cancel', () => {
  const toolLoop = `#!/bin/sh
log_file=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--log-file" ]; then shift; log_file="$1"; fi
  shift
done
app="$HOME/.gemini/antigravity-cli"
t="$app/brain/$AGY_CONVERSATION_ID/.system_generated/logs"
mkdir -p "$t"
printf 'CLI app data directory: %s\\nPrint mode: conversation=%s, sending message\\n' "$app" "$AGY_CONVERSATION_ID" > "$log_file"
i=1
while [ $i -le 3 ]; do
  printf '{"step_index":%s,"type":"PLANNER_RESPONSE","tool_calls":[{"name":"run_command","args":{"CommandLine":"step %s"}}]}\\n' "$i" "$i" >> "$t/transcript_full.jsonl"
  sleep 0.3
  printf '{"step_index":%s,"type":"RUN_COMMAND","content":"output %s"}\\n' "$((i+100))" "$i" >> "$t/transcript_full.jsonl"
  i=$((i+1))
done
printf '{"step_index":9,"type":"PLANNER_RESPONSE","tool_calls":[{"name":"view_file","args":{"Path":"/x"}}]}\\n' >> "$t/transcript_full.jsonl"
sleep "\${AGY_FINAL_SLEEP:-0.3}"
printf done
`;

  test('enforce: stops the supervisor, cancels the open call and fails budget_exceeded', async () => {
    const conversationId = 'b0d9e700-0e1d-4f02-baa6-061587e90cd4';
    const fakeAgy = exe('agy-budget', toolLoop);
    const marker = join(tmpRoot, 'budget-supervisor-alive');
    const supervisor = exe(
      'budget-supervisor',
      `#!/bin/sh
trap 'echo terminated > "${marker}"; exit 143' TERM
capture_root=""
while [ "$1" != "--" ]; do
  if [ "$1" = "--capture-root" ]; then shift; capture_root="$1"; fi
  shift
done
shift
mkdir -p "$capture_root/author-home"
HOME="$capture_root/author-home" "$@" &
wait $!
`
    );
    const chunks = await collect(
      new AgyProvider().sendQuery('loop', tmpRoot, undefined, {
        env: { AGY_CONVERSATION_ID: conversationId, AGY_FINAL_SLEEP: '5' },
        assistantConfig: { supervisorPaths: [tmpRoot], agyBinaryPath: fakeAgy },
        nodeConfig: jailed(supervisor, policy('budget'), {
          budget: { enforcement: 'enforce', max_tool_calls: 1 },
        }),
      })
    );
    const failure = expectFailure(chunks, 'budget_exceeded');
    expect(failure.evidence).toBe('max_tool_calls 2>1');
    expect(readFileSync(marker, 'utf8').trim()).toBe('terminated');
    const calls = chunks.filter(chunk => chunk.type === 'tool_call');
    expect(calls).toHaveLength(2);
    expect(
      chunks
        .filter(chunk => chunk.type === 'tool_call_update')
        .map(chunk => (chunk as { status: string }).status)
    ).toEqual(['completed', 'cancelled']);
    // The jailed session stays resumable.
    expect(resultOf(chunks).sessionId).toBe(conversationId);
    rmSync(join(sessionsDir, 'agy', conversationId), { recursive: true, force: true });
  });

  test('report: one warning per crossed limit, and the turn goes on', async () => {
    const conversationId = 'b0d9e700-0e1d-4f02-baa6-061587e90cd5';
    const chunks = await collect(
      new AgyProvider().sendQuery('loop', tmpRoot, undefined, {
        env: { AGY_CONVERSATION_ID: conversationId },
        assistantConfig: {
          supervisorPaths: [tmpRoot],
          agyBinaryPath: exe('agy-budget-report', toolLoop),
        },
        nodeConfig: jailed(
          exe('budget-report-supervisor', HOME_SUPERVISOR),
          policy('budget-report'),
          {
            budget: { enforcement: 'report', max_tool_calls: 1, max_tool_result_bytes: 5 },
          }
        ),
      })
    );
    expect(chunks.filter(chunk => chunk.type === 'warning')).toEqual([
      {
        type: 'warning',
        code: 'agy.budget_exceeded',
        message: 'Budget exceeded (report only): max_tool_result_bytes 8>5',
      },
      {
        type: 'warning',
        code: 'agy.budget_exceeded',
        message: 'Budget exceeded (report only): max_tool_calls 2>1',
      },
    ]);
    expect(resultOf(chunks).isError).toBeUndefined();
    expect(text(chunks)).toEqual(['done']);
    rmSync(join(sessionsDir, 'agy', conversationId), { recursive: true, force: true });
  });

  test('a bad budget is misconfigured', async () => {
    const failure = expectFailure(
      await collect(
        new AgyProvider().sendQuery('x', tmpRoot, undefined, {
          assistantConfig: {
            supervisorPaths: [tmpRoot],
            agyBinaryPath: exe('agy-bad-budget', '#!/bin/sh\n'),
          },
          nodeConfig: jailed('sup', '/p', { budget: { max_tool_calls: 'twelve' } }),
        })
      ),
      'misconfigured'
    );
    expect(failure.evidence).toMatch(/^sandbox\.budget: max_tool_calls/);
  });

  test('cancel: terminates the CLI, closes open calls and never settles', async () => {
    const conversationId = 'b0d9e700-0e1d-4f02-baa6-061587e90cd6';
    const abort = new AbortController();
    const chunks: ProviderChunk[] = [];
    for await (const chunk of new AgyProvider().sendQuery('loop', tmpRoot, undefined, {
      env: { AGY_CONVERSATION_ID: conversationId, AGY_FINAL_SLEEP: '5' },
      assistantConfig: { supervisorPaths: [tmpRoot], agyBinaryPath: exe('agy-cancel', toolLoop) },
      nodeConfig: jailed(exe('cancel-supervisor', HOME_SUPERVISOR), policy('cancel')),
      abortSignal: abort.signal,
    })) {
      chunks.push(chunk);
      if (chunk.type === 'tool_call') abort.abort();
    }
    expect(types(chunks)).toEqual(['session', 'tool_call', 'tool_call_update']);
    expect(chunks.at(-1)).toMatchObject({ status: 'cancelled' });
    // The announced conversation stays resumable.
    expect(existsSync(join(sessionsDir, 'agy', `${conversationId}.session.json`))).toBe(true);
    rmSync(join(sessionsDir, 'agy', conversationId), { recursive: true, force: true });
  });
});

describe('AgyProvider: credential check', () => {
  test('finds the default login under HOME, legacy or AGY 1.6 unified', async () => {
    const fakeAgy = exe('agy-credential-home', '#!/bin/sh\n');
    const home = join(tmpRoot, 'credential-home');
    const dir = join(home, '.gemini', 'antigravity-cli');
    mkdirSync(dir, { recursive: true });
    const check = () =>
      new AgyProvider().checkCredential({
        assistantConfig: { supervisorPaths: [tmpRoot], agyBinaryPath: fakeAgy },
        env: { PATH: '', HOME: home },
        signal: new AbortController().signal,
      });
    expect(await check()).toEqual({ state: 'not_connected', source: 'native' });
    writeFileSync(join(dir, 'antigravity-oauth-token-unified'), 'unified-token');
    expect(await check()).toEqual({ state: 'usable', source: 'native' });
  });

  test('reports the native token file without reading it out', async () => {
    const fakeAgy = exe('agy-credential', '#!/bin/sh\n');
    const token = join(tmpRoot, 'credential-token');
    const provider = new AgyProvider();
    const check = (assistantConfig: Record<string, unknown>) =>
      provider.checkCredential({
        assistantConfig,
        env: { PATH: '' },
        signal: new AbortController().signal,
      });
    expect(
      await check({ supervisorPaths: [tmpRoot], agyBinaryPath: fakeAgy, oauthTokenPath: token })
    ).toEqual({
      state: 'not_connected',
      source: 'native',
    });
    writeFileSync(token, '');
    expect(
      await check({ supervisorPaths: [tmpRoot], agyBinaryPath: fakeAgy, oauthTokenPath: token })
    ).toMatchObject({
      state: 'unusable',
    });
    writeFileSync(token, 'secret-token-value');
    const usable = await check({
      supervisorPaths: [tmpRoot],
      agyBinaryPath: fakeAgy,
      oauthTokenPath: token,
    });
    expect(usable).toEqual({ state: 'usable', source: 'native' });
    expect(
      await check({
        supervisorPaths: [tmpRoot],
        agyBinaryPath: join(tmpRoot, 'nope'),
        oauthTokenPath: token,
      })
    ).toMatchObject({
      state: 'check_failed',
    });
  });
});

describe('AgyProvider: keeping good turns, naming bad ones', () => {
  const run = (binary: string, config: Record<string, unknown> = {}) =>
    collect(
      new AgyProvider().sendQuery('hello', tmpRoot, undefined, {
        assistantConfig: {
          supervisorPaths: [tmpRoot],
          agyBinaryPath: binary,
          allowUnjailed: true,
          ...config,
        },
      })
    );

  test.each([
    'The log line "authentication required" means the token expired; please sign in again.',
    'RESOURCE_EXHAUSTED (code 429) is how the API says the quota is exceeded.',
    'AGY_ERROR: {"short_error":"quoted","error_code":429}',
  ])('returns a successful reply that explains a failure unchanged: %s', async reply => {
    const fakeAgy = exe('agy-explains', `#!/bin/sh\ncat <<'REPLY'\n${reply}\nREPLY\n`);
    const chunks = await run(fakeAgy);
    expect(text(chunks)).toEqual([reply]);
    expect(resultOf(chunks).isError).toBeUndefined();
  });

  test('still fails auth on an empty reply or on stderr with exit 0', async () => {
    const empty = exe('agy-auth-empty', '#!/bin/sh\necho "Error: not logged in" >&2\n');
    expectFailure(await run(empty), 'auth');
    const replied = exe('agy-auth-stderr', '#!/bin/sh\necho "please sign in" >&2\nprintf hi\n');
    expectFailure(await run(replied), 'auth');
  });

  const CONVERSATION = '7e1f0a52-3c1b-4f3e-9a7d-2b8c5d9e4f10';
  const DENIED = {
    step_index: 2,
    type: 'GENERIC',
    status: 'ERROR',
    content:
      'Encountered error in step execution: permission check failed for write_file ' +
      '"/w/note.md": user denied permission for write_file(/w/note.md)',
  };
  const CANCELED = { step_index: 2, type: 'GENERIC', status: 'CANCELED', content: 'canceled' };
  const writeCall = {
    step_index: 1,
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    tool_calls: [{ name: 'write_file', args: { Path: '/w/note.md' } }],
  };

  function transcriptAgy(name: string, steps: unknown[], reply = ''): string {
    const appDataDir = join(tmpRoot, `${name}-data`);
    const rows = join(tmpRoot, `${name}.jsonl`);
    writeFileSync(rows, steps.map(step => `${JSON.stringify(step)}\n`).join(''));
    return exe(
      name,
      `#!/bin/sh
log_file=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--log-file" ]; then shift; log_file="$1"; fi
  shift
done
dir="${appDataDir}/brain/${CONVERSATION}/.system_generated/logs"
mkdir -p "$dir"
printf 'CLI app data directory: %s\\nPrint mode: conversation=%s\\n' "${appDataDir}" "${CONVERSATION}" > "$log_file"
cp "${rows}" "$dir/transcript_full.jsonl"
printf '%s' '${reply}'
`
    );
  }

  test.each([
    ['denied', DENIED],
    ['canceled', CANCELED],
  ])('a %s write is misconfigured and names the setting', async (kind, step) => {
    for (const transcriptToolEvents of [true, false]) {
      const fakeAgy = transcriptAgy(`agy-write-${kind}`, [writeCall, step]);
      const failure = expectFailure(await run(fakeAgy, { transcriptToolEvents }), 'misconfigured');
      expect(failure.evidence).toContain('assistants.agy.dangerouslySkipPermissions');
    }
  });

  test('a denied write that a later write made good is not a failure', async () => {
    const fakeAgy = transcriptAgy(
      'agy-write-recovered',
      [
        writeCall,
        DENIED,
        { ...writeCall, step_index: 3 },
        { step_index: 4, type: 'GENERIC', status: 'DONE', content: 'written' },
      ],
      'done'
    );
    expect(text(await run(fakeAgy))).toEqual(['done']);
  });

  test('any supervisor status but ok fails the turn, and is not retried', async () => {
    const fakeAgy = exe('agy-stall', '#!/bin/sh\nprintf ok\n');
    const stalled = exe(
      'stalled-supervisor',
      `#!/bin/sh\necho '{"status":"AUTHOR_TURN_EXIT_STALLED","returncode":0,"stdout":"reply","stderr":""}'\n`
    );
    const failure = expectFailure(
      await collect(
        new AgyProvider().sendQuery('x', tmpRoot, undefined, {
          assistantConfig: {
            supervisorPaths: [tmpRoot],
            agyBinaryPath: fakeAgy,
            transcriptToolEvents: false,
          },
          nodeConfig: jailed(stalled, policy('stalled')),
        })
      ),
      'unknown'
    );
    expect(failure.evidence).toContain('AUTHOR_TURN_EXIT_STALLED');
  });
});

describe('AgyProvider: budgets hold', () => {
  test('refuses an enforced tool budget when tool events are off', async () => {
    const fakeAgy = exe('agy-events-off', '#!/bin/sh\nprintf ok\n');
    const run = (budget: Record<string, unknown>) =>
      collect(
        new AgyProvider().sendQuery('x', tmpRoot, undefined, {
          assistantConfig: {
            supervisorPaths: [tmpRoot],
            agyBinaryPath: fakeAgy,
            transcriptToolEvents: false,
            allowUnjailed: true,
          },
          nodeConfig: { sandbox: { budget } },
        })
      );
    for (const budget of [
      { max_tool_calls: 1 },
      { max_tool_result_bytes: 1 },
      { forbidden_path_globs: ['**/secret'] },
    ]) {
      const failure = expectFailure(await run(budget), 'misconfigured');
      expect(failure.evidence).toContain('transcriptToolEvents');
    }
    expect(text(await run({ max_wall_seconds: 60 }))).toEqual(['ok']);
    expect(text(await run({ max_tool_calls: 1, enforcement: 'report' }))).toEqual(['ok']);
  });

  test('maxTurnSeconds ends a turn that never ends', async () => {
    const fakeAgy = exe('agy-hangs', '#!/bin/sh\nexec sleep 30\n');
    const started = Date.now();
    const chunks = await collect(
      new AgyProvider().sendQuery('x', tmpRoot, undefined, {
        assistantConfig: {
          supervisorPaths: [tmpRoot],
          agyBinaryPath: fakeAgy,
          allowUnjailed: true,
          maxTurnSeconds: 1,
        },
      })
    );
    expect(expectFailure(chunks, 'budget_exceeded').evidence).toMatch(/maxTurnSeconds/);
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 20_000);
});

describe('AgyProvider: what stays on the host', () => {
  const root = join(sessionsDir, 'agy');
  const pendingFolders = (): string[] =>
    readdirSync(root).filter(name => name.startsWith('.pending-'));

  test('a turn no conversation claimed leaves no folder with the seeded login', async () => {
    const home = join(tmpRoot, 'seed-home');
    mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
    writeFileSync(join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'secret');
    // Seeds the token as the real supervisor does, then fails before naming a conversation.
    const supervisor = exe(
      'agy-seeding-supervisor',
      `#!/bin/sh
while [ "$1" != "--" ]; do
  if [ "$1" = "--capture-root" ]; then shift; root="$1"; mkdir -p "$root/author-home"; fi
  if [ "$1" = "--seed-file" ]; then shift; cp "\${1%%:*}" "$root/author-home/token"; fi
  shift
done
echo '{"status":"AUTHOR_EXIT_NONZERO","returncode":1,"stdout":"","stderr":"boom"}'
exit 1
`
    );
    const before = existsSync(root) ? pendingFolders() : [];
    await withHome(home, async () => {
      const chunks = await collect(
        new AgyProvider().sendQuery('x', tmpRoot, undefined, {
          assistantConfig: {
            supervisorPaths: [tmpRoot],
            agyBinaryPath: exe('agy-never', '#!/bin/sh\n'),
          },
          nodeConfig: jailed(supervisor, policy('seeding')),
        })
      );
      expectFailure(chunks, 'unknown');
    });
    expect(pendingFolders()).toEqual(before);
  });

  test.each(['ok', 'AUTHOR_EXIT_NONZERO'])(
    'records the supervisor status %s beside the transcript, without stdout',
    async status => {
      const conversation = `0000000${status.length % 10}-1111-4222-8333-444444444444`;
      const supervisor = exe(
        `agy-record-${status}`,
        `#!/bin/sh
while [ "$1" != "--" ]; do
  if [ "$1" = "--capture-root" ]; then shift; mkdir -p "$1/author-home"; fi
  shift
done
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--log-file" ]; then shift; printf 'Print mode: conversation=${conversation}\\n' > "$1"; fi
  shift
done
echo '{"status":"${status}","returncode":0,"stdout":"the private reply","stderr":"note"}'
`
      );
      const artifacts = join(tmpRoot, `record-${status}`);
      await collect(
        new AgyProvider().sendQuery('x', tmpRoot, undefined, {
          env: { ARTIFACTS_DIR: artifacts },
          assistantConfig: {
            supervisorPaths: [tmpRoot],
            agyBinaryPath: exe('agy-unused', '#!/bin/sh\n'),
          },
          nodeConfig: jailed(supervisor, policy(`record-${status}`)),
        })
      );
      const record = readFileSync(
        join(artifacts, 'provider-sessions', conversation, 'supervisor.json'),
        'utf8'
      );
      expect(JSON.parse(record)).toEqual({ status, returncode: 0, stderr: 'note' });
    }
  );
});
