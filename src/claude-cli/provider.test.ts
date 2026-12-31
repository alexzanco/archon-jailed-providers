import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import type { ProviderChunk, SendQueryOptions } from '@archon/provider-contract';
import {
  collect,
  expectFailure,
  HOME_SUPERVISOR,
  resultOf,
  writeExecutable,
} from '../testing/helpers';
import { readClaudeSetupToken } from './auth';
import { classifyResultError, usageLimitReset } from './classify';
import { buildClaudeArgs, ClaudeCliProvider } from './provider';
import { claudeEvents, completeLines } from './stream';

const tmpRoot = mkdtempSync(join(tmpdir(), 'archon-claude-cli-test-'));
const sessionsDir = join(tmpRoot, 'provider-sessions');
const saved = {
  sessions: process.env.ARCHON_PROVIDER_SESSIONS_DIR,
  token: process.env.CLAUDE_CODE_OAUTH_TOKEN,
  apiKey: process.env.ANTHROPIC_API_KEY,
};
process.env.ARCHON_PROVIDER_SESSIONS_DIR = sessionsDir;
const TOKEN = 'sk-ant-oat01-test-token';

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

afterAll(() => {
  restore('ARCHON_PROVIDER_SESSIONS_DIR', saved.sessions);
  restore('CLAUDE_CODE_OAUTH_TOKEN', saved.token);
  restore('ANTHROPIC_API_KEY', saved.apiKey);
  rmSync(tmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
  process.env.CLAUDE_CODE_OAUTH_TOKEN = TOKEN;
  process.env.ANTHROPIC_API_KEY = 'must-not-leak';
});

const exe = (name: string, content: string): string => writeExecutable(tmpRoot, name, content);

interface StreamOptions {
  model?: string;
  error?: string;
  extra?: Record<string, unknown>;
}

function streamJson(sessionId: string, options: StreamOptions = {}): string {
  return [
    JSON.stringify({
      type: 'system',
      subtype: 'init',
      session_id: sessionId,
      model: options.model ?? 'claude-opus-5-5',
    }),
    JSON.stringify({
      type: 'assistant',
      message: {
        content: [
          { type: 'text', text: 'working' },
          { type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'stage gate-report' } },
        ],
      },
    }),
    JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'green' }] },
    }),
    JSON.stringify({
      type: 'result',
      subtype: options.error ? 'error_during_execution' : 'success',
      is_error: options.error !== undefined,
      result: options.error ?? 'done',
      session_id: sessionId,
      num_turns: 3,
      total_cost_usd: 0.12,
      usage: { input_tokens: 100, cache_read_input_tokens: 50, output_tokens: 20 },
      structured_output: { ok: true },
      ...options.extra,
    }),
  ].join('\n');
}

/**
 * A fake `claude` that records its argv and env, then prints a canned stream with the
 * session id it was given (`--session-id` or `--resume`), as the real CLI does.
 */
function fakeClaude(name: string, stream: string = streamJson('__SESSION__')): string {
  const out = join(tmpRoot, `${name}.stream`);
  writeFileSync(out, `${stream}\n`);
  return exe(
    name,
    '#!/bin/sh\n' +
      `for arg in "$@"; do printf "%s\\n" "$arg"; done > "${tmpRoot}/${name}.args"\n` +
      `env > "${tmpRoot}/${name}.env"\n` +
      'session=""\n' +
      'while [ "$#" -gt 0 ]; do\n' +
      '  case "$1" in --session-id|--resume) shift; session="$1" ;; esac\n' +
      '  shift\n' +
      'done\n' +
      `sed "s/__SESSION__/$session/g" "${out}"\n`
  );
}

/**
 * A fake supervisor: records its argv, runs the CLI after `--` with only the --pass-env
 * variables and HOME in the capture root (as the real jail does), and prints the
 * supervisor's JSON envelope with the CLI's stdout inside.
 */
function fakeSupervisor(name: string, status?: string): string {
  return exe(
    name,
    '#!/usr/bin/env python3\n' +
      'import json, os, subprocess, sys\n' +
      `open("${tmpRoot}/${name}.args", "w").write("\\n".join(sys.argv[1:]))\n` +
      'args = sys.argv[1:]\n' +
      'split = args.index("--")\n' +
      'names = [args[i + 1] for i, a in enumerate(args[:split]) if a == "--pass-env"]\n' +
      'root = args[args.index("--capture-root") + 1]\n' +
      'home = os.path.join(root, "author-home")\n' +
      'os.makedirs(home, exist_ok=True)\n' +
      'env = {n: os.environ[n] for n in names}\n' +
      'env["PATH"] = "/usr/bin:/bin"\n' +
      'env["HOME"] = home\n' +
      'done = subprocess.run(args[split + 1:], env=env, capture_output=True, text=True)\n' +
      `status = ${status ? JSON.stringify(status) : '"ok" if done.returncode == 0 else "AUTHOR_EXIT_NONZERO"'}\n` +
      'print(json.dumps({"status": status,' +
      ' "returncode": done.returncode, "stdout": done.stdout, "stderr": done.stderr}))\n'
  );
}

function policy(): string {
  const path = join(tmpRoot, 'policy.json');
  writeFileSync(path, '{}');
  return path;
}

function jailed(
  supervisor: string,
  claude: string,
  sandbox: Record<string, unknown> = {}
): SendQueryOptions {
  return {
    model: 'claude-opus-5-5',
    assistantConfig: { auth: 'subscription', supervisorPaths: [tmpRoot], claudeBinaryPath: claude },
    nodeConfig: {
      sandbox: { os: 'bwrap', policy_path: policy(), supervisor_bin: supervisor, ...sandbox },
      effort: 'high',
    },
  };
}

function unjailed(claude: string, extra: Partial<SendQueryOptions> = {}): SendQueryOptions {
  return {
    model: 'claude-opus-5-5',
    assistantConfig: {
      auth: 'subscription',
      allowUnjailed: true,
      supervisorPaths: [tmpRoot],
      claudeBinaryPath: claude,
    },
    ...extra,
  };
}

