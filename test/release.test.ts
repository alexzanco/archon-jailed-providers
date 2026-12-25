import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';
import {
  checkAssets,
  checkTag,
  checkVersions,
  releaseNotes,
  RELEASE_FILES,
} from '../scripts/check-release';
import { PLUGIN_VERSION } from '../src/version';

const ROOT = join(import.meta.dir, '..');
const changelog = '# Changelog\n\n## Unreleased\n\n## 1.0.0-rc.1\n\n- one\n\n## 0.5.0\n\n- old\n';

describe('the release checks', () => {
  test('a release tag is vX.Y.Z or vX.Y.Z-rc.N, and only -rc is a prerelease', () => {
    expect(checkTag('v1.0.0')).toEqual({ version: '1.0.0', prerelease: false });
    expect(checkTag('v1.0.0-rc.1')).toEqual({ version: '1.0.0-rc.1', prerelease: true });
    for (const tag of ['1.0.0', 'v1.0', 'v1.0.0-beta.1', 'v1.0.0-rc', 'v01.0.0', 'v1.0.0\n']) {
      expect(() => checkTag(tag)).toThrow();
    }
  });

  test('the tag, package.json and the version both plugins report must agree', () => {
    const agree = { packageVersion: '1.0.0', pluginVersion: '1.0.0' };
    expect(() => checkVersions('1.0.0', agree)).not.toThrow();
    expect(() => checkVersions('1.0.1', agree)).toThrow(/package\.json/);
    expect(() => checkVersions('1.0.0', { ...agree, pluginVersion: '0.9.0' })).toThrow(
      /src\/version\.ts/
    );
  });

  test('the release notes are the changelog section of the version', () => {
    expect(releaseNotes(changelog, '1.0.0-rc.1')).toBe('- one\n');
    expect(releaseNotes(changelog, '0.5.0')).toBe('- old\n');
    expect(() => releaseNotes(changelog, '1.0.0')).toThrow(/CHANGELOG/);
  });

  const dir = mkdtempSync(join(tmpdir(), 'archon-release-assets-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test('a release holds exactly its files, each listed in checksums.txt', () => {
    const listed = RELEASE_FILES.filter(name => name !== 'checksums.txt');
    for (const name of listed) writeFileSync(join(dir, name), name);
    const sums = listed
      .map(name => `${createHash('sha256').update(name).digest('hex')}  ${name}\n`)
      .join('');
    writeFileSync(join(dir, 'checksums.txt'), sums);
    expect(readdirSync(dir)).toHaveLength(6);
    expect(() => checkAssets(dir)).not.toThrow();

    writeFileSync(join(dir, 'extra'), 'x');
    expect(() => checkAssets(dir)).toThrow(/extra/);
    rmSync(join(dir, 'extra'));
    writeFileSync(join(dir, listed[0] as string), 'changed');
    expect(() => checkAssets(dir)).toThrow(/checksums\.txt/);
  });

  test('the repository is consistent for its own version', () => {
    expect(() =>
      releaseNotes(readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8'), PLUGIN_VERSION)
    ).not.toThrow();
  });
});

interface Job {
  needs?: string | string[];
  if?: string;
  permissions?: Record<string, string>;
  steps: { uses?: string; run?: string; with?: Record<string, unknown> }[];
}

describe('release.yml', () => {
  const load = () => {
    const source = readFileSync(join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
    return {
      source,
      workflow: Bun.YAML.parse(source) as {
        permissions: Record<string, string>;
        jobs: Record<string, Job>;
      },
    };
  };

  test('only the attest and publish jobs may write, and only on a tag', () => {
    const { jobs, permissions } = load().workflow;
    expect(permissions).toEqual({ contents: 'read' });
    expect(Object.keys(jobs)).toEqual(['build', 'attest', 'publish']);
    expect(jobs.build?.permissions).toEqual({ contents: 'read' });
    expect(jobs.attest?.permissions).toEqual({ 'id-token': 'write', attestations: 'write' });
    expect(jobs.publish?.permissions).toEqual({ contents: 'write' });
    for (const name of ['attest', 'publish']) {
      expect(jobs[name]?.if).toBe("github.event_name == 'push' && github.ref_type == 'tag'");
      // Neither runs repository code or installs a package.
      const uses = (jobs[name]?.steps ?? []).map(step => step.uses?.split('@')[0]);
      expect(uses).not.toContain('actions/checkout');
      expect(uses).not.toContain('oven-sh/setup-bun');
    }
    expect(jobs.publish?.needs).toEqual(['build', 'attest']);
  });

  test('no cache is restored or saved', () => {
    const { source, workflow } = load();
    expect(source).not.toContain('actions/cache');
    const bun = workflow.jobs.build?.steps.find(step => step.uses?.startsWith('oven-sh/setup-bun'));
    expect(bun?.with?.['no-cache']).toBe(true);
  });
});
