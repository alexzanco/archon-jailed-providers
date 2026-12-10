/**
 * Install the built plugins into an Archon home without a GitHub release, the way
 * `archon plugin install` would: the executable goes to `<ARCHON_HOME>/plugins/<executable>`
 * and a receipt to `<ARCHON_HOME>/plugins/installed/<id>/receipt.json`, carrying the
 * manifest, the file's sha256 and the descriptor the executable reports on `initialize`.
 *
 *   bun scripts/build.ts
 *   bun scripts/install-local.ts --archon-home /tmp/scratch/archon-home [--owner alexzanco]
 *
 * For testing before a release only: the receipt names the tag `local` and the current
 * commit. It refuses the default `~/.archon`; a real install should come from a release.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { connectProvider, type ProviderPluginDescriptor } from '@archon/provider-contract/plugin';
import { PLUGINS, releaseAsset } from './build';

const ROOT = join(import.meta.dir, '..');
const REPO = 'archon-jailed-providers';

function argument(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

function hostTarget(): string {
  const os = process.platform === 'darwin' ? 'darwin' : 'linux';
  return `bun-${os}-${process.arch === 'arm64' ? 'arm64' : 'x64'}`;
}

/** The descriptor the executable reports, exactly as the host reads it on every spawn. */
async function reportedDescriptor(executable: string): Promise<ProviderPluginDescriptor> {
  const child = spawn(executable, [], { stdio: ['pipe', 'pipe', 'inherit'], detached: true });
  const closed = new Promise<void>(done => child.once('close', () => done()));
  try {
    const provider = await connectProvider({
      readable: Readable.toWeb(child.stdout as Readable) as ReadableStream<Uint8Array>,
      writable: Writable.toWeb(child.stdin as Writable),
    });
    const { descriptor } = provider;
    await provider.close();
    return descriptor;
  } finally {
    try {
      if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
    await closed;
  }
}

async function main(argv: readonly string[]): Promise<void> {
  const home = argument(argv, '--archon-home');
  if (!home)
    throw new Error('usage: bun scripts/install-local.ts --archon-home <dir> [--owner <owner>]');
  const archonHome = resolve(home);
  if (archonHome === resolve(homedir(), '.archon')) {
    throw new Error('refusing to write into ~/.archon; install from a release instead');
  }
  const owner = argument(argv, '--owner') ?? 'alexzanco';
  const commit = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: ROOT })
    .stdout.toString()
    .trim();
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('not a git checkout with a commit');
  const pluginsDir = join(archonHome, 'plugins');
  mkdirSync(pluginsDir, { recursive: true });

  for (const plugin of PLUGINS) {
    const manifest = JSON.parse(readFileSync(join(ROOT, plugin.manifest), 'utf8')) as {
      executable: string;
    };
    const built = join(ROOT, 'dist', releaseAsset(manifest.executable, hostTarget()));
    const target = join(pluginsDir, manifest.executable);
    copyFileSync(built, target);
    chmodSync(target, 0o755);
    const sha256 = createHash('sha256').update(readFileSync(target)).digest('hex');
    const descriptor = await reportedDescriptor(target);
    const id = `${owner}/${REPO}/${plugin.manifest.replace(/\/archon-plugin\.json$/, '')}`;
    const receiptDir = join(pluginsDir, 'installed', ...id.split('/'));
    mkdirSync(receiptDir, { recursive: true });
    const receipt = {
      schemaVersion: 1,
      id,
      manifest,
      tag: 'local',
      commit,
      installedAt: new Date().toISOString(),
      files: [{ path: manifest.executable, sha256 }],
      descriptor,
    };
    writeFileSync(join(receiptDir, 'receipt.json'), `${JSON.stringify(receipt, null, 2)}\n`);
    process.stdout.write(
      `Installed ${id} (${descriptor.id} ${descriptor.version})\n  ${target}  sha256 ${sha256}\n`
    );
  }
}

if (import.meta.main) {
  await main(process.argv.slice(2));
  process.exit(0);
}