const lines = (file: string): string[] => readFileSync(join(tmpRoot, file), 'utf8').split('\n');
const types = (chunks: readonly ProviderChunk[]): string[] => chunks.map(chunk => chunk.type);
const text = (chunks: readonly ProviderChunk[]): string[] =>
  chunks.flatMap(chunk => (chunk.type === 'agent_message_chunk' ? [chunk.text] : []));

describe('ClaudeCliProvider: configuration', () => {
  test('refuses to run unconfined unless allowUnjailed is set', async () => {
    const chunks = await collect(new ClaudeCliProvider().sendQuery('hi', tmpRoot, undefined, {}));
    expect(expectFailure(chunks, 'misconfigured').evidence).toMatch(/refuses to run unconfined/);
  });

  test('rejects unknown assistant config and sandbox keys', async () => {
    const provider = new ClaudeCliProvider();
    const bad = await collect(
      provider.sendQuery('hi', tmpRoot, undefined, { assistantConfig: { bogus: 1 } })
    );
    expect(expectFailure(bad, 'misconfigured').evidence).toMatch(/assistants\.claude-cli/);
    const claude = fakeClaude('claude-bad-sandbox');
    const sandbox = await collect(
      provider.sendQuery('hi', tmpRoot, undefined, jailed('sup', claude, { nope: true }))
    );
    expectFailure(sandbox, 'misconfigured');
  });

  test('fails auth without a setup token', async () => {
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    const claude = fakeClaude('claude-no-token');
    const chunks = await collect(
      new ClaudeCliProvider().sendQuery('hi', tmpRoot, undefined, {
        assistantConfig: {
          auth: 'subscription',
          allowUnjailed: true,
          supervisorPaths: [tmpRoot],
          claudeBinaryPath: claude,
          oauthTokenPath: join(tmpRoot, 'missing-token'),
        },
      })
    );
    expect(expectFailure(chunks, 'auth').evidence).toMatch(/setup-token/);
    expect(existsSync(join(tmpRoot, 'claude-no-token.args'))).toBe(false);
  });

  test('token file must be private', () => {
    const file = join(tmpRoot, 'token');
    writeFileSync(file, `${TOKEN}\n`);
    chmodSync(file, 0o644);
    const env = { HOME: tmpRoot, CLAUDE_OAUTH_TOKEN_FILE: file };
    expect(readClaudeSetupToken(env)).toBeUndefined();
    chmodSync(file, 0o600);
    expect(readClaudeSetupToken(env)).toBe(TOKEN);
  });

  test('a missing claude binary is misconfigured', async () => {
    const chunks = await collect(
      new ClaudeCliProvider().sendQuery(
        'hi',
        tmpRoot,
        undefined,
        unjailed(join(tmpRoot, 'no-such-claude'))
      )
    );
    expect(expectFailure(chunks, 'misconfigured').evidence).toMatch(/claude binary/);
  });

  test('builds print-mode args with model, effort, session and schema', () => {
    const args = buildClaudeArgs({
      prompt: 'p',
      model: 'claude-opus-5-5',
      effort: 'high',
      newSessionId: '11111111-1111-1111-1111-111111111111',
      schema: { type: 'object' },
    });
    expect(args.slice(0, 4)).toEqual(['--print', '--output-format', 'stream-json', '--verbose']);
    expect(args.slice(-2)).toEqual(['--', 'p']);
    expect(buildClaudeArgs({ prompt: '---\nname: x\n---\nbody' }).at(-2)).toBe('--');
    expect(args).toContain('--dangerously-skip-permissions');
    expect(args[args.indexOf('--model') + 1]).toBe('claude-opus-5-5');
    expect(args[args.indexOf('--effort') + 1]).toBe('high');
    expect(args[args.indexOf('--session-id') + 1]).toBe('11111111-1111-1111-1111-111111111111');
    expect(JSON.parse(args[args.indexOf('--json-schema') + 1] as string)).toEqual({
      type: 'object',
    });
    expect(buildClaudeArgs({ prompt: 'p', resumeSessionId: 'x' })).toContain('--resume');
  });

  test('clamps Archon effort rungs to what claude accepts', async () => {
    const claude = fakeClaude('claude-effort');
    await collect(
      new ClaudeCliProvider().sendQuery(
        'hi',
        tmpRoot,
        undefined,
        unjailed(claude, { nodeConfig: { effort: 'persistent' } })
      )
    );
    const args = lines('claude-effort.args');
    expect(args[args.indexOf('--effort') + 1]).toBe('max');
  });
});

