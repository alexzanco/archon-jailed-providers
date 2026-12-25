import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  type Stats,
  statSync,
  utimesSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, relative } from 'node:path';
import { sessionPreview } from '@archon/provider-contract';
import { writePrivateFile } from './capture-fs';
import { misconfigured } from './failure';
import { userHome } from './home';
import { pluginLog } from './log';

/**
 * OS-jail support shared by the plugins that run a CLI inside an external supervisor
 * (`agy`, `claude-cli`). A node opts in with
 *
 *   sandbox: { os: bwrap, policy_path, supervisor_bin }
 *
 * (parsed by `./sandbox.ts`).
 *
 * ## Supervisor contract
 *
 * The plugin does not build the jail itself. It runs the provider CLI through a
 * supervisor executable (`supervisor_bin`) that any jail implementation can provide;
 * today `zai-core-sandbox` implements it. The plugin invokes:
 *
 *   <supervisor> run --policy <policy_path> --capture-root <dir>
 *                    [--reuse-capture-root] <provider extras> -- <binary> <args...>
 *
 * - `--policy <path>`: the per-node policy file, passed through unread. The plugin never
 *   builds or inspects policies; whoever produced `policy_path` owns it.
 * - `--capture-root <dir>`: a private (0700) directory owned by the plugin's user. On a
 *   fresh run it is empty. The supervisor creates `<dir>/author-home/` and uses it as the
 *   CLI's `HOME`, and makes `<dir>` writable inside the jail at the same path, so files the
 *   CLI writes (log files, transcripts, its own session state) are readable by the plugin
 *   while the CLI runs and after it exits. The directory must sit under a runtime parent
 *   the supervisor allows (`zai-core-sandbox` accepts only /tmp and `$XDG_RUNTIME_DIR`), which
 *   is why the default sessions root lives there.
 * - `--reuse-capture-root`: resume a session. The directory is not empty; the supervisor
 *   must reuse the existing `author-home/` instead of refusing.
 * - Provider extras, before `--`:
 *     `--seed-file <src>:<dest>` (agy, fresh capture only): copy host file `<src>` to
 *       `author-home/<dest>` before starting the CLI.
 *     `--pass-env <NAME>` (claude-cli): forward host env var `NAME` into the jail by name.
 *       Nothing else from the plugin's environment is implied.
 *     `--stdin-file <path>` (claude-cli, a prompt over 100 KiB): give host file `<path>` to
 *       the CLI as stdin. `run --help` must name the option, or such a prompt is refused.
 * - Everything after `--` is the CLI command, run unchanged.
 * - The supervisor must stay in the plugin's process group (no `setsid`): the Archon host
 *   SIGKILLs the plugin's whole group after a turn settles, and a cancelled turn's
 *   supervisor must die with it.
 *
 * What the plugin expects back:
 * - Exit code 0 when the CLI ran and succeeded; any other code or a signal is a failed run.
 * - On stdout, either the CLI's own stdout, or one JSON object on its last line
 *   `{ "status": "ok" | <failure>, "returncode", "stdout": <CLI stdout>, "stderr" }`
 *   (`./supervisor-output.ts` unwraps it).
 * - `author-home/` under the capture root holds the CLI's state between turns, so a
 *   resumed turn sees the same conversation.
 *
 * ## Session folders
 *
 * The plugin runs one process per turn, so all session state lives on disk. Capture roots
 * live at `<sessions root>/<providerId>/<sessionId>`. The sessions root is the first of:
 *   1. `ARCHON_PROVIDER_SESSIONS_DIR`, when set;
 *   2. `$XDG_RUNTIME_DIR/archon-provider-sessions`, when `XDG_RUNTIME_DIR` is an absolute
 *      path to an existing directory;
 *   3. `<os.tmpdir()>/archon-provider-sessions-<uid>`.
 * The root is created 0700 and refused when it is a symlink, not a directory, owned by
 * another user, or open to group/other: in a shared /tmp anyone could otherwise
 * pre-create it.
 * A resume opens `<sessionId>` directly; nothing scans for it. Its marker,
 * `<sessionId>.session.json` (the working directory it belongs to), sits next to the
 * folder, never inside it: the folder is the capture root, which the jailed CLI can write.
 * A provider that only learns its session id during the run (agy) starts in a `.pending-*`
 * folder and renames it once the id is known. Folders untouched for longer than `ARCHON_PROVIDER_SESSION_RETENTION_MS`
 * (default 7 days) are pruned. Both runtime locations are usually tmpfs, so sessions do
 * not survive a reboot.
 */

