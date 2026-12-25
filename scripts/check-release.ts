/**
 * The checks of a release, run by `.github/workflows/release.yml`.
 *
 *   bun scripts/check-release.ts versions [--tag v1.0.0] [--notes notes.md]
 *   bun scripts/check-release.ts assets <folder>
 *
 * `versions`: the tag is `vX.Y.Z` or `vX.Y.Z-rc.N` and names the version in package.json
 * and `src/version.ts`, which is the version both plugins report to Archon (their
 * `archon-plugin.json` carries none). CHANGELOG.md must have a section for it, which
 * becomes the release notes. Without `--tag` (a dry run) the repository is checked against
 * its own version.
 *
 * `assets`: the folder holds exactly the files of a release, and checksums.txt lists each.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { PLUGIN_VERSION } from '../src/version';
import { PLUGINS, releaseAsset } from './build';
import { NOTICES_FILE } from './notices';

const ROOT = join(import.meta.dir, '..');
const TAG = /^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(-rc\.[1-9]\d*)?)$/;

/** Every file of a release. */
export const RELEASE_FILES: readonly string[] = [
  ...PLUGINS.flatMap(plugin =>
    ['bun-linux-x64', 'bun-linux-arm64'].map(target =>
      releaseAsset(`archon-provider-${plugin.id}`, target)
    )
  ),
  'checksums.txt',
  NOTICES_FILE,
];

export function checkTag(tag: string): { version: string; prerelease: boolean } {
  const match = TAG.exec(tag);
  if (!match?.[1]) throw new Error(`not a release tag (vX.Y.Z or vX.Y.Z-rc.N): ${tag}`);
  return { version: match[1], prerelease: match[2] !== undefined };
}

export function checkVersions(
  version: string,
  found: { packageVersion: string; pluginVersion: string }
): void {
  if (found.packageVersion !== version) {
    throw new Error(`package.json says ${found.packageVersion}, the release is ${version}`);
  }
  if (found.pluginVersion !== version) {
    throw new Error(`src/version.ts says ${found.pluginVersion}, the release is ${version}`);
  }
}

/** The body of the `## <version>` section of the changelog. */
export function releaseNotes(changelog: string, version: string): string {
  const lines = changelog.split('\n');
  const start = lines.indexOf(`## ${version}`);
  if (start === -1) throw new Error(`CHANGELOG.md has no "## ${version}" section`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex(line => line.startsWith('## '));
  const body = rest
    .slice(0, end === -1 ? undefined : end)
    .join('\n')
    .trim();
  if (!body) throw new Error(`the "## ${version}" section of CHANGELOG.md is empty`);
  return `${body}\n`;
}

export function checkAssets(folder: string): void {
  const present = readdirSync(folder).sort();
  const expected = [...RELEASE_FILES].sort();
  if (present.join() !== expected.join()) {
    throw new Error(
      `${folder} holds ${present.join(', ')}; a release holds ${expected.join(', ')}`
    );
  }
  const sums = expected
    .filter(name => name !== 'checksums.txt')
    .map(name => {
      const digest = createHash('sha256')
        .update(readFileSync(join(folder, name)))
        .digest('hex');
      return `${digest}  ${name}`;
    });
  const listed = readFileSync(join(folder, 'checksums.txt'), 'utf8').trim().split('\n');
  if (listed.sort().join() !== sums.sort().join()) {
    throw new Error('checksums.txt does not match the files next to it');
  }
}

function argument(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

function main(argv: readonly string[]): void {
  const [command] = argv;
  if (command === 'assets' && argv[1]) {
    checkAssets(argv[1]);
    process.stdout.write(`${argv[1]}: ${RELEASE_FILES.length} release files, checksums match\n`);
    return;
  }
  if (command !== 'versions') throw new Error('usage: check-release.ts versions|assets <folder>');
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string };
  const tag = argument(argv, '--tag') ?? `v${pkg.version}`;
  const { version, prerelease } = checkTag(tag);
  checkVersions(version, { packageVersion: pkg.version, pluginVersion: PLUGIN_VERSION });
  const notes = releaseNotes(readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8'), version);
  const notesFile = argument(argv, '--notes');
  if (notesFile) writeFileSync(notesFile, notes);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `prerelease=${String(prerelease)}\n`);
  }
  process.stdout.write(`${tag}: versions agree, prerelease ${String(prerelease)}\n`);
}

if (import.meta.main) main(process.argv.slice(2));