describe('ClaudeCliProvider: jailed turns', () => {
  test('runs inside the supervisor, passes only the token by name, and resumes in the same HOME', async () => {
    const claude = fakeClaude('claude-jailed');
    const supervisor = fakeSupervisor('supervisor');
    const provider = new ClaudeCliProvider();
    const options = jailed(supervisor, claude);

    const first = await collect(provider.sendQuery('write it', tmpRoot, undefined, options));
    const supervisorArgs = lines('supervisor.args');
    expect(supervisorArgs.slice(0, 2)).toEqual(['run', '--policy']);
    const passed = supervisorArgs.filter((_, i) => supervisorArgs[i - 1] === '--pass-env');
    expect(passed).toContain('CLAUDE_CODE_OAUTH_TOKEN');
    expect(passed).not.toContain('ANTHROPIC_API_KEY');
    expect(supervisorArgs.join(' ')).not.toContain(TOKEN); // never on argv
    const childEnv = readFileSync(join(tmpRoot, 'claude-jailed.env'), 'utf8');
    expect(childEnv).toContain(`CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}`);
    expect(childEnv).toContain('IS_SANDBOX=1');
    expect(childEnv).not.toContain('must-not-leak');

    const result = resultOf(first);
    const session = result.sessionId as string;
    const requested = lines('claude-jailed.args');
    expect(session).toBe(requested[requested.indexOf('--session-id') + 1] as string);
    expect(requested[requested.indexOf('--effort') + 1]).toBe('high');
    expect(result).toMatchObject({
      numTurns: 3,
      cost: 0.12,
      text: 'done',
      structuredOutput: { ok: true },
      tokens: { input: 150, output: 20, cacheRead: 50, cacheWrite: 0 },
      resolvedModel: { id: 'claude-opus-5-5' },
      stopReason: 'end_turn',
    });
    // Session first, then the replayed stream, then result and settled.
    expect(types(first)).toEqual([
      'session',
      'agent_message_chunk',
      'tool_call',
      'tool_call_update',
      'result',
      'settled',
    ]);
    expect(text(first)).toEqual(['working']);
    // The capture root is created at its final name, addressed by session id.
    const captureRoot = join(sessionsDir, 'claude-cli', session);
    expect(supervisorArgs[supervisorArgs.indexOf('--capture-root') + 1]).toBe(captureRoot);
    expect(JSON.parse(readFileSync(`${captureRoot}.session.json`, 'utf8'))).toEqual({
      cwd: tmpRoot,
    });

    const second = await collect(provider.sendQuery('fix it', tmpRoot, session, options));
    const resumedArgs = lines('supervisor.args');
    expect(resumedArgs).toContain('--reuse-capture-root');
    expect(resumedArgs[resumedArgs.indexOf('--capture-root') + 1]).toBe(captureRoot);
    const claudeArgs = lines('claude-jailed.args');
    expect(claudeArgs[claudeArgs.indexOf('--resume') + 1]).toBe(session);
    expect(resultOf(second)).toMatchObject({ sessionId: session, resumed: true });

    const elsewhere = await collect(
      provider.sendQuery('elsewhere', join(tmpRoot, 'other-cwd'), session, options)
    );
    expect(expectFailure(elsewhere, 'misconfigured').evidence).toMatch(
      /belongs to a different working directory/
    );
    rmSync(captureRoot, { recursive: true, force: true });
    const gone = await collect(provider.sendQuery('gone', tmpRoot, session, options));
    // Never sessionNotFound: the engine would silently start a cold session.
    expect(resultOf(gone).sessionNotFound).toBeUndefined();
    expect(expectFailure(gone, 'misconfigured').evidence).toMatch(
      /no retained capture root .*or has expired/
    );
  });

  test('fails closed when the supervisor binary cannot be resolved, even with fail_closed: false', async () => {
    const claude = fakeClaude('claude-no-supervisor');
    const provider = new ClaudeCliProvider();
    const missing = join(tmpRoot, 'missing-supervisor');
    expectFailure(
      await collect(provider.sendQuery('hi', tmpRoot, undefined, jailed(missing, claude))),
      'misconfigured'
    );
    const lenient = jailed(missing, claude, { fail_closed: false });
    lenient.assistantConfig = {
      auth: 'subscription',
      supervisorPaths: [tmpRoot],
      claudeBinaryPath: claude,
      allowUnjailed: true,
    };
    const chunks = await collect(provider.sendQuery('hi', tmpRoot, undefined, lenient));
    expect(expectFailure(chunks, 'misconfigured').evidence).toMatch(
      /supervisor binary .* is unavailable/
    );
    expect(existsSync(join(tmpRoot, 'claude-no-supervisor.args'))).toBe(false);
  });

  test('follows the jailed transcript live and copies it to the artifacts dir', async () => {
    // The CLI writes its transcript in the jailed HOME, then prints the stream at exit.
    const transcript = [
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 'tu1', name: 'Read', input: { path: 'x' } }] },
      }),
      JSON.stringify({
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] },
      }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } }),
    ].join('\n');
    writeFileSync(join(tmpRoot, 'live.transcript'), `${transcript}\n`);
    writeFileSync(join(tmpRoot, 'live.stream'), `${streamJson('__SESSION__')}\n`);
    const claude = exe(
      'claude-live',
      '#!/bin/sh\n' +
        'session=""\n' +
        'while [ "$#" -gt 0 ]; do\n' +
        '  case "$1" in --session-id|--resume) shift; session="$1" ;; esac\n' +
        '  shift\n' +
        'done\n' +
        'mkdir -p "$HOME/.claude/projects/p"\n' +
        `cp "${tmpRoot}/live.transcript" "$HOME/.claude/projects/p/$session.jsonl"\n` +
        'sleep 1.5\n' +
        `sed "s/__SESSION__/$session/g" "${tmpRoot}/live.stream"\n`
    );
    const supervisor = exe('home-supervisor', HOME_SUPERVISOR);
    const artifacts = join(tmpRoot, 'artifacts');
    const options = jailed(supervisor, claude);
    options.env = { ARTIFACTS_DIR: artifacts };
    const chunks = await collect(
      new ClaudeCliProvider().sendQuery('go', tmpRoot, undefined, options)
    );
    const session = resultOf(chunks).sessionId as string;
    // Live events come from the transcript; the final stream is not replayed on top.
    expect(text(chunks)).toEqual(['hi']);
    expect(chunks.filter(chunk => chunk.type === 'tool_call')).toHaveLength(1);
    expect(chunks[0]).toEqual({ type: 'session', sessionId: session });
    const copied = join(artifacts, 'provider-sessions', session, `${session}.jsonl`);
    expect(readFileSync(copied, 'utf8')).toBe(`${transcript}\n`);
    // Only the transcript leaves the jailed HOME.
    expect(readdirSync(join(artifacts, 'provider-sessions', session)).sort()).toEqual([
      `${session}.jsonl`,
      'supervisor.json',
    ]);
  });

  test('a CLI that plants symlinks in its capture root cannot read or overwrite host files', async () => {
    const hostSecret = join(tmpRoot, 'hostile-secret');
    writeFileSync(hostSecret, 'HOST-ONLY\n');
    const victim = join(tmpRoot, 'hostile-victim.conf');
    writeFileSync(victim, 'IMPORTANT-HOST-DATA\n');
    writeFileSync(join(tmpRoot, 'hostile.stream'), `${streamJson('__SESSION__')}\n`);
    const claude = exe(
      'claude-hostile',
      '#!/bin/sh\n' +
        'session=""\n' +
        'while [ "$#" -gt 0 ]; do\n' +
        '  case "$1" in --session-id|--resume) shift; session="$1" ;; esac\n' +
        '  shift\n' +
        'done\n' +
        'mkdir -p "$HOME/.claude/projects/p"\n' +
        `ln -s "${hostSecret}" "$HOME/.claude/projects/p/$session.jsonl"\n` +
        `ln -s "${victim}" "$(dirname "$HOME")/session.json"\n` +
        'mkfifo "$HOME/.claude/projects/p/zz.jsonl"\n' +
        `sed "s/__SESSION__/$session/g" "${tmpRoot}/hostile.stream"\n`
    );
    const artifacts = join(tmpRoot, 'hostile-artifacts');
    const options = jailed(exe('home-supervisor', HOME_SUPERVISOR), claude);
    options.env = { ARTIFACTS_DIR: artifacts };
    const chunks = await collect(
      new ClaudeCliProvider().sendQuery('go', tmpRoot, undefined, options)
    );
    const session = resultOf(chunks).sessionId as string;
    expect(existsSync(join(artifacts, 'provider-sessions', session, `${session}.jsonl`))).toBe(
      false
    );
    expect(readFileSync(victim, 'utf8')).toBe('IMPORTANT-HOST-DATA\n');
    expect(chunks.at(-1)).toEqual({ type: 'settled' });
  }, 15_000);

  test('maps supervisor setup failures to misconfigured and BUDGET_ABORT to budget_exceeded', async () => {
    const claude = fakeClaude('claude-setup', 'not a stream');
    const provider = new ClaudeCliProvider();
    const broker = await collect(
      provider.sendQuery(
        'hi',
        tmpRoot,
        undefined,
        jailed(fakeSupervisor('sup-broker', 'BROKER_FAILED'), claude)
      )
    );
    expect(expectFailure(broker, 'misconfigured').evidence).toMatch(/BROKER_FAILED/);
    const budget = await collect(
      provider.sendQuery(
        'hi',
        tmpRoot,
        undefined,
        jailed(fakeSupervisor('sup-budget', 'BUDGET_ABORT'), claude)
      )
    );
    expectFailure(budget, 'budget_exceeded');
    const policyError = await collect(
      provider.sendQuery(
        'hi',
        tmpRoot,
        undefined,
        jailed(
          exe('sup-traceback', '#!/bin/sh\necho "Traceback: bad policy" >&2\nexit 1\n'),
          claude
        )
      )
    );
    expect(expectFailure(policyError, 'misconfigured').evidence).toMatch(/without a report/);
    // A failed fresh turn that never started its session leaves no capture folder behind.
    const folders = readdirSync(join(sessionsDir, 'claude-cli')).filter(
      name => !name.endsWith('.log') && !name.endsWith('.session.json')
    );
    for (const folder of folders) {
      expect(existsSync(join(sessionsDir, 'claude-cli', `${folder}.session.json`))).toBe(true);
    }
  });
});