export interface SupervisorSpec {
  /** A per-node policy file, passed to the supervisor unread. */
  policyPath: string;
  /** An explicit path or a bare command name looked up on PATH. */
  supervisorBin: string;
}

/** `~` or `~/...` to the user's home. */
export function expandTilde(path: string): string {
  if (path === '~') return userHome();
  if (path.startsWith('~/')) return join(userHome(), path.slice(2));
  return path;
}

/**
 * Resolve an executable: a path containing a slash must exist; a bare name is looked up
 * on `searchPath` (default: the plugin's PATH). Returns undefined when nothing is found.
 */
export function resolveExecutable(
  requested: string,
  searchPath: string | undefined = process.env.PATH
): string | undefined {
  if (requested.includes('/')) {
    const path = expandTilde(requested);
    return existsSync(path) ? path : undefined;
  }
  for (const dir of (searchPath ?? '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, requested);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/** The operator's say on which supervisors may build a jail (`assistants.<id>`). */
export interface SupervisorTrust {
  supervisorPaths?: string[];
  supervisorBin?: string;
}

/**
 * The supervisor to run for a jail, fully resolved, or a `misconfigured` failure.
 *
 * A node's YAML names its supervisor, and whatever that binary does is the confinement. So
 * the binary must be one the operator trusts: below a directory listed in
 * `assistants.<id>.supervisorPaths`, or the file `assistants.<id>.supervisorBin` names.
 * Symlinks are followed first, and the resolved path is what runs: a link inside a listed
 * directory cannot lead out of it.
 */
export function trustedSupervisorPath(
  providerId: string,
  requested: string,
  trust: SupervisorTrust,
  searchPath?: string
): string {
  const found = resolveExecutable(requested, searchPath);
  if (!found) {
    throw misconfigured(
      `supervisor binary ${requested} is unavailable; refusing to run a jailed node unconfined`
    );
  }
  const resolved = realpathSync(found);
  const directories = (trust.supervisorPaths ?? []).map(entry => {
    const path = expandTilde(entry);
    if (!isAbsolute(path)) {
      throw misconfigured(
        `assistants.${providerId}.supervisorPaths: ${entry} is not an absolute directory`
      );
    }
    return path;
  });
  if (directories.some(directory => isBelow(resolved, directory))) return resolved;
  // The configured supervisor is the operator's own choice. A bare name is looked up on the
  // plugin's own PATH, never on one the turn brought.
  const configured = trust.supervisorBin
    ? resolveExecutable(trust.supervisorBin, process.env.PATH)
    : undefined;
  if (configured && realPathOf(configured) === resolved) return resolved;
  throw misconfigured(
    `supervisor ${resolved} is not trusted: add its directory to ` +
      `assistants.${providerId}.supervisorPaths in Archon's config.yaml` +
      (resolved === found ? '.' : ` (${requested} leads there).`)
  );
}

function realPathOf(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

function isBelow(path: string, directory: string): boolean {
  const root = realPathOf(directory);
  if (!root) return false;
  const rel = relative(root, path);
  return rel !== '' && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel);
}

export interface SupervisedCommandInput {
  supervisorPath: string;
  policyPath: string;
  captureRoot: string;
  reuseCaptureRoot: boolean;
  /** Provider-specific supervisor flags, placed before `--`. */
  extraArgs: string[];
  binary: string;
  args: string[];
}

/** Build the supervisor command line described in the contract above. */
export function buildSupervisedCommand(input: SupervisedCommandInput): {
  command: string;
  args: string[];
} {
  return {
    command: input.supervisorPath,
    args: [
      'run',
      '--policy',
      input.policyPath,
      '--capture-root',
      input.captureRoot,
      ...(input.reuseCaptureRoot ? ['--reuse-capture-root'] : []),
      ...input.extraArgs,
      '--',
      input.binary,
      ...input.args,
    ],
  };
}

export const SESSIONS_DIR_ENV = 'ARCHON_PROVIDER_SESSIONS_DIR';
export const SESSION_RETENTION_ENV = 'ARCHON_PROVIDER_SESSION_RETENTION_MS';
const DEFAULT_SESSION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** Suffix of `<root>/<sessionId>.session.json`, the marker kept next to a session folder. */
const SESSION_MARKER_SUFFIX = '.session.json';
const PENDING_PREFIX = '.pending-';
/** Session ids name folders, so only plain UUIDs are accepted. */
export const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The sessions root, in the resolution order documented above. Not created. */
export function resolveSessionsRoot(): string {
  const configured = process.env[SESSIONS_DIR_ENV];
  if (configured) return expandTilde(configured);
  const runtimeDir = process.env.XDG_RUNTIME_DIR;
  if (runtimeDir && isAbsolute(runtimeDir) && isExistingDirectory(runtimeDir)) {
    return join(runtimeDir, 'archon-provider-sessions');
  }
  const uid = process.getuid?.();
  return join(
    tmpdir(),
    uid === undefined ? 'archon-provider-sessions' : `archon-provider-sessions-${uid}`
  );
}

/** `<sessions root>/<providerId>`, created private (0700) when missing. */
export function providerSessionsRoot(providerId: string): string {
  const base = resolveSessionsRoot();
  ensurePrivateRoot(base);
  const root = join(base, providerId);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  return root;
}

/**
 * Create the sessions root (0700) when it is missing. Refuse an existing one that another
 * user could read, replace or redirect: a symlink, a non-directory, someone else's
 * directory, or one with any group/other permission bits. Checked before anything is
 * created under it.
 */
function ensurePrivateRoot(directory: string): void {
  let stats = lstatIfPresent(directory);
  if (!stats) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    stats = lstatSync(directory);
  }
  const uid = process.getuid?.();
  let problem: string | undefined;
  if (stats.isSymbolicLink()) problem = 'is a symlink';
  else if (!stats.isDirectory()) problem = 'is not a directory';
  else if (uid !== undefined && stats.uid !== uid)
    problem = `is owned by uid ${stats.uid}, not ${uid}`;
  else if (uid !== undefined && (stats.mode & 0o077) !== 0) {
    problem = `has mode ${(stats.mode & 0o777).toString(8)}; expected no group/other access (0700)`;
  }
  if (problem) {
    throw misconfigured(`Provider sessions root ${directory} ${problem}; refusing to use it`);
  }
}

function lstatIfPresent(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function isExistingDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Create an empty private session folder. With a session id it is created at its final
 * name; without one it is a `.pending-*` folder to be renamed by {@link claimSessionFolder}
 * once the id is known.
 */
export function createSessionFolder(providerId: string, sessionId?: string): string {
  pruneExpiredSessionFolders(providerId);
  const root = providerSessionsRoot(providerId);
  if (sessionId === undefined) return mkdtempSync(join(root, PENDING_PREFIX));
  assertSessionId(sessionId, 'session');
  const directory = join(root, sessionId);
  mkdirSync(directory, { mode: 0o700 });
  return directory;
}

/**
 * Open the retained folder of a session for resume. Fails `misconfigured` when it is
 * missing or expired, when it was created for another working directory, or when it has
 * no isolated HOME to reuse. The failure is deliberately not `sessionNotFound`: the engine
 * would then silently start a cold session, a known costly regression. `label` names the
 * session in errors, e.g. `AGY conversation`.
 */
export function openSessionFolder(
  providerId: string,
  sessionId: string,
  cwd: string,
  label: string
): string {
  assertSessionId(sessionId, label);
  pruneExpiredSessionFolders(providerId);
  const root = providerSessionsRoot(providerId);
  const directory = join(root, sessionId);
  const marker = readSessionMarker(directory);
  // Errors name the session by its preview: a full id can resume the conversation.
  const named = `${label} ${sessionPreview(sessionId)}`;
  if (!marker) {
    throw misconfigured(
      `${named} has no retained capture root under ${root} or has expired; ` +
        'refusing to start a cold session in its place'
    );
  }
  if (marker.cwd !== cwd) {
    throw misconfigured(`${named} belongs to a different working directory`);
  }
  if (!existsSync(join(directory, 'author-home'))) {
    throw misconfigured(`${named} has no reusable isolated HOME`);
  }
  return directory;
}

/**
 * Rename a pending folder to `<root>/<sessionId>`. Returns the new path, or undefined
 * when the rename failed (logged); the folder then stays where it was and the session
 * cannot be resumed.
 */
export function claimSessionFolder(
  providerId: string,
  directory: string,
  sessionId: string
): string | undefined {
  try {
    assertSessionId(sessionId, 'session');
    const target = join(providerSessionsRoot(providerId), sessionId);
    renameSync(directory, target);
    return target;
  } catch (error) {
    pluginLog().warn('os_jail.session_rename_failed', {
      err: error,
      providerId,
      session: sessionPreview(sessionId),
    });
    return undefined;
  }
}

/**
 * The marker of a session folder: next to it in the plugin-only provider root, not inside the
 * capture root, where the jailed CLI could replace it or plant a symlink in its place.
 */
export function sessionMarkerPath(directory: string): string {
  return `${directory}${SESSION_MARKER_SUFFIX}`;
}

/** Record which working directory a session belongs to and refresh its age. */
export function writeSessionMarker(directory: string, cwd: string): void {
  writePrivateFile(sessionMarkerPath(directory), JSON.stringify({ cwd }));
  // Pruning uses the folder mtime, so every completed turn extends its lifetime.
  const now = new Date();
  utimesSync(directory, now, now);
}

/** Remove session folders (pending ones included) older than the retention. */
export function pruneExpiredSessionFolders(providerId: string, now = Date.now()): void {
  const root = providerSessionsRoot(providerId);
  const retentionMs = sessionRetentionMs();
  const entries = readdirSync(root, { withFileTypes: true });
  const kept = new Set<string>();
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const directory = join(root, entry.name);
    try {
      if (now - statSync(directory).mtimeMs > retentionMs) {
        rmSync(directory, { recursive: true, force: true });
      } else {
        kept.add(entry.name);
      }
    } catch (error) {
      pluginLog().warn('os_jail.session_prune_failed', { err: error, sessionDir: directory });
    }
  }
  // A marker goes with its folder.
  for (const entry of entries) {
    if (!entry.name.endsWith(SESSION_MARKER_SUFFIX)) continue;
    if (kept.has(entry.name.slice(0, -SESSION_MARKER_SUFFIX.length))) continue;
    rmSync(join(root, entry.name), { force: true });
  }
}

function sessionRetentionMs(): number {
  const configured = Number(process.env[SESSION_RETENTION_ENV]);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_SESSION_RETENTION_MS;
}

function readSessionMarker(directory: string): { cwd: string } | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(sessionMarkerPath(directory), 'utf8'));
    if (
      value &&
      typeof value === 'object' &&
      typeof (value as { cwd?: unknown }).cwd === 'string'
    ) {
      return { cwd: (value as { cwd: string }).cwd };
    }
  } catch {
    // Missing or unreadable marker: the session is not resumable.
  }
  return undefined;
}

export function isSessionId(value: string): boolean {
  return SESSION_ID_PATTERN.test(value);
}

function assertSessionId(sessionId: string, label: string): void {
  if (!SESSION_ID_PATTERN.test(sessionId)) throw misconfigured(`Invalid ${label} ID: ${sessionId}`);
}
