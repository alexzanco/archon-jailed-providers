import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { PLUGINS, releaseAsset } from '../scripts/build';
import { PLUGIN_VERSION } from '../src/version';

const ROOT = join(import.meta.dir, '..');

/** Upstream `providerManifestSchema` (packages/plugin-manifest, 761b58892), strict here. */
const providerManifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  kind: z.literal('provider'),
  name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  description: z.string().min(1),
  compatibility: z.object({ archon: z.string() }).optional(),
  executable: z.string().regex(/^archon-provider-[a-z0-9]+(?:-[a-z0-9]+)*$/),
});

describe('plugin manifests', () => {
  for (const plugin of PLUGINS) {
    test(`${plugin.manifest} is a provider manifest for ${plugin.id}`, () => {
      const manifest = providerManifestSchema.parse(
        JSON.parse(readFileSync(join(ROOT, plugin.manifest), 'utf8'))
      );
      expect(manifest.name).toBe(`provider-${plugin.id}`);
      expect(plugin.manifest as string).toBe(`plugins/${manifest.name}/archon-plugin.json`);
      expect(manifest.executable).toBe(`archon-provider-${plugin.id}`);
      expect(manifest.compatibility?.archon).toBe('>=0.20.0');
    });
  }

  test('release assets are named as the installer requests them', () => {
    expect(releaseAsset('archon-provider-agy', 'bun-linux-x64')).toBe(
      'archon-provider-agy-linux-x64'
    );
    expect(releaseAsset('archon-provider-claude-cli', 'bun-darwin-arm64')).toBe(
      'archon-provider-claude-cli-darwin-arm64'
    );
    expect(() => releaseAsset('x', 'bun-linux-x64-baseline')).toThrow();
  });

  test('README disclaims affiliation and the changelog carries the upgrade note', () => {
    const read = (name: string): string =>
      readFileSync(join(ROOT, name), 'utf8').replace(/\s+/g, ' ');
    expect(read('README.md')).toContain(
      'not affiliated with or endorsed by Anthropic, Google or the Archon project'
    );
    const changelog = read('CHANGELOG.md');
    expect(changelog).toContain('~/.config/zai-core/');
    expect(changelog).toContain('Archon 0.20.0 or later');
  });

  test('package version and plugin version agree', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string };
    expect(pkg.version).toBe(PLUGIN_VERSION);
  });

  test('README pin and changelog name the version being released', () => {
    const read = (name: string): string => readFileSync(join(ROOT, name), 'utf8');
    expect(read('README.md')).toContain(`for example \`@v${PLUGIN_VERSION}\``);
    expect(read('CHANGELOG.md')).toContain(`## ${PLUGIN_VERSION}\n`);
  });
});

describe('repository files', () => {
  test('every action is pinned to a commit SHA', () => {
    const dir = join(ROOT, '.github', 'workflows');
    const uses = readdirSync(dir).flatMap(
      file => readFileSync(join(dir, file), 'utf8').match(/uses:.*/g) ?? []
    );
    expect(uses.length).toBeGreaterThan(0);
    for (const line of uses) expect(line).toMatch(/^uses: [\w./-]+@[0-9a-f]{40} # v\d/);
  });

  test('dependabot and the bug template exist', () => {
    expect(existsSync(join(ROOT, '.github', 'dependabot.yml'))).toBe(true);
    expect(existsSync(join(ROOT, '.github', 'ISSUE_TEMPLATE', 'bug_report.yml'))).toBe(true);
  });
});
