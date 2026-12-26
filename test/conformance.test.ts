/**
 * Contract conformance of the compiled plugins, driven the way Archon drives them: each
 * turn spawns the release executable in its own process group, connects over stdio with
 * the contract's `connectProvider`, runs one turn, then closes and SIGKILLs the group (as
 * the host does after `settled`). The CLIs are stubs that replay recorded output from
 * `test/__fixtures__`, under a stub supervisor that prints zai-core-sandbox's envelope. No model
 * is ever called.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { ProviderChunk, SendQueryOptions } from '@archon/provider-contract';
import {
  type CredentialStatusCase,
  checkCredentialStatuses,
  type ProviderFailureCase,
  type ProviderTurnCase,
  runProviderConformance,
} from '@archon/provider-contract/conformance';
import { type ConnectedProvider, connectProvider } from '@archon/provider-contract/plugin';
import { releaseAsset } from '../scripts/build';
import { descriptor as agyDescriptor } from '../src/agy/descriptor';
import { descriptor as claudeDescriptor } from '../src/claude-cli/descriptor';
import { writeExecutable, writeGenMetadata } from '../src/testing/helpers';

const ROOT = join(import.meta.dir, '..');
const FIXTURES = join(import.meta.dir, '__fixtures__');
const HOST_TARGET = `bun-${process.platform === 'darwin' ? 'darwin' : 'linux'}-${process.arch === 'arm64' ? 'arm64' : 'x64'}`;
const binary = (id: string): string =>
  join(ROOT, 'dist', releaseAsset(`archon-provider-${id}`, HOST_TARGET));

const tmpRoot = mkdtempSync(join(tmpdir(), 'archon-jailed-conformance-'));
const sessionsDir = join(tmpRoot, 'sessions');
const hostHome = join(tmpRoot, 'host-home');
const workdir = join(tmpRoot, 'repo');
const TOKEN = 'sk-ant-oat01-conformance-token';
mkdirSync(hostHome, { recursive: true });
mkdirSync(workdir, { recursive: true });

afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

beforeAll(() => {
  const built = Bun.spawnSync(
    [process.execPath, join(ROOT, 'scripts', 'build.ts'), '--target', HOST_TARGET],
    { cwd: ROOT, stdout: 'ignore', stderr: 'inherit' }
  );
  if (built.exitCode !== 0) throw new Error('scripts/build.ts failed');
}, 120_000);

const exe = (name: string, content: string): string => writeExecutable(tmpRoot, name, content);

/**
 * zai-core-sandbox's shape: `run --policy P --capture-root R [...] -- cli...`; runs the CLI with
 * HOME in `<R>/author-home`, then prints `{status, returncode, stdout, stderr}`.
 */
const SUPERVISOR = `#!/usr/bin/env python3
import json, os, signal, subprocess, sys
args = sys.argv[1:]
split = args.index("--")
own = args[:split]
if own[0] != "run" or not os.path.exists(own[own.index("--policy") + 1]):
    sys.stderr.write("Traceback (most recent call last):\\nPolicyError: policy file not found\\n")
    sys.exit(1)
root = own[own.index("--capture-root") + 1]
home = os.path.join(root, "author-home")
os.makedirs(home, exist_ok=True)
env = dict(os.environ, HOME=home)
child = subprocess.Popen(args[split + 1:], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
signal.signal(signal.SIGTERM, lambda *_: (child.kill(), sys.exit(143)))
out, err = child.communicate()
status = "ok" if child.returncode == 0 else "AUTHOR_EXIT_NONZERO"
print(json.dumps({"status": status, "returncode": child.returncode, "stdout": out, "stderr": err}))
`;

/** `claude -p` stub: writes the fixture to its transcript and prints it as stream-json. */
const CLAUDE_STUB = `#!/bin/sh
session=""
while [ "$#" -gt 0 ]; do
  case "$1" in --session-id|--resume) shift; session="$1" ;; esac
  shift
done
[ -n "$CLAUDE_CODE_OAUTH_TOKEN" ] || { echo "Not logged in" >&2; exit 1; }
[ -z "$ANTHROPIC_API_KEY" ] || { echo "ANTHROPIC_API_KEY leaked" >&2; exit 1; }
dir="$HOME/.claude/projects/-repo"
mkdir -p "$dir"
sed "s/__SESSION__/$session/g" "$STUB_FIXTURE" > "$TMPDIR_STUB.$$"
grep -v '"type":"result"' "$TMPDIR_STUB.$$" >> "$dir/$session.jsonl"
sleep "\${STUB_SLEEP:-0}"
cat "$TMPDIR_STUB.$$"
rm -f "$TMPDIR_STUB.$$"
`;

