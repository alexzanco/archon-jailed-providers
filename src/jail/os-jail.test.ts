import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';

import { TurnFailure } from './failure';
import { userHome } from './home';
import {
  buildSupervisedCommand,
  claimSessionFolder,
  createSessionFolder,
  expandTilde,
  openSessionFolder,
  providerSessionsRoot,
  pruneExpiredSessionFolders,
  resolveExecutable,
  resolveSessionsRoot,
  resolveSupervisorPath,
  sessionMarkerPath,
  writeSessionMarker,
} from './os-jail';

const tmpRoot = mkdtempSync(join(tmpdir(), 'archon-os-jail-test-'));
const sessionsDir = join(tmpRoot, 'provider-sessions');
const previousSessionsDir = process.env.ARCHON_PROVIDER_SESSIONS_DIR;
process.env.ARCHON_PROVIDER_SESSIONS_DIR = sessionsDir;

afterAll(() => {
  if (previousSessionsDir === undefined) delete process.env.ARCHON_PROVIDER_SESSIONS_DIR;
  else process.env.ARCHON_PROVIDER_SESSIONS_DIR = previousSessionsDir;
  rmSync(tmpRoot, { recursive: true, force: true });
});

const SESSION = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';

function writeExecutable(name: string): string {
  const path = join(tmpRoot, name);
  writeFileSync(path, '#!/bin/sh\nexit 0\n');
  chmodSync(path, 0o755);
  return path;
}

