/**
 * Compile each provider plugin into one self-contained executable per target, named as
 * Archon's installer requests it (`<executable>-<os>-<arch>`), and write `checksums.txt`
 * in `sha256sum` format next to them.
 *
 *   bun scripts/build.ts                 # linux-x64 (the host target)
 *   bun scripts/build.ts --all           # also linux-arm64, darwin-x64, darwin-arm64
 *   bun scripts/build.ts --target bun-darwin-arm64
 *
 * Cross targets need Bun to download that target's runtime once.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');
const DIST = join(ROOT, 'dist');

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

function build(targets: readonly string[]): string[] {
  rmSync(DIST, { recursive: true, force: true });
  mkdirSync(DIST, { recursive: true });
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
          join(DIST, asset),
        ],
        { cwd: ROOT, stdout: 'inherit', stderr: 'inherit' }
      );
      if (result.exitCode !== 0) {
        throw new Error(`bun build failed for ${asset} (exit ${String(result.exitCode)})`);
      }
      assets.push(asset);
    }
  }
  const checksums = assets
    .sort()
    .map(asset => {
      const digest = createHash('sha256')
        .update(readFileSync(join(DIST, asset)))
        .digest('hex');
      return `${digest}  ${asset}\n`;
    })
    .join('');
  writeFileSync(join(DIST, 'checksums.txt'), checksums);
  return assets;
}

if (import.meta.main) {
  const assets = build(targetsFromArgs(process.argv.slice(2)));
  process.stdout.write(`${readFileSync(join(DIST, 'checksums.txt'), 'utf8')}`);
  process.stdout.write(`Built ${String(assets.length)} executables in dist/\n`);
}
