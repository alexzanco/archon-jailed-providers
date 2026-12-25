/**
 * A prompt too long for one argument (Linux allows 128 KiB, in bytes) goes to the CLI on
 * stdin (REV2-R6-008).
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';
import { AgyProvider } from '../src/agy/provider';
import { ClaudeCliProvider } from '../src/claude-cli/provider';
import { collect, expectFailure, resultOf, writeExecutable } from '../src/testing/helpers';

const root = mkdtempSync(join(tmpdir(), 'archon-long-prompt-'));
const previous = process.env.ARCHON_PROVIDER_SESSIONS_DIR;
process.env.ARCHON_PROVIDER_SESSIONS_DIR = join(root, 'sessions');

afterAll(() => {
  if (previous === undefined) delete process.env.ARCHON_PROVIDER_SESSIONS_DIR;
  else process.env.ARCHON_PROVIDER_SESSIONS_DIR = previous;
  rmSync(root, { recursive: true, force: true });
});

const exe = (name: string, content: string): string => writeExecutable(root, name, content);
/** 300 KiB of three-byte characters. */
const LONG = '€'.repeat(100 * 1024);
/** Under 100 Ki characters, yet over 128 KiB in bytes. */
const WIDE = '€'.repeat(50 * 1024);

/** A CLI that saves its arguments and stdin, then answers. */
function claude(name: string): string {
  return exe(
    name,
    '#!/bin/sh\n' +
      `printf '%s\\n' "$@" > "${root}/${name}.args"\n` +
      `cat > "${root}/${name}.stdin"\n` +
      'while [ "$#" -gt 0 ]; do case "$1" in --session-id) shift; s="$1" ;; esac; shift; done\n' +
      'printf \'{"type":"result","is_error":false,"result":"done","session_id":"%s"}\\n\' "$s"\n'
  );
}

/** A supervisor with `--stdin-file`; it records the file's mode and path. */
function supervisor(name: string): string {
  return exe(
    name,
    `#!/usr/bin/env python3
import os, stat, subprocess, sys
args = sys.argv[1:]
if args == ["run", "--help"]:
    print("usage: run [--policy POLICY] [--stdin-file PATH] ...")
    sys.exit(0)
split = args.index("--")
stdin = subprocess.DEVNULL
if "--stdin-file" in args[:split]:
    path = args[args.index("--stdin-file") + 1]
    open("${root}/${name}.stdin-file", "w").write("%s %o" % (path, stat.S_IMODE(os.stat(path).st_mode)))
    stdin = open(path, "rb")
sys.exit(subprocess.run(args[split + 1:], stdin=stdin).returncode)
`
  );
}

function jail(supervisorBin: string) {
  const policy = join(root, 'policy.json');
  writeFileSync(policy, '{}');
  return { sandbox: { os: 'bwrap', policy_path: policy, supervisor_bin: supervisorBin } };
}

const auth = { env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-test' } };

describe('long prompts', () => {
  test.each([
    ['multi-byte, 300 KiB', LONG],
    ['multi-byte, fewer characters than bytes', WIDE],
  ])('claude-cli jailed: %s goes through --stdin-file', async (_, prompt) => {
    const chunks = await collect(
      new ClaudeCliProvider().sendQuery(prompt, root, undefined, {
        ...auth,
        assistantConfig: {
          auth: 'subscription',
          supervisorPaths: [root],
          claudeBinaryPath: claude('claude-long'),
        },
        nodeConfig: jail(supervisor('sup-long')),
      })
    );
    expect(resultOf(chunks).isError).toBeUndefined();
    expect(readFileSync(join(root, 'claude-long.stdin'), 'utf8')).toBe(prompt);
    expect(readFileSync(join(root, 'claude-long.args'), 'utf8')).not.toContain('€');
    const [path, mode] = readFileSync(join(root, 'sup-long.stdin-file'), 'utf8').split(' ');
    expect(mode).toBe('600');
    expect(existsSync(path as string)).toBe(false);
  });

  test('claude-cli jailed: a supervisor without --stdin-file is misconfigured', async () => {
    const old = exe('sup-old', '#!/bin/sh\necho "usage: run [--policy POLICY]"\nexit 0\n');
    const chunks = await collect(
      new ClaudeCliProvider().sendQuery(LONG, root, undefined, {
        ...auth,
        assistantConfig: {
          auth: 'subscription',
          supervisorPaths: [root],
          claudeBinaryPath: claude('claude-old'),
        },
        nodeConfig: jail(old),
      })
    );
    const { evidence } = expectFailure(chunks, 'misconfigured');
    expect(evidence).toContain('307200 bytes');
    expect(evidence).toContain('0.11.0');
    expect(existsSync(join(root, 'claude-old.args'))).toBe(false);
  });

  test('claude-cli unjailed: the prompt goes to stdin', async () => {
    const chunks = await collect(
      new ClaudeCliProvider().sendQuery(LONG, root, undefined, {
        ...auth,
        assistantConfig: {
          auth: 'subscription',
          supervisorPaths: [root],
          claudeBinaryPath: claude('claude-open'),
          allowUnjailed: true,
        },
      })
    );
    expect(resultOf(chunks).isError).toBeUndefined();
    expect(readFileSync(join(root, 'claude-open.stdin'), 'utf8')).toBe(LONG);
  });

  test('agy fails with the limit, before starting the CLI', async () => {
    const agy = exe('agy-long', `#!/bin/sh\ntouch "${root}/agy-started"\n`);
    const chunks = await collect(
      new AgyProvider().sendQuery(WIDE, root, undefined, {
        assistantConfig: { agyBinaryPath: agy, allowUnjailed: true },
      })
    );
    const { evidence } = expectFailure(chunks, 'misconfigured');
    expect(evidence).toContain('153600 bytes');
    expect(evidence).toContain('131071');
    expect(existsSync(join(root, 'agy-started'))).toBe(false);
  });
});
