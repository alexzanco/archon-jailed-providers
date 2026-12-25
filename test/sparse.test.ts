/**
 * Files a jailed step can plant must not stall the plugin on the host (REV2-R6-005,
 * REV2-R6-007). The sparse files take no disk space; they live in a folder on disk next to
 * the repository, not in a RAM disk, and are removed afterwards.
 */
import {
  chmodSync,
  closeSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';
import type { ProviderChunk } from '@archon/provider-contract';
import { AgyProvider } from '../src/agy/provider';
import { ClaudeCliProvider } from '../src/claude-cli/provider';
import { HOME_SUPERVISOR, resultOf, writeExecutable } from '../src/testing/helpers';

const root = mkdtempSync(join(import.meta.dir, '..', '.sparse-test-'));
const previous = process.env.ARCHON_PROVIDER_SESSIONS_DIR;
process.env.ARCHON_PROVIDER_SESSIONS_DIR = join(root, 'sessions');

afterAll(() => {
  if (previous === undefined) delete process.env.ARCHON_PROVIDER_SESSIONS_DIR;
  else process.env.ARCHON_PROVIDER_SESSIONS_DIR = previous;
  rmSync(root, { recursive: true, force: true });
});

const exe = (name: string, content: string): string => writeExecutable(root, name, content);

function sparse(path: string, bytes: number): string {
  const fd = openSync(path, 'w');
  ftruncateSync(fd, bytes);
  closeSync(fd);
  return path;
}

/** The chunks of a turn and the longest silence between two of them. */
async function timed(
  turn: AsyncIterable<ProviderChunk>
): Promise<{ chunks: ProviderChunk[]; longestGap: number; total: number }> {
  const chunks: ProviderChunk[] = [];
  const started = Date.now();
  let last = started;
  let longestGap = 0;
  for await (const chunk of turn) {
    longestGap = Math.max(longestGap, Date.now() - last);
    last = Date.now();
    chunks.push(chunk);
  }
  return { chunks, longestGap, total: Date.now() - started };
}

const jailed = (supervisor: string) => {
  const policy = join(root, 'policy.json');
  writeFileSync(policy, '{}');
  return { sandbox: { os: 'bwrap', policy_path: policy, supervisor_bin: supervisor } };
};

describe('files planted in the jail', () => {
  test('sparse transcripts do not delay a heartbeat by more than a second', async () => {
    const planted = join(root, 'planted');
    mkdirSync(planted);
    sparse(join(planted, 'huge.jsonl'), 10 * 1024 ** 3);
    for (let index = 0; index < 8; index += 1) {
      sparse(join(planted, `junk${index}.jsonl`), 250 * 1024 ** 2);
    }
    const claude = exe(
      'claude-sparse',
      '#!/bin/sh\n' +
        'while [ "$#" -gt 0 ]; do\n' +
        '  case "$1" in --session-id) shift; session="$1" ;; esac\n' +
        '  shift\n' +
        'done\n' +
        'mkdir -p "$HOME/.claude/projects/p"\n' +
        // Moved in, so the files stay sparse.
        `mv "${planted}"/*.jsonl "$HOME/.claude/projects/p/"\n` +
        'echo \'{"type":"assistant","message":{"content":[{"type":"text","text":"live"}]}}\' ' +
        '>> "$HOME/.claude/projects/p/$session.jsonl"\n' +
        'sleep 4\n' +
        'printf \'{"type":"result","is_error":false,"result":"done","session_id":"%s"}\\n\' "$session"\n'
    );
    const run = await timed(
      new ClaudeCliProvider({ heartbeatMs: 200 }).sendQuery('go', root, undefined, {
        env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-test', ARTIFACTS_DIR: join(root, 'artifacts') },
        assistantConfig: {
          auth: 'subscription',
          supervisorPaths: [root],
          claudeBinaryPath: claude,
        },
        nodeConfig: jailed(exe('sup-sparse', HOME_SUPERVISOR)),
      })
    );
    expect(resultOf(run.chunks).isError).toBeUndefined();
    expect(run.chunks).toContainEqual({ type: 'agent_message_chunk', text: 'live' });
    expect(run.longestGap).toBeLessThan(1200);
    expect(run.total).toBeLessThan(9000);
  }, 60_000);

  test('a recursive view in place of the token table does not hang the turn', async () => {
    const view =
      'CREATE VIEW gen_metadata AS WITH RECURSIVE c(x) AS ' +
      '(SELECT 1 UNION ALL SELECT x+1 FROM c) SELECT x AS idx, zeroblob(1) AS data FROM c';
    const build = join(root, 'view.ts');
    writeFileSync(
      build,
      `import { Database } from 'bun:sqlite';
const database = new Database(process.argv[2], { create: true });
database.run(${JSON.stringify(view)});
database.close();
`
    );
    const conversation = 'c0ffee00-0e1d-4f02-baa6-061587e90cd4';
    const agy = exe(
      'agy-view',
      `#!/bin/sh
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--log-file" ]; then shift; log="$1"; fi
  shift
done
app="$HOME/.gemini/antigravity-cli"
mkdir -p "$app/conversations"
"${process.execPath}" "${build}" "$app/conversations/${conversation}.db"
printf 'CLI app data directory: %s\\nPrint mode: conversation=%s\\n' "$app" "${conversation}" > "$log"
printf reply
`
    );
    chmodSync(agy, 0o755);
    const run = await timed(
      new AgyProvider().sendQuery('go', root, undefined, {
        assistantConfig: { supervisorPaths: [root], agyBinaryPath: agy },
        nodeConfig: jailed(exe('sup-view', HOME_SUPERVISOR)),
      })
    );
    expect(resultOf(run.chunks).tokensUnknown).toBe(true);
    expect(run.total).toBeLessThan(9000);
  }, 20_000);
});