function withEnv<T>(values: Record<string, string | undefined>, run: () => T): T {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  const apply = (entries: Record<string, string | undefined>): void => {
    for (const [key, value] of Object.entries(entries)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  apply(values);
  try {
    return run();
  } finally {
    apply(previous);
  }
}

function withPath<T>(path: string, run: () => T): T {
  const previous = process.env.PATH;
  process.env.PATH = path;
  try {
    return run();
  } finally {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  }
}

describe('resolveExecutable', () => {
  test('accepts an existing explicit path and rejects a missing one', () => {
    const bin = writeExecutable('explicit-sup');
    expect(resolveExecutable(bin)).toBe(bin);
    expect(resolveExecutable(join(tmpRoot, 'missing-sup'))).toBeUndefined();
  });

  test('looks a bare name up on PATH', () => {
    const bin = writeExecutable('on-path-sup');
    expect(withPath(`/nonexistent:${tmpRoot}`, () => resolveExecutable('on-path-sup'))).toBe(bin);
    expect(withPath('/nonexistent', () => resolveExecutable('on-path-sup'))).toBeUndefined();
  });

  test('takes an explicit search path and expands a leading tilde', () => {
    const bin = writeExecutable('search-path-sup');
    expect(resolveExecutable('search-path-sup', tmpRoot)).toBe(bin);
    expect(resolveExecutable('search-path-sup', '/nonexistent')).toBeUndefined();
    expect(expandTilde('~/x')).toBe(join(userHome(), 'x'));
    expect(expandTilde('/abs/~/x')).toBe('/abs/~/x');
  });
});

describe('resolveSupervisorPath', () => {
  test('fails closed, misconfigured, when the supervisor cannot be found', () => {
    let thrown: unknown;
    try {
      withPath('/nonexistent', () =>
        resolveSupervisorPath({ policyPath: '/p', supervisorBin: 'absent', failClosed: true })
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(TurnFailure);
    expect((thrown as TurnFailure).failureClass).toBe('misconfigured');
    expect((thrown as TurnFailure).evidence).toMatch(/supervisor binary absent is unavailable/);
  });

  test('returns undefined when the spec is not fail-closed', () => {
    expect(
      withPath('/nonexistent', () =>
        resolveSupervisorPath({ policyPath: '/p', supervisorBin: 'absent', failClosed: false })
      )
    ).toBeUndefined();
  });
});

describe('buildSupervisedCommand', () => {
  test('follows the supervisor contract order', () => {
    expect(
      buildSupervisedCommand({
        supervisorPath: '/bin/sup',
        policyPath: '/p.json',
        captureRoot: '/c',
        reuseCaptureRoot: true,
        extraArgs: ['--pass-env', 'TOKEN'],
        binary: '/bin/cli',
        args: ['--print', 'hi'],
      })
    ).toEqual({
      command: '/bin/sup',
      args: [
        'run',
        '--policy',
        '/p.json',
        '--capture-root',
        '/c',
        '--reuse-capture-root',
        '--pass-env',
        'TOKEN',
        '--',
        '/bin/cli',
        '--print',
        'hi',
      ],
    });
  });

  test('omits --reuse-capture-root on a fresh capture', () => {
    const { args } = buildSupervisedCommand({
      supervisorPath: '/bin/sup',
      policyPath: '/p.json',
      captureRoot: '/c',
      reuseCaptureRoot: false,
      extraArgs: [],
      binary: '/bin/cli',
      args: [],
    });
    expect(args).toEqual(['run', '--policy', '/p.json', '--capture-root', '/c', '--', '/bin/cli']);
  });
});

describe('session folders', () => {
  test('roots under ARCHON_PROVIDER_SESSIONS_DIR when set', () => {
    expect(resolveSessionsRoot()).toBe(sessionsDir);
    expect(providerSessionsRoot('demo')).toBe(join(sessionsDir, 'demo'));
    expect(statSync(sessionsDir).mode & 0o777).toBe(0o700);
    expect(statSync(join(sessionsDir, 'demo')).mode & 0o777).toBe(0o700);
  });

  test('defaults to $XDG_RUNTIME_DIR when it is an existing absolute directory', () => {
    const runtimeDir = join(tmpRoot, 'runtime');
    mkdirSync(runtimeDir, { mode: 0o700 });
    withEnv({ ARCHON_PROVIDER_SESSIONS_DIR: undefined, XDG_RUNTIME_DIR: runtimeDir }, () => {
      const expected = join(runtimeDir, 'archon-provider-sessions');
      expect(resolveSessionsRoot()).toBe(expected);
      expect(providerSessionsRoot('demo')).toBe(join(expected, 'demo'));
      expect(statSync(expected).mode & 0o777).toBe(0o700);
    });
  });

  test('falls back to a per-user folder in the temp dir', () => {
    const tempDir = join(tmpRoot, 'tmp');
    mkdirSync(tempDir, { mode: 0o700 });
    const expected = join(tempDir, `archon-provider-sessions-${process.getuid?.()}`);
    for (const runtimeDir of [undefined, '', 'relative/run', join(tmpRoot, 'missing-run')]) {
      withEnv(
        { ARCHON_PROVIDER_SESSIONS_DIR: undefined, XDG_RUNTIME_DIR: runtimeDir, TMPDIR: tempDir },
        () => expect(resolveSessionsRoot()).toBe(expected)
      );
    }
    withEnv(
      { ARCHON_PROVIDER_SESSIONS_DIR: undefined, XDG_RUNTIME_DIR: undefined, TMPDIR: tempDir },
      () => {
        expect(providerSessionsRoot('demo')).toBe(join(expected, 'demo'));
        expect(statSync(expected).mode & 0o777).toBe(0o700);
      }
    );
  });

  test('refuses a symlinked, non-directory or group/other-accessible root', () => {
    const real = join(tmpRoot, 'real-root');
    mkdirSync(real, { mode: 0o700 });
    const link = join(tmpRoot, 'linked-root');
    symlinkSync(real, link);
    const file = join(tmpRoot, 'file-root');
    writeFileSync(file, '');
    const open = join(tmpRoot, 'open-root');
    mkdirSync(open);
    chmodSync(open, 0o755);
    const cases: [string, RegExp][] = [
      [link, /is a symlink/],
      [file, /is not a directory/],
      [open, /has mode 755; expected no group\/other access/],
    ];
    for (const [root, message] of cases) {
      withEnv({ ARCHON_PROVIDER_SESSIONS_DIR: root }, () => {
        expect(() => providerSessionsRoot('demo')).toThrow(message);
        expect(() => createSessionFolder('demo', SESSION)).toThrow(message);
      });
    }
    expect(existsSync(join(open, 'demo'))).toBe(false);
    // A root owned by another user is also refused; that needs a second uid and
    // is not exercised here.
  });

  test('creates a named folder and opens it by session id', () => {
    const directory = createSessionFolder('named', SESSION);
    expect(directory).toBe(join(sessionsDir, 'named', SESSION));
    expect(statSync(directory).mode & 0o777).toBe(0o700);
    mkdirSync(join(directory, 'author-home'));
    writeSessionMarker(directory, '/repo');
    expect(openSessionFolder('named', SESSION, '/repo', 'Demo session')).toBe(directory);
    expect(() => openSessionFolder('named', SESSION, '/other', 'Demo session')).toThrow(
      'Demo session 0a1b2c3d belongs to a different working directory'
    );
  });

  test('refuses a missing, unmarked, HOME-less or malformed session', () => {
    expect(() => openSessionFolder('refuse', SESSION, '/repo', 'Demo session')).toThrow(
      /no retained capture root .* or has expired/
    );
    // Misconfigured, never sessionNotFound: a silent cold restart is the costly regression.
    try {
      openSessionFolder('refuse', SESSION, '/repo', 'Demo session');
    } catch (error) {
      expect((error as TurnFailure).failureClass).toBe('misconfigured');
      // Only the session preview, never the full id, reaches the operator.
      expect((error as TurnFailure).evidence).not.toContain(SESSION);
    }
    const directory = createSessionFolder('refuse', SESSION);
    expect(() => openSessionFolder('refuse', SESSION, '/repo', 'Demo session')).toThrow(
      /no retained capture root .* or has expired/
    );
    writeSessionMarker(directory, '/repo');
    expect(() => openSessionFolder('refuse', SESSION, '/repo', 'Demo session')).toThrow(
      /no reusable isolated HOME/
    );
    expect(() => openSessionFolder('refuse', '../escape', '/repo', 'Demo session')).toThrow(
      'Invalid Demo session ID: ../escape'
    );
  });

  test('renames a pending folder once the session id is known', () => {
    const pending = createSessionFolder('claim');
    expect(pending).toMatch(/\/claim\/\.pending-[^/]+$/);
    writeFileSync(join(pending, 'log'), 'x');
    const claimed = claimSessionFolder('claim', pending, SESSION);
    expect(claimed).toBe(join(sessionsDir, 'claim', SESSION));
    expect(existsSync(pending)).toBe(false);
    expect(existsSync(join(claimed as string, 'log'))).toBe(true);
  });

  test('reports a failed rename instead of throwing', () => {
    const pending = createSessionFolder('claim-fail');
    const occupied = createSessionFolder('claim-fail', SESSION);
    writeFileSync(join(occupied, 'taken'), '');
    expect(claimSessionFolder('claim-fail', pending, SESSION)).toBeUndefined();
    expect(claimSessionFolder('claim-fail', pending, 'not-a-uuid')).toBeUndefined();
    expect(existsSync(pending)).toBe(true);
  });

  test('prunes only expired folders below the provider root', () => {
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    const expired = createSessionFolder('prune', SESSION);
    writeSessionMarker(expired, '/repo');
    const fresh = createSessionFolder('prune');
    const sibling = createSessionFolder('prune-sibling', SESSION);
    const orphan = join(sessionsDir, 'prune', 'ffffffff-ffff-4fff-8fff-ffffffffffff.session.json');
    writeFileSync(orphan, '{}');
    const outside = join(tmpRoot, 'outside-root');
    mkdirSync(outside);
    for (const directory of [expired, sibling, outside]) utimesSync(directory, old, old);
    pruneExpiredSessionFolders('prune');
    expect(existsSync(expired)).toBe(false);
    expect(existsSync(sessionMarkerPath(expired))).toBe(false);
    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(sibling)).toBe(true);
    expect(existsSync(outside)).toBe(true);
  });

  test('keeps the marker outside the capture root the jailed CLI can write', () => {
    const directory = createSessionFolder('marker', SESSION);
    mkdirSync(join(directory, 'author-home'));
    // The CLI plants a symlink where the marker used to live, aimed at a host file.
    const victim = join(tmpRoot, 'victim.conf');
    writeFileSync(victim, 'IMPORTANT-HOST-DATA\n');
    symlinkSync(victim, join(directory, 'session.json'));
    writeSessionMarker(directory, '/repo');
    expect(readFileSync(victim, 'utf8')).toBe('IMPORTANT-HOST-DATA\n');
    expect(sessionMarkerPath(directory)).toBe(
      join(sessionsDir, 'marker', `${SESSION}.session.json`)
    );
    expect(JSON.parse(readFileSync(sessionMarkerPath(directory), 'utf8'))).toEqual({
      cwd: '/repo',
    });
    expect(statSync(sessionMarkerPath(directory)).mode & 0o777).toBe(0o600);
  });

  test('ignores a marker forged inside the capture root', () => {
    const directory = createSessionFolder('forged', SESSION);
    mkdirSync(join(directory, 'author-home'));
    writeFileSync(join(directory, 'session.json'), JSON.stringify({ cwd: '/repo' }));
    expect(() => openSessionFolder('forged', SESSION, '/repo', 'Demo session')).toThrow(
      /no retained capture root/
    );
  });
});