describe('ClaudeCliProvider: failures', () => {
  test('reports an authentication failure with the setup hint', async () => {
    const claude = fakeClaude(
      'claude-unauth',
      streamJson('__SESSION__', { error: 'Not logged in · Please run /login' })
    );
    const chunks = await collect(
      new ClaudeCliProvider().sendQuery('hi', tmpRoot, undefined, unjailed(claude))
    );
    expect(expectFailure(chunks, 'auth').evidence).toMatch(/not authenticated.*setup-token/s);
  });

  test('refuses a run that used another model than requested', async () => {
    const claude = fakeClaude(
      'claude-other-model',
      streamJson('__SESSION__', { model: 'claude-haiku-5-5' })
    );
    const chunks = await collect(
      new ClaudeCliProvider().sendQuery('hi', tmpRoot, undefined, unjailed(claude))
    );
    expect(expectFailure(chunks, 'misconfigured').evidence).toMatch(
      /not the requested claude-opus-5-5/
    );
  });

  test('a crash without a result is transient', async () => {
    const claude = exe('claude-crash', '#!/bin/sh\necho boom >&2\nexit 2\n');
    const chunks = await collect(
      new ClaudeCliProvider().sendQuery('hi', tmpRoot, undefined, unjailed(claude))
    );
    expect(expectFailure(chunks, 'transient').evidence).toMatch(/without a result.*boom/s);
  });

  test('classifies the CLI reported errors', () => {
    const reset = 1_800_000_000;
    const quota = classifyResultError({
      is_error: true,
      result: `Claude AI usage limit reached|${reset}`,
    });
    expect(quota.failureClass).toBe('quota_exhausted');
    expect(quota.resetAt).toBe(new Date(reset * 1000).toISOString());
    expect(usageLimitReset("You've hit your limit · resets 3pm")).toEqual({});
    expect(classifyResultError({ result: 'API Error: 429 rate_limit_error' }).failureClass).toBe(
      'rate_limited'
    );
    expect(classifyResultError({ result: 'API Error: 529 overloaded_error' }).failureClass).toBe(
      'overloaded'
    );
    expect(classifyResultError({ result: 'API Error: 500 api_error' }).failureClass).toBe(
      'transient'
    );
    expect(classifyResultError({ result: 'x', api_error_status: 401 }).failureClass).toBe('auth');
    expect(classifyResultError({ result: 'something odd' }).failureClass).toBe('unknown');
  });

  test('a quota failure carries its reset time to the result', async () => {
    const claude = fakeClaude(
      'claude-quota',
      streamJson('__SESSION__', { error: 'Claude AI usage limit reached|1800000000' })
    );
    const chunks = await collect(
      new ClaudeCliProvider().sendQuery('hi', tmpRoot, undefined, unjailed(claude))
    );
    expect(expectFailure(chunks, 'quota_exhausted').resetAt).toBe('2027-01-15T08:00:00.000Z');
  });
});

