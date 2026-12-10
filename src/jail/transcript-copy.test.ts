import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
      { source: join(source, 'author-home') },
    ]);
    expect(written).toEqual([join(target, 'transcript.jsonl'), join(target, 'nested/t.jsonl')]);
    expect(readFileSync(join(target, 'nested/t.jsonl'), 'utf8')).toBe('{"a":1}\n');
    expect(statSync(join(target, 'transcript.jsonl')).mode & 0o777).toBe(0o600);
  });

  test('refuses a name that escapes the target', () => {
    const file = join(tmpRoot, 'f.jsonl');
    writeFileSync(file, 'x');
    expect(() => copyTranscripts(join(tmpRoot, 'out2'), [{ source: file, name: '../x' }])).toThrow(
      /unsafe name/
    );
  });
});
