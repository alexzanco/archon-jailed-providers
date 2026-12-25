/**
 * Compile each provider plugin into one self-contained executable per target, named as
 * Archon's installer requests it (`<executable>-<os>-<arch>`), and write `checksums.txt`
 * in `sha256sum` format next to them, with the third-party notices (see notices.ts).
 *
 *   bun scripts/build.ts                 # linux-x64 (the host target)
 *   bun scripts/build.ts --all           # also linux-arm64, darwin-x64, darwin-arm64
 *   bun scripts/build.ts --target bun-darwin-arm64
 *   bun scripts/build.ts --out /tmp/x    # another output folder than dist/
 *
 * Cross targets need Bun to download that target's runtime once.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { NOTICES_FILE, thirdPartyNotices } from './notices';

const ROOT = join(import.meta.dir, '..');
const DIST = join(ROOT, 'dist');

function outputFromArgs(argv: readonly string[]): string {
  const index = argv.indexOf('--out');
  if (index === -1) return DIST;
  const path = argv[index + 1];
  if (!path) throw new Error('--out needs a folder');
  return resolve(path);
}

export const PLUGINS = [
  { id: 'agy', entry: 'src/agy/main.ts', manifest: 'plugins/provider-agy/archon-plugin.json' },
  {
    id: 'claude-cli',
    entry: 'src/claude-cli/main.ts',
    manifest: 'plugins/provider-claude-cli/archon-plugin.json',
  },
] as const;

const DEFAULT_TARGETS = ['bun-linux-x64'];
const ALL_TARGETS = ['bun-linux-x64', 'bun-linux-arm64', 'bun-darwin-x64', 'bun-darwin-arm64'];

/** The release asset name for a Bun compile target, as Archon's `releaseAsset` builds it. */
export function releaseAsset(executable: string, bunTarget: string): string {
  const match = /^bun-(darwin|linux|windows)-(x64|arm64)$/.exec(bunTarget);
  if (!match) throw new Error(`Unsupported release target: ${bunTarget}`);
  return `${executable}-${match[1]}-${match[2]}${match[1] === 'windows' ? '.exe' : ''}`;
}

function targetsFromArgs(argv: readonly string[]): string[] {
  if (argv.includes('--all')) return ALL_TARGETS;
  const targets = argv.flatMap((arg, index) =>
    arg === '--target' && argv[index + 1] ? [argv[index + 1] as string] : []
  );
  return targets.length > 0 ? targets : DEFAULT_TARGETS;
}

function build(targets: readonly string[], out: string): string[] {
  // Before compiling, so a missing license text fails the build at once.
  const notices = thirdPartyNotices(ROOT);
  // Only dist/ is emptied: a folder named with --out may hold anything.
  if (out === DIST) rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const assets: string[] = [];
  for (const plugin of PLUGINS) {
    const manifest = JSON.parse(readFileSync(join(ROOT, plugin.manifest), 'utf8')) as {
      executable: string;
    };
    for (const target of targets) {
      const asset = releaseAsset(manifest.executable, target);
      const result = Bun.spawnSync(
        [
          process.execPath,
          'build',
          '--compile',
          '--no-compile-autoload-dotenv',
          '--no-compile-autoload-bunfig',
          `--target=${target}`,
          plugin.entry,
          '--outfile',
          join(out, asset),
        ],
        { cwd: ROOT, stdout: 'inherit', stderr: 'inherit' }
      );
      if (result.exitCode !== 0) {
        throw new Error(`bun build failed for ${asset} (exit ${String(result.exitCode)})`);
      }
      assets.push(asset);
    }
  }
  writeFileSync(join(out, NOTICES_FILE), notices);
  const checksums = [...assets, NOTICES_FILE]
    .sort()
    .map(asset => {
      const digest = createHash('sha256')
        .update(readFileSync(join(out, asset)))
        .digest('hex');
      return `${digest}  ${asset}\n`;
    })
    .join('');
  writeFileSync(join(out, 'checksums.txt'), checksums);
  return assets;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const out = outputFromArgs(argv);
  const assets = build(targetsFromArgs(argv), out);
  process.stdout.write(readFileSync(join(out, 'checksums.txt'), 'utf8'));
  process.stdout.write(`Built ${String(assets.length)} executables in ${out}\n`);
}