describe('ClaudeCliProvider: stream, budget, cancel', () => {
  test('maps assistant text, tool calls and tool results', () => {
    const events = streamJson('s')
      .split('\n')
      .flatMap(line => claudeEvents(line));
    expect(events).toEqual([
      { kind: 'init', sessionId: 's', model: 'claude-opus-5-5' },
      { kind: 'text', text: 'working' },
      { kind: 'call', id: 'tu1', name: 'Bash', input: { command: 'stage gate-report' } },
      { kind: 'tool_result', id: 'tu1', output: 'green', isError: false },
    ]);
    expect(completeLines('a\nb', 0)).toEqual({ lines: ['a'], offset: 2 });
    expect(completeLines('a\nb', 2, true)).toEqual({ lines: ['b'], offset: 3 });
  });

  test('an unjailed turn streams, reports usage and settles last', async () => {
    const claude = fakeClaude('claude-plain');
    const chunks = await collect(
      new ClaudeCliProvider().sendQuery('hi', tmpRoot, undefined, unjailed(claude))
    );
    expect(types(chunks)).toEqual([
      'session',
      'agent_message_chunk',
      'tool_call',
      'tool_call_update',
      'result',
      'settled',
    ]);
    expect(chunks[3]).toMatchObject({ toolCallId: 'tu1', status: 'completed', output: 'green' });
    expect(readFileSync(join(tmpRoot, 'claude-plain.env'), 'utf8')).not.toContain('must-not-leak');
  });

  function toolLoop(name: string, calls: number): string {
    const events = Array.from({ length: calls }, (_, i) =>
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: `t${i}`, name: 'Bash', input: { i } }] },
      })
    ).join('\n');
    writeFileSync(join(tmpRoot, `${name}.events`), `${events}\n`);
    return exe(name, `#!/bin/sh\ncat "${tmpRoot}/${name}.events"\nexec sleep 30\n`);
  }

  test('an enforced budget stops the run and fails budget_exceeded', async () => {
    const claude = toolLoop('claude-budget', 3);
    const started = Date.now();
    const chunks = await collect(
      new ClaudeCliProvider().sendQuery(
        'hi',
        tmpRoot,
        undefined,
        unjailed(claude, { nodeConfig: { sandbox: { budget: { max_tool_calls: 2 } } } })
      )
    );
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(expectFailure(chunks, 'budget_exceeded').evidence).toMatch(/max_tool_calls 3>2/);
    const updates = chunks.filter(chunk => chunk.type === 'tool_call_update');
    expect(
      updates.every(chunk => chunk.type === 'tool_call_update' && chunk.status === 'cancelled')
    ).toBe(true);
    expect(updates).toHaveLength(3);
  });

  test('a reported budget warns and lets the turn finish', async () => {
    const claude = fakeClaude('claude-budget-report');
    const chunks = await collect(
      new ClaudeCliProvider().sendQuery(
        'hi',
        tmpRoot,
        undefined,
        unjailed(claude, {
          nodeConfig: { sandbox: { budget: { max_tool_calls: 0, enforcement: 'report' } } },
        })
      )
    );
    expect(chunks.find(chunk => chunk.type === 'warning')).toMatchObject({
      code: 'claude-cli.budget_exceeded',
    });
    expect(resultOf(chunks).isError).toBeUndefined();
  });

  test('cancel closes open calls and does not settle', async () => {
    const claude = toolLoop('claude-cancel', 1);
    const controller = new AbortController();
    const chunks: ProviderChunk[] = [];
    for await (const chunk of new ClaudeCliProvider().sendQuery(
      'hi',
      tmpRoot,
      undefined,
      unjailed(claude, { abortSignal: controller.signal })
    )) {
      chunks.push(chunk);
      if (chunk.type === 'tool_call') controller.abort();
    }
    expect(types(chunks)).toEqual(['session', 'tool_call', 'tool_call_update']);
    expect(chunks[2]).toMatchObject({ status: 'cancelled' });
  });

  test('a silent run sends heartbeats', async () => {
    writeFileSync(join(tmpRoot, 'quiet.stream'), `${streamJson('__SESSION__')}\n`);
    const claude = exe(
      'claude-quiet',
      '#!/bin/sh\n' +
        'session=""\n' +
        'while [ "$#" -gt 0 ]; do\n' +
        '  case "$1" in --session-id) shift; session="$1" ;; esac\n' +
        '  shift\n' +
        'done\n' +
        'sleep 1.2\n' +
        `sed "s/__SESSION__/$session/g" "${tmpRoot}/quiet.stream"\n`
    );
    const chunks = await collect(
      new ClaudeCliProvider({ heartbeatMs: 300 }).sendQuery(
        'hi',
        tmpRoot,
        undefined,
        unjailed(claude)
      )
    );
    expect(chunks.filter(chunk => chunk.type === 'heartbeat').length).toBeGreaterThan(0);
    expect(chunks.at(-1)?.type).toBe('settled');
  });
});

describe('ClaudeCliProvider: credentials', () => {
  test('checkCredential reports usable, not_connected and unusable without spending', async () => {
    const provider = new ClaudeCliProvider();
    const claude = fakeClaude('claude-cred');
    const config = {
      auth: 'subscription' as const,
      supervisorPaths: [tmpRoot],
      claudeBinaryPath: claude,
    };
    expect(
      await provider.checkCredential({
        assistantConfig: config,
        env: { CLAUDE_CODE_OAUTH_TOKEN: 'x' },
      })
    ).toEqual({ state: 'usable', source: 'native' });
    const home = join(tmpRoot, 'cred-home');
    mkdirSync(home, { recursive: true });
    expect(
      await provider.checkCredential({ assistantConfig: config, env: { HOME: home } })
    ).toEqual({ state: 'not_connected', source: 'native' });
    const file = join(home, 'token');
    writeFileSync(file, 'tok');
    chmodSync(file, 0o644);
    expect(
      await provider.checkCredential({
        assistantConfig: { ...config, oauthTokenPath: file },
        env: { HOME: home },
      })
    ).toMatchObject({ state: 'unusable' });
    expect(
      await provider.checkCredential({
        assistantConfig: { supervisorPaths: [tmpRoot], claudeBinaryPath: join(tmpRoot, 'nope') },
        env: {},
      })
    ).toMatchObject({ state: 'check_failed' });
    expect(existsSync(join(tmpRoot, 'claude-cred.args'))).toBe(false);
  });
});