/** `agy --print` stub: AGY's log lines, the fixture as its transcript, then its reply. */
const AGY_STUB = `#!/bin/sh
log_file=""
conversation=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --log-file) shift; log_file="$1" ;;
    --conversation) shift; conversation="$1" ;;
  esac
  shift
done
[ -n "$conversation" ] || conversation="$(cat /proc/sys/kernel/random/uuid)"
app="$HOME/.gemini/antigravity-cli"
t="$app/brain/$conversation/.system_generated/logs"
mkdir -p "$t"
printf 'I1210 common.go:156] CLI app data directory: %s\\nI1210 printmode.go:156] Print mode: conversation=%s, sending message\\n' "$app" "$conversation" > "$log_file"
[ -z "$STUB_FIXTURE" ] || cat "$STUB_FIXTURE" >> "$t/transcript_full.jsonl"
if [ -n "$STUB_DATABASE" ]; then
  mkdir -p "$app/conversations"
  cp "$STUB_DATABASE" "$app/conversations/$conversation.db"
fi
sleep "\${STUB_SLEEP:-0}"
[ -z "$STUB_STDERR" ] || printf '%s\\n' "$STUB_STDERR" >&2
printf '%s' "\${STUB_STDOUT:-}"
exit "\${STUB_EXIT:-0}"
`;

const supervisor = exe('zai-core-sandbox', SUPERVISOR);
const claudeStub = exe('claude', CLAUDE_STUB);
const agyStub = exe('agy', AGY_STUB);
const policy = join(tmpRoot, 'policy.json');
writeFileSync(policy, '{"version":1}');

function jail(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { os: 'bwrap', policy_path: policy, supervisor_bin: supervisor, ...extra };
}

/** The plugin process's environment: everything a turn's stubs read comes from here. */
function pluginEnv(extra: Record<string, string>): Record<string, string> {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: hostHome,
    ARCHON_PROVIDER_SESSIONS_DIR: sessionsDir,
    TMPDIR_STUB: join(tmpRoot, 'stub-out'),
    ...extra,
  };
}

interface Spawned {
  provider: ConnectedProvider;
  child: ChildProcess;
  dispose(): Promise<void>;
}

