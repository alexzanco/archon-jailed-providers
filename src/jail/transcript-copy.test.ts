import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';
import { copyTranscripts, transcriptCopyTarget } from './transcript-copy';

const tmpRoot = mkdtempSync(join(tmpdir(), 'archon-transcript-copy-'));
const sessionsDir = join(tmpRoot, 'sessions');
const previous = process.env.ARCHON_PROVIDER_SESSIONS_DIR;
process.env.ARCHON_PROVIDER_SESSIONS_DIR = sessionsDir;
afterAll(() => {
  if (previous === undefined) delete process.env.ARCHON_PROVIDER_SESSIONS_DIR;
  else process.env.ARCHON_PROVIDER_SESSIONS_DIR = previous;
  rmSync(tmpRoot, { recursive: true, force: true });
});

const SESSION = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';

describe('transcriptCopyTarget', () => {
  test('prefers ARTIFACTS_DIR', () => {
    expect(transcriptCopyTarget(SESSION, { ARTIFACTS_DIR: '/a', WORKFLOW_ID: 'r1' })).toBe(
      `/a/provider-sessions/${SESSION}`
    );
  });

  test('falls back to the sessions root keyed by the run id', () => {
    expect(transcriptCopyTarget(SESSION, { WORKFLOW_ID: 'r1' })).toBe(
      join(sessionsDir, 'runs', 'r1', SESSION)
    );
  });

  test('has no target outside a run, or for unsafe ids', () => {
    expect(transcriptCopyTarget(SESSION, {})).toBeUndefined();
    expect(transcriptCopyTarget(SESSION, { WORKFLOW_ID: '../x' })).toBeUndefined();
    expect(transcriptCopyTarget(SESSION, { WORKFLOW_ID: '..' })).toBeUndefined();
    expect(transcriptCopyTarget('../escape', { ARTIFACTS_DIR: '/a' })).toBeUndefined();
  });
});

describe('copyTranscripts', () => {
  test('copies only the named regular files, privately', () => {
    const source = join(tmpRoot, 'capture');
    mkdirSync(join(source, 'author-home'), { recursive: true });
    writeFileSync(join(source, 'transcript.jsonl'), '{"a":1}\n');
    writeFileSync(join(source, 'author-home', 'token'), 'secret');
    const target = join(tmpRoot, 'out');
    const written = copyTranscripts(target, [
      { source: join(source, 'transcript.jsonl') },
      { source: join(source, 'transcript.jsonl'), name: 'nested/t.jsonl' },
      { source: join(source, 'missing.jsonl') },
    ]);
    expect(written).toEqual([join(target, 'transcript.jsonl'), join(target, 'nested/t.jsonl')]);
    expect(readFileSync(join(target, 'nested/t.jsonl'), 'utf8')).toBe('{"a":1}\n');
    expect(statSync(join(target, 'transcript.jsonl')).mode & 0o777).toBe(0o600);
  });

  test('skips a missing file without creating the target', () => {
    const target = join(tmpRoot, 'never');
    expect(copyTranscripts(target, [{ source: join(tmpRoot, 'nope.jsonl') }])).toEqual([]);
    expect(existsSync(target)).toBe(false);
  });

  test('refuses a name that escapes the target', () => {
    const file = join(tmpRoot, 'f.jsonl');
    writeFileSync(file, 'x');
    expect(() => copyTranscripts(join(tmpRoot, 'out2'), [{ source: file, name: '../x' }])).toThrow(
      /unsafe name/
    );
  });
});

describe('copyTranscripts from a capture root the jailed CLI wrote', () => {
  // The CLI can leave anything below its capture root; the plugin copies from outside the jail.
  function captureWith(name: string): { root: string; logs: string; hostFile: string } {
    const base = join(tmpRoot, name);
    const root = join(base, 'capture');
    const logs = join(root, 'author-home', 'logs');
    mkdirSync(logs, { recursive: true });
    const hostFile = join(base, 'host-secret');
    writeFileSync(hostFile, 'HOST-ONLY');
    writeFileSync(join(root, 'author-home', 'token'), 'SEEDED-TOKEN');
    return { root, logs, hostFile };
  }

  test('refuses a transcript symlinked to a host file', () => {
    const { root, logs, hostFile } = captureWith('symlink-out');
    symlinkSync(hostFile, join(logs, 't.jsonl'));
    const target = join(tmpRoot, 'symlink-out', 'artifacts');
    expect(() => copyTranscripts(target, [{ source: join(logs, 't.jsonl') }], root)).toThrow(
      /symlink/
    );
    expect(existsSync(join(target, 't.jsonl'))).toBe(false);
  });

  test('refuses a transcript symlinked to the seeded token inside the capture root', () => {
    const { root, logs } = captureWith('symlink-token');
    symlinkSync('../token', join(logs, 't.jsonl'));
    const target = join(tmpRoot, 'symlink-token', 'artifacts');
    expect(() => copyTranscripts(target, [{ source: join(logs, 't.jsonl') }], root)).toThrow(
      /symlink/
    );
    expect(existsSync(join(target, 't.jsonl'))).toBe(false);
  });

  test('refuses a transcript below a symlinked directory that leaves the capture root', () => {
    const { root, hostFile } = captureWith('symlink-dir');
    symlinkSync(join(hostFile, '..'), join(root, 'author-home', 'escape'));
    const source = join(root, 'author-home', 'escape', 'host-secret');
    expect(() => copyTranscripts(join(tmpRoot, 'symlink-dir', 'a'), [{ source }], root)).toThrow(
      /outside/
    );
  });

  test('refuses a FIFO or a directory without blocking', () => {
    const { root, logs } = captureWith('fifo');
    expect(spawnSync('mkfifo', [join(logs, 'fifo.jsonl')]).status).toBe(0);
    const target = join(tmpRoot, 'fifo', 'artifacts');
    expect(() => copyTranscripts(target, [{ source: join(logs, 'fifo.jsonl') }], root)).toThrow(
      /not a regular file/
    );
    expect(() => copyTranscripts(target, [{ source: logs }], root)).toThrow(/not a regular file/);
  });

  test('replaces a symlink planted at the destination instead of writing through it', () => {
    const { root, logs, hostFile } = captureWith('dest-link');
    writeFileSync(join(logs, 't.jsonl'), '{"ok":1}\n');
    const target = join(tmpRoot, 'dest-link', 'artifacts');
    mkdirSync(target, { recursive: true });
    symlinkSync(hostFile, join(target, 't.jsonl'));
    copyTranscripts(target, [{ source: join(logs, 't.jsonl') }], root);
    expect(readFileSync(hostFile, 'utf8')).toBe('HOST-ONLY');
    expect(readFileSync(join(target, 't.jsonl'), 'utf8')).toBe('{"ok":1}\n');
    expect(statSync(join(target, 't.jsonl')).mode & 0o777).toBe(0o600);
  });

  test('refuses a destination folder that is a symlink', () => {
    const { root, logs, hostFile } = captureWith('dest-dir-link');
    writeFileSync(join(logs, 't.jsonl'), 'x');
    const target = join(tmpRoot, 'dest-dir-link', 'artifacts');
    mkdirSync(target, { recursive: true });
    symlinkSync(join(hostFile, '..'), join(target, 'nested'));
    expect(() =>
      copyTranscripts(target, [{ source: join(logs, 't.jsonl'), name: 'nested/t.jsonl' }], root)
    ).toThrow(/outside/);
  });
});