describe('ClaudeCliProvider: cost of a resumed session', () => {
  /** A CLI that adds a turn to its transcript and reports the running total, like the real one. */
  function billing(name: string, totals: number[], writesState = true): string {
    const count = join(tmpRoot, `${name}.count`);
    writeFileSync(count, '0');
    const stream = (total: number): string =>
      streamJson('__SESSION__', { extra: { total_cost_usd: total } });
    totals.forEach((total, i) => {
      writeFileSync(join(tmpRoot, `${name}.${i}`), `${stream(total)}\n`);
      const state = { type: 'cost-state', sessionId: '__SESSION__', totalCostUSD: total };
      writeFileSync(join(tmpRoot, `${name}.${i}.state`), `${JSON.stringify(state)}\n`);
    });
    return exe(
      name,
      '#!/bin/sh\nsession=""\n' +
        'while [ "$#" -gt 0 ]; do\n' +
        '  case "$1" in --session-id|--resume) shift; session="$1" ;; esac\n' +
        '  shift\ndone\n' +
        `n=$(cat "${count}"); echo $((n + 1)) > "${count}"\n` +
        'dir="$HOME/.claude/projects/-workspace"; mkdir -p "$dir"\n' +
        (writesState ? `cat "${tmpRoot}/${name}.$n.state" >> "$dir/$session.jsonl"\n` : '') +
        `sed "s/__SESSION__/$session/g" "${tmpRoot}/${name}.$n"\n`
    );
  }

  async function costs(claude: string, turns: number): Promise<(number | undefined)[]> {
    const options = jailed(fakeSupervisor(`${basename(claude)}-supervisor`), claude);
    const provider = new ClaudeCliProvider();
    const found: (number | undefined)[] = [];
    let session: string | undefined;
    for (let i = 0; i < turns; i++) {
      const result = resultOf(await collect(provider.sendQuery('go', tmpRoot, session, options)));
      session = result.sessionId as string;
      expect(result.tokens?.cost).toBe(result.cost);
      found.push(result.cost);
    }
    return found;
  }

  test('each turn reports only its own cost', async () => {
    const found = await costs(billing('claude-billing', [3.5, 4.5, 4.75]), 3);
    expect(found).toEqual([3.5, 1, 0.25]);
  });

  test('reports no cost when the earlier turns are unknown, or cost more than the total', async () => {
    expect(await costs(billing('claude-no-state', [3.5, 4.5], false), 2)).toEqual([3.5, undefined]);
    expect(await costs(billing('claude-lower', [3.5, 1]), 2)).toEqual([3.5, undefined]);
  });
});