async function spawnPlugin(id: string, env: Record<string, string>): Promise<Spawned> {
  const child = spawn(binary(id), [], {
    env,
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stderr?.resume();
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  const started = Date.now();
  const provider = await connectProvider({
    readable: Readable.toWeb(child.stdout as Readable) as ReadableStream<Uint8Array>,
    writable: Writable.toWeb(child.stdin as Writable),
  });
  initializeMs.push(Date.now() - started);
  return {
    provider,
    child,
    async dispose(): Promise<void> {
      await provider.close().catch(() => undefined);
      try {
        // The host kills the plugin's whole process group after settled.
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
      await closed;
    },
  };
}

const initializeMs: number[] = [];

/** One turn in a fresh plugin process. */
async function* turn(
  id: string,
  env: Record<string, string>,
  options: SendQueryOptions,
  resumeSessionId?: string
): AsyncGenerator<ProviderChunk> {
  const plugin = await spawnPlugin(id, pluginEnv(env));
  try {
    yield* plugin.provider.sendQuery('Is the repo clean?', workdir, resumeSessionId, options);
  } finally {
    await plugin.dispose();
  }
}

async function collect(stream: AsyncIterable<ProviderChunk>): Promise<ProviderChunk[]> {
  const chunks: ProviderChunk[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

function sessionOf(chunks: readonly ProviderChunk[]): string {
  const result = chunks.find(chunk => chunk.type === 'result');
  if (result?.type !== 'result' || !result.sessionId) {
    throw new Error(`no session in ${JSON.stringify(chunks)}`);
  }
  return result.sessionId;
}

function fixture(provider: 'claude' | 'agy', name: string): string {
  return join(FIXTURES, provider, `${name}.jsonl`);
}

describe('claude-cli plugin conformance', () => {
  const claudeConfig = {
    auth: 'subscription',
    supervisorPaths: [tmpRoot],
    claudeBinaryPath: claudeStub,
  };
  const claudeEnv = (name: string, extra: Record<string, string> = {}): Record<string, string> => ({
    CLAUDE_CODE_OAUTH_TOKEN: TOKEN,
    ANTHROPIC_API_KEY: 'must-not-reach-the-cli',
    STUB_FIXTURE: fixture('claude', name),
    ...extra,
  });
  const jailed = (sandbox: Record<string, unknown> = {}): SendQueryOptions => ({
    model: 'claude-opus-5-5',
    assistantConfig: claudeConfig,
    nodeConfig: { sandbox: jail(sandbox), effort: 'high' },
  });

  test('initializes with the source descriptor', async () => {
    const plugin = await spawnPlugin('claude-cli', pluginEnv({}));
    try {
      expect(plugin.provider.descriptor).toEqual(claudeDescriptor);
    } finally {
      await plugin.dispose();
    }
  });

  test('passes runProviderConformance', async () => {
    const first = await collect(turn('claude-cli', claudeEnv('plain'), jailed()));
    const resumable = sessionOf(first);
    const failure = (
      name: string,
      expected: ProviderFailureCase['expected'],
      evidence: string,
      env: Record<string, string>,
      options: SendQueryOptions
    ): ProviderFailureCase => ({
      name,
      expected,
      evidence,
      run: () => turn('claude-cli', env, options),
    });
    const turns: ProviderTurnCase[] = [
      { name: 'plain turn', run: () => turn('claude-cli', claudeEnv('plain'), jailed()) },
      {
        name: 'resumed turn',
        run: () => turn('claude-cli', claudeEnv('plain'), jailed(), resumable),
      },
    ];
    const violations = await runProviderConformance({
      capabilities: claudeDescriptor.capabilities,
      turns,
      toolTurn: {
        name: 'tool turn',
        run: () => turn('claude-cli', claudeEnv('tools'), jailed()),
      },
      failureCases: [
        failure(
          'budget enforce',
          'budget_exceeded',
          'max_tool_calls',
          claudeEnv('budget', { STUB_SLEEP: '30' }),
          jailed({ budget: { max_tool_calls: 1, enforcement: 'enforce' } })
        ),
        failure('server error', 'transient', 'API Error: 500', claudeEnv('server-error'), jailed()),
        failure(
          'usage limit',
          'quota_exhausted',
          'usage limit reached',
          claudeEnv('quota'),
          jailed()
        ),
        failure(
          'bad policy',
          'misconfigured',
          'PolicyError',
          claudeEnv('plain'),
          jailed({ policy_path: join(tmpRoot, 'missing-policy.json') })
        ),
        failure('missing jail', 'misconfigured', 'refuses to run unconfined', claudeEnv('plain'), {
          model: 'claude-opus-5-5',
          assistantConfig: claudeConfig,
        }),
        failure(
          'unset policy variable',
          'misconfigured',
          'POLICY_DIR',
          claudeEnv('plain'),
          jailed({ policy_path: '${POLICY_DIR}/policy.json' })
        ),
        failure('rejected login', 'auth', 'Invalid API key', claudeEnv('auth'), jailed()),
        failure(
          'no setup token',
          'auth',
          'setup-token',
          {
            STUB_FIXTURE: fixture('claude', 'plain'),
            CLAUDE_OAUTH_TOKEN_FILE: join(tmpRoot, 'none'),
          },
          jailed()
        ),
      ],
    });
    expect(violations).toEqual([]);
  }, 180_000);

  test('the resumed turn reuses the jailed HOME and keeps a resumable session', async () => {
    const first = await collect(turn('claude-cli', claudeEnv('tools'), jailed()));
    const session = sessionOf(first);
    expect(first.filter(chunk => chunk.type === 'tool_call')).toHaveLength(2);
    const second = await collect(turn('claude-cli', claudeEnv('plain'), jailed(), session));
    expect(second.at(-2)).toMatchObject({ type: 'result', sessionId: session, resumed: true });
    expect(second.at(-1)).toEqual({ type: 'settled' });
    // Only the resumed turn's events stream, never the earlier turn's tool calls.
    expect(second.filter(chunk => chunk.type === 'tool_call')).toHaveLength(0);
    expect(existsSync(join(sessionsDir, 'claude-cli', `${session}.session.json`))).toBe(true);
  }, 60_000);

  test('reports credential states without echoing the token', async () => {
    const check = (env: Record<string, string>) => async (): Promise<unknown> => {
      const plugin = await spawnPlugin('claude-cli', pluginEnv(env));
      try {
        return await plugin.provider.checkCredential({
          assistantConfig: claudeConfig,
          env: {},
          signal: AbortSignal.timeout(10_000),
        });
      } finally {
        await plugin.dispose();
      }
    };
    const cases: CredentialStatusCase[] = [
      {
        name: 'token in env',
        expected: 'usable',
        secret: TOKEN,
        check: check({ CLAUDE_CODE_OAUTH_TOKEN: TOKEN }),
      },
      { name: 'no token', expected: 'not_connected', secret: TOKEN, check: check({}) },
    ];
    expect(await checkCredentialStatuses(cases)).toEqual([]);
  }, 60_000);
});

describe('agy plugin conformance', () => {
  const agyConfig = { supervisorPaths: [tmpRoot], agyBinaryPath: agyStub };
  const agyEnv = (name: string | undefined, extra: Record<string, string> = {}) => ({
    ...(name ? { STUB_FIXTURE: fixture('agy', name) } : {}),
    STUB_STDOUT: name === 'tools' ? 'Clean; stopped before reading.' : 'The repo is clean.',
    ...extra,
  });
  const jailed = (sandbox: Record<string, unknown> = {}): SendQueryOptions => ({
    assistantConfig: agyConfig,
    nodeConfig: { sandbox: jail(sandbox) },
  });

  test('initializes with the source descriptor', async () => {
    const plugin = await spawnPlugin('agy', pluginEnv({}));
    try {
      expect(plugin.provider.descriptor).toEqual(agyDescriptor);
    } finally {
      await plugin.dispose();
    }
  });

  test('passes runProviderConformance', async () => {
    const first = await collect(turn('agy', agyEnv('plain'), jailed()));
    const resumable = sessionOf(first);
    const failure = (
      name: string,
      expected: ProviderFailureCase['expected'],
      evidence: string,
      env: Record<string, string>,
      options: SendQueryOptions
    ): ProviderFailureCase => ({ name, expected, evidence, run: () => turn('agy', env, options) });
    const violations = await runProviderConformance({
      capabilities: agyDescriptor.capabilities,
      turns: [
        { name: 'plain turn', run: () => turn('agy', agyEnv('plain'), jailed()) },
        { name: 'resumed turn', run: () => turn('agy', agyEnv('plain'), jailed(), resumable) },
      ],
      toolTurn: { name: 'tool turn', run: () => turn('agy', agyEnv('tools'), jailed()) },
      failureCases: [
        failure(
          'budget enforce',
          'budget_exceeded',
          'max_tool_calls',
          agyEnv('budget', { STUB_SLEEP: '30' }),
          jailed({ budget: { max_tool_calls: 1, enforcement: 'enforce' } })
        ),
        failure(
          'content-filter refusal',
          'unknown',
          'prompt could not be submitted',
          agyEnv(undefined, {
            STUB_STDOUT:
              'The prompt could not be submitted because it may violate the Generative AI Prohibited Use policy.',
          }),
          jailed()
        ),
        failure(
          'quota',
          'quota_exhausted',
          'Individual quota reached',
          agyEnv(undefined, {
            STUB_STDOUT: '',
            STUB_EXIT: '1',
            STUB_STDERR:
              'AGY_ERROR: {"short_error":"RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 42s.","status":"RESOURCE_EXHAUSTED","error_code":429,"retryable":true}',
          }),
          jailed()
        ),
        failure(
          'bad policy',
          'misconfigured',
          'PolicyError',
          agyEnv('plain'),
          jailed({ policy_path: join(tmpRoot, 'missing-policy.json') })
        ),
        failure('missing jail', 'misconfigured', 'refuses to run unconfined', agyEnv('plain'), {
          assistantConfig: agyConfig,
        }),
        failure(
          'missing supervisor',
          'misconfigured',
          'no-such-supervisor',
          agyEnv('plain'),
          jailed({ supervisor_bin: join(tmpRoot, 'no-such-supervisor') })
        ),
        failure(
          'not logged in',
          'auth',
          'not logged into Antigravity',
          agyEnv(undefined, {
            STUB_STDOUT: '',
            STUB_EXIT: '1',
            STUB_STDERR: 'Error: not logged into Antigravity. Please sign in.',
          }),
          jailed()
        ),
      ],
    });
    expect(violations).toEqual([]);
  }, 180_000);

  // The compiled plugin reads the database in a child of its own executable.
  test('reads token usage from the conversation database', async () => {
    const database = join(tmpRoot, 'tokens.db');
    writeGenMetadata(database, [{ newInput: 10, output: 4, cached: 6 }]);
    const env = agyEnv('plain', { STUB_DATABASE: database });
    const chunks = await collect(turn('agy', env, jailed()));
    expect(chunks.at(-2)).toMatchObject({ type: 'result', tokens: { input: 16, output: 4 } });
  }, 60_000);

  test('the resumed turn reuses the jailed HOME without replaying earlier tool rows', async () => {
    const first = await collect(turn('agy', agyEnv('tools'), jailed()));
    const session = sessionOf(first);
    expect(first.filter(chunk => chunk.type === 'tool_call')).toHaveLength(2);
    const second = await collect(turn('agy', agyEnv('plain'), jailed(), session));
    expect(second.at(-2)).toMatchObject({ type: 'result', sessionId: session, resumed: true });
    expect(second.filter(chunk => chunk.type === 'tool_call')).toHaveLength(0);
    expect(existsSync(join(sessionsDir, 'agy', `${session}.session.json`))).toBe(true);
  }, 60_000);
});

describe('plugin startup', () => {
  test('initialize answers well within 10 s', () => {
    expect(initializeMs.length).toBeGreaterThan(0);
    expect(Math.max(...initializeMs)).toBeLessThan(10_000);
  });
});
