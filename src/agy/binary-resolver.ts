/**
 * AGY CLI binary resolver. Resolution order:
 *  1. `AGY_BIN_PATH` in the turn env
 *  2. `assistants.agy.agyBinaryPath`
 *  3. `$ARCHON_HOME/vendor/agy/agy` (default `~/.archon`; user-placed, read only)
 *  4. Autodetect common install paths
 *  5. PATH lookup
 *  6. Fail `misconfigured` with install / login instructions
 */
import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import { join } from 'node:path';
import { misconfigured } from '../jail/failure';
import { userHome } from '../jail/home';
import { expandTilde, resolveExecutable } from '../jail/os-jail';

export type BinarySource = 'env' | 'config' | 'vendor' | 'autodetect' | 'path';

export function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveAgyBinaryPath(
  configBinaryPath: string | undefined,
  env: Readonly<Record<string, string | undefined>>
): { path: string; source: BinarySource } {
  const envPath = env.AGY_BIN_PATH;
  if (envPath) return { path: validateExecutable(envPath, 'AGY_BIN_PATH'), source: 'env' };
  if (configBinaryPath) {
    return {
      path: validateExecutable(configBinaryPath, 'assistants.agy.agyBinaryPath'),
      source: 'config',
    };
  }
  const archonHome = env.ARCHON_HOME ? expandTilde(env.ARCHON_HOME) : join(userHome(), '.archon');
  const vendored = join(archonHome, 'vendor', 'agy', 'agy');
  if (isExecutableFile(vendored)) return { path: vendored, source: 'vendor' };
  for (const probe of autodetectPaths()) {
    if (isExecutableFile(probe)) return { path: probe, source: 'autodetect' };
  }
  const fromPath = resolveExecutable('agy', env.PATH);
  if (fromPath && isExecutableFile(fromPath)) return { path: fromPath, source: 'path' };
  throw misconfigured(
    'AGY CLI binary not found. Install Google Antigravity CLI and run `agy` once to sign in, ' +
      'or set AGY_BIN_PATH, or configure assistants.agy.agyBinaryPath.'
  );
}

function validateExecutable(path: string, source: string): string {
  const expanded = expandTilde(path);
  if (!isExecutableFile(expanded)) {
    throw misconfigured(`${source} is set to "${path}" but it is not an executable file`);
  }
  return expanded;
}

function autodetectPaths(): string[] {
  const paths = [join(userHome(), '.local', 'bin', 'agy')];
  if (process.platform === 'darwin' && process.arch === 'arm64')
    paths.push('/opt/homebrew/bin/agy');
  paths.push('/usr/local/bin/agy');
  return paths;
}