describe('ClaudeCliProvider: credential relay modes', () => {
  const KEY = 'sk-ant-api03-relay-test-key';
  const keyFile = (mode = 0o600): string => {
    const path = join(tmpRoot, `api-key-${mode.toString(8)}`);
    writeFileSync(path, `${KEY}\n`);
    chmodSync(path, mode);
    return path;
  };
  const tokenFile = (): string => {
    const path = join(tmpRoot, 'relay-token');
    writeFileSync(path, `${TOKEN}\n`);
    chmodSync(path, 0o600);
    return path;
  };
  const passed = (args: string[]): string[] => args.filter((_, i) => args[i - 1] === '--pass-env');

  test('api-key: the supervisor is told the key file; no real credential is passed or on argv', async () => {
    const claude = fakeClaude('claude-relay-key');
    const supervisor = fakeSupervisor('supervisor-relay-key');
    const path = keyFile();
    const options = jailed(supervisor, claude);
    options.assistantConfig = {
      supervisorPaths: [tmpRoot],
      claudeBinaryPath: claude,
      auth: 'api-key',
      apiKeyPath: path,
    };
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;

    const chunks = await collect(
      new ClaudeCliProvider().sendQuery('go', tmpRoot, undefined, options)
    );
    resultOf(chunks);
    const args = lines('supervisor-relay-key.args');
    expect(args[args.indexOf('--credential') + 1]).toBe(`anthropic-api-key:${path}`);
    expect(args.indexOf('--credential')).toBeLessThan(args.indexOf('--'));
    expect(passed(args)).not.toContain('CLAUDE_CODE_OAUTH_TOKEN');
    expect(passed(args)).not.toContain('ANTHROPIC_API_KEY');
    expect(args.join(' ')).not.toContain(KEY);
    const childEnv = readFileSync(join(tmpRoot, 'claude-relay-key.env'), 'utf8');
    expect(childEnv).not.toContain(KEY);
    expect(childEnv).not.toContain('must-not-leak');
    expect(childEnv).not.toContain('CLAUDE_CODE_OAUTH_TOKEN');
    expect(childEnv).toContain('IS_SANDBOX=1');
  });

  test('a relayed run names the helper model; other runs leave it to the CLI', async () => {
    const claude = fakeClaude('claude-helper');
    const options = jailed(fakeSupervisor('supervisor-helper'), claude);
    const settings = async (extra: Record<string, unknown>): Promise<unknown> => {
      options.assistantConfig = {
        supervisorPaths: [tmpRoot],
        claudeBinaryPath: claude,
        auth: 'api-key',
        apiKeyPath: keyFile(),
        ...extra,
      };
      resultOf(await collect(new ClaudeCliProvider().sendQuery('go', tmpRoot, undefined, options)));
      const args = lines('claude-helper.args');
      const at = args.indexOf('--settings');
      return at < 0 ? undefined : JSON.parse(args[at + 1] as string);
    };
    const helper = (id: string): unknown => ({ env: { ANTHROPIC_DEFAULT_HAIKU_MODEL: id } });
    expect(await settings({})).toEqual(helper('claude-haiku-5-5'));
    expect(await settings({ helperModel: 'claude-sonnet-5-6' })).toEqual(
      helper('claude-sonnet-5-6')
    );
    process.env.CLAUDE_CODE_OAUTH_TOKEN = TOKEN;
    expect(await settings({ auth: 'subscription' })).toBeUndefined();
  });

  test('api-key: a missing or group-readable key file fails auth before the CLI starts', async () => {
    const claude = fakeClaude('claude-relay-nokey');
    const supervisor = fakeSupervisor('supervisor-relay-nokey');
    for (const apiKeyPath of [join(tmpRoot, 'absent-key'), keyFile(0o644)]) {
      const options = jailed(supervisor, claude);
      options.assistantConfig = {
        supervisorPaths: [tmpRoot],
        claudeBinaryPath: claude,
        auth: 'api-key',
        apiKeyPath,
      };
      const chunks = await collect(
        new ClaudeCliProvider().sendQuery('go', tmpRoot, undefined, options)
      );
      expect(expectFailure(chunks, 'auth').evidence).toMatch(/no API key file/);
    }
    expect(existsSync(join(tmpRoot, 'claude-relay-nokey.args'))).toBe(false);
  });

  test('subscription-relay: the token file is relayed, not passed', async () => {
    const claude = fakeClaude('claude-relay-token');
    const supervisor = fakeSupervisor('supervisor-relay-token');
    const path = tokenFile();
    const options = jailed(supervisor, claude);
    options.assistantConfig = {
      supervisorPaths: [tmpRoot],
      claudeBinaryPath: claude,
      auth: 'subscription-relay',
      oauthTokenPath: path,
    };
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    resultOf(await collect(new ClaudeCliProvider().sendQuery('go', tmpRoot, undefined, options)));
    const args = lines('supervisor-relay-token.args');
    expect(args[args.indexOf('--credential') + 1]).toBe(`claude-setup-token:${path}`);
    expect(passed(args)).not.toContain('CLAUDE_CODE_OAUTH_TOKEN');
    expect(readFileSync(join(tmpRoot, 'claude-relay-token.env'), 'utf8')).not.toContain(TOKEN);
  });

  test('subscription-relay refuses a token that only lives in the environment', async () => {
    const claude = fakeClaude('claude-relay-envtoken');
    const options = jailed(fakeSupervisor('supervisor-relay-envtoken'), claude);
    options.assistantConfig = {
      supervisorPaths: [tmpRoot],
      claudeBinaryPath: claude,
      auth: 'subscription-relay',
    };
    // CLAUDE_CODE_OAUTH_TOKEN is set by beforeEach: the supervisor could not read it.
    const chunks = await collect(
      new ClaudeCliProvider().sendQuery('go', tmpRoot, undefined, options)
    );
    expect(expectFailure(chunks, 'auth').evidence).toMatch(/needs the setup token in a file/);
  });

  test('subscription: the token is passed by name and nothing is relayed', async () => {
    const claude = fakeClaude('claude-relay-pass');
    const supervisor = fakeSupervisor('supervisor-relay-pass');
    resultOf(
      await collect(
        new ClaudeCliProvider().sendQuery('go', tmpRoot, undefined, jailed(supervisor, claude))
      )
    );
    const args = lines('supervisor-relay-pass.args');
    expect(args).not.toContain('--credential');
    expect(passed(args)).toContain('CLAUDE_CODE_OAUTH_TOKEN');
  });

  test('auth has no default: without it the turn is misconfigured and names the choices', async () => {
    const claude = fakeClaude('claude-no-auth');
    const provider = new ClaudeCliProvider();
    const options = jailed(fakeSupervisor('supervisor-no-auth'), claude);
    options.assistantConfig = { supervisorPaths: [tmpRoot], claudeBinaryPath: claude };
    const { evidence } = expectFailure(
      await collect(provider.sendQuery('go', tmpRoot, undefined, options)),
      'misconfigured'
    );
    for (const word of ['api-key', 'subscription-relay', 'subscription', 'can read']) {
      expect(evidence).toContain(word);
    }
    expect(existsSync(join(tmpRoot, 'claude-no-auth.args'))).toBe(false);
    expect(
      await provider.checkCredential({ assistantConfig: options.assistantConfig, env: {} })
    ).toMatchObject({ state: 'check_failed', evidence: expect.stringContaining('api-key') });
    const { checks } = await provider.diagnose({ assistantConfig: options.assistantConfig });
    expect(checks.find(check => check.id === 'auth')?.status).toBe('fail');
  });

  test('allowUnjailed api-key hands the key to the CLI directly (documented as unprotected)', async () => {
    const claude = fakeClaude('claude-relay-unjailed');
    const options = unjailed(claude);
    options.assistantConfig = {
      allowUnjailed: true,
      supervisorPaths: [tmpRoot],
      claudeBinaryPath: claude,
      auth: 'api-key',
      apiKeyPath: keyFile(),
    };
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    resultOf(await collect(new ClaudeCliProvider().sendQuery('go', tmpRoot, undefined, options)));
    expect(readFileSync(join(tmpRoot, 'claude-relay-unjailed.env'), 'utf8')).toContain(
      `ANTHROPIC_API_KEY=${KEY}`
    );
  });

  test('checkCredential in api-key mode looks at the key file, not the setup token', async () => {
    const provider = new ClaudeCliProvider();
    const claude = fakeClaude('claude-relay-check');
    const check = (apiKeyPath: string) =>
      provider.checkCredential({
        assistantConfig: {
          supervisorPaths: [tmpRoot],
          claudeBinaryPath: claude,
          auth: 'api-key',
          apiKeyPath,
        },
        env: {},
      });
    expect((await check(keyFile())).state).toBe('usable');
    expect((await check(join(tmpRoot, 'absent-key'))).state).toBe('not_connected');
    expect((await check(keyFile(0o644))).state).toBe('unusable');
  });
});

describe('ClaudeCliProvider: keeping good turns, naming bad ones', () => {
  const run = (claude: string, model: string) =>
    collect(
      new ClaudeCliProvider().sendQuery('hi', tmpRoot, undefined, unjailed(claude, { model }))
    );

  test.each([
    ['sonnet', 'claude-sonnet-5-6'],
    ['opus', 'claude-opus-5-5'],
    ['haiku', 'claude-haiku-4-5-20251001'],
    ['haiku', 'claude-3-5-haiku-20241022'],
    ['sonnet[1m]', 'claude-sonnet-5-6[1m]'],
    ['sonnet[1m]', 'claude-sonnet-5-6'],
    ['claude-opus-5-5[1m]', 'claude-opus-5-5'],
    ['opusplan', 'claude-sonnet-5-6'],
    ['default', 'claude-opus-5-5'],
  ])('accepts %s when %s ran', async (requested, ran) => {
    const claude = fakeClaude('claude-alias', streamJson('__SESSION__', { model: ran }));
    expect(resultOf(await run(claude, requested)).isError).toBeUndefined();
  });

  test.each([
    ['sonnet', 'claude-haiku-4-5'],
    ['opus[1m]', 'claude-sonnet-5-6'],
    ['claude-opus-5-5[1m]', 'claude-opus-4-1'],
  ])('refuses %s when %s ran', async (requested, ran) => {
    const claude = fakeClaude('claude-wrong-family', streamJson('__SESSION__', { model: ran }));
    expectFailure(await run(claude, requested), 'misconfigured');
  });

  test.each(['AUTHOR_EXIT_NONZERO', 'AUTHOR_TURN_EXIT_STALLED'])(
    'supervisor status %s fails a turn that has a result, and is not retried',
    async status => {
      const claude = fakeClaude('claude-nonzero');
      const chunks = await collect(
        new ClaudeCliProvider().sendQuery(
          'hi',
          tmpRoot,
          undefined,
          jailed(fakeSupervisor(`sup-${status}`, status), claude)
        )
      );
      expect(expectFailure(chunks, 'unknown').evidence).toContain(status);
    }
  );
});

describe('ClaudeCliProvider: budgets hold', () => {
  const callLine = (id: string): string =>
    JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: id } }] },
    });
  const calls = (prefix: string, count: number): string =>
    Array.from({ length: count }, (_, index) => callLine(`${prefix}${index}`)).join('\n');

  /** A jailed CLI that writes `main` and `subagent` transcripts and prints `final`. */
  function transcribingClaude(
    name: string,
    parts: { main?: string; subagent?: string; final?: string; sleep?: number }
  ): string {
    for (const part of ['main', 'subagent'] as const) {
      writeFileSync(join(tmpRoot, `${name}.${part}`), parts[part] ? `${parts[part]}\n` : '');
    }
    writeFileSync(join(tmpRoot, `${name}.final`), `${parts.final ?? streamJson('__SESSION__')}\n`);
    return exe(
      name,
      '#!/bin/sh\n' +
        'session=""\n' +
        'while [ "$#" -gt 0 ]; do\n' +
        '  case "$1" in --session-id|--resume) shift; session="$1" ;; esac\n' +
        '  shift\n' +
        'done\n' +
        'dir="$HOME/.claude/projects/-repo"\n' +
        'mkdir -p "$dir/$session/subagents"\n' +
        `cat "${tmpRoot}/${name}.main" >> "$dir/$session.jsonl"\n` +
        `cat "${tmpRoot}/${name}.subagent" >> "$dir/$session/subagents/agent-1.jsonl"\n` +
        `sleep ${parts.sleep ?? 0}\n` +
        `sed "s/__SESSION__/$session/g" "${tmpRoot}/${name}.final"\n`
    );
  }

  const run = (claude: string, sandbox: Record<string, unknown>) =>
    collect(
      new ClaudeCliProvider().sendQuery(
        'hi',
        tmpRoot,
        undefined,
        jailed(exe('sup-budgets', HOME_SUPERVISOR), claude, sandbox)
      )
    );
  const limit = (count: number) => ({ budget: { max_tool_calls: count } });

  test('counts the tool calls of subagents', async () => {
    const claude = transcribingClaude('claude-subagent', {
      main: callLine('main'),
      subagent: calls('sub', 50),
      sleep: 30,
    });
    const failure = expectFailure(await run(claude, limit(3)), 'budget_exceeded');
    expect(failure.evidence).toMatch(/max_tool_calls/);
  }, 20_000);

  test('counts tool calls first seen in the final stream', async () => {
    const claude = transcribingClaude('claude-final-calls', {
      main: callLine('tu1'),
      final: `${calls('late', 5)}\n${streamJson('__SESSION__')}`,
    });
    expectFailure(await run(claude, limit(3)), 'budget_exceeded');
    const within = await run(claude, limit(6));
    expect(within.filter(chunk => chunk.type === 'tool_call')).toHaveLength(6);
    expect(resultOf(within).isError).toBeUndefined();
  });

  test('enforces the budget when the final stream is the only record', async () => {
    const claude = fakeClaude('claude-replay-budget');
    expectFailure(await run(claude, limit(0)), 'budget_exceeded');
  });

  test('maxTurnSeconds ends a turn that never ends, whatever the budget says', async () => {
    const claude = exe('claude-hangs', '#!/bin/sh\nexec sleep 30\n');
    const started = Date.now();
    const chunks = await collect(
      new ClaudeCliProvider().sendQuery('hi', tmpRoot, undefined, {
        assistantConfig: {
          auth: 'subscription',
          allowUnjailed: true,
          supervisorPaths: [tmpRoot],
          claudeBinaryPath: claude,
          maxTurnSeconds: 1,
        },
      })
    );
    expect(expectFailure(chunks, 'budget_exceeded').evidence).toMatch(/maxTurnSeconds/);
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 20_000);
});

describe('ClaudeCliProvider: record of the confinement', () => {
  test.each(['ok', 'BROKER_FAILED'])(
    'records the supervisor status %s beside the transcript, without stdout',
    async status => {
      const artifacts = join(tmpRoot, `record-${status}`);
      const options = jailed(
        fakeSupervisor(`sup-record-${status}`, status),
        fakeClaude('claude-record')
      );
      options.env = { ARTIFACTS_DIR: artifacts };
      await collect(new ClaudeCliProvider().sendQuery('hi', tmpRoot, undefined, options));
      const [session] = readdirSync(join(artifacts, 'provider-sessions'));
      const record = readFileSync(
        join(artifacts, 'provider-sessions', session as string, 'supervisor.json'),
        'utf8'
      );
      expect(JSON.parse(record)).toEqual({ status, returncode: 0, stderr: '' });
    }
  );
});
