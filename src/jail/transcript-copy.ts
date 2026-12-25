import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { readCapturedBytes, writePrivateFile } from './capture-fs';
import { previewText } from './failure';
import { pluginLog } from './log';
import { isSessionId, resolveSessionsRoot } from './os-jail';
import { parseSupervisorEnvelope } from './supervisor-output';

/**
 * Where a turn's transcript copy goes:
 *  - `$ARTIFACTS_DIR/provider-sessions/<sessionId>/` when the turn env has `ARTIFACTS_DIR`
 *    (upstream adds it to AI turns in coleam00/Archon#7456);
 *  - else `<sessions root>/runs/<WORKFLOW_ID>/<sessionId>/` when the turn belongs to a
 *    workflow run;
 *  - else nowhere (a chat turn has no run to attach the copy to).
 */
export function transcriptCopyTarget(
  sessionId: string,
  env: Readonly<Record<string, string | undefined>>
): string | undefined {
  if (!isSessionId(sessionId)) return undefined;
  const artifacts = env.ARTIFACTS_DIR;
  if (artifacts) return join(artifacts, 'provider-sessions', sessionId);
  const runId = env.WORKFLOW_ID;
  if (runId && /^[A-Za-z0-9._-]+$/.test(runId) && runId !== '.' && runId !== '..') {
    return join(resolveSessionsRoot(), 'runs', runId, sessionId);
  }
  return undefined;
}

export interface TranscriptFile {
  /** Absolute path of a file the CLI wrote. Missing files are skipped. */
  source: string;
  /** Path below the target directory. Defaults to the source's base name. */
  name?: string;
}

/**
 * Copy the named files (transcripts, AGY's conversation database) into `target`. Only the
 * listed regular files are copied, never a directory: the capture root also holds the
 * seeded login token, which must never leave it. Files are written private (0600).
 *
 * Sources are written by the CLI, so with `root` (the capture root of a jailed run) they
 * are read without following symlinks and must resolve inside `root`; a symlink, FIFO or
 * other non-regular file is refused, never copied. Missing files are skipped.
 * Returns the paths written. Throws on I/O errors and refusals; callers treat that as a
 * warning.
 */
export function copyTranscripts(
  target: string,
  files: readonly TranscriptFile[],
  root?: string
): string[] {
  const written: string[] = [];
  for (const file of files) {
    const name = file.name ?? basename(file.source);
    if (name.split('/').some(part => part === '..' || part === '')) {
      throw new Error(`refusing to copy to unsafe name ${name}`);
    }
    const bytes = readCapturedBytes(file.source, root);
    if (bytes === undefined) continue;
    const destination = join(target, name);
    mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
    assertRealDirectoryBelow(target, dirname(destination));
    writePrivateFile(destination, bytes);
    written.push(destination);
  }
  return written;
}

const MAX_RECORDED_STDERR = 4000;

/**
 * Keep the durable record that confinement held: the supervisor's report of the turn,
 * without the CLI's stdout, as `supervisor.json` beside the transcript copy. A supervisor
 * that printed no report is recorded with a null status. Best effort.
 */
export function recordSupervisorReport(
  sessionId: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  supervisorStdout: string
): void {
  const target = sessionId ? transcriptCopyTarget(sessionId, env) : undefined;
  if (!target) return;
  const report = parseSupervisorEnvelope(supervisorStdout);
  try {
    mkdirSync(target, { recursive: true, mode: 0o700 });
    assertRealDirectoryBelow(target, target);
    writePrivateFile(
      join(target, 'supervisor.json'),
      JSON.stringify({
        status: report?.status ?? null,
        returncode: report?.returncode ?? null,
        stderr: previewText(report?.stderr ?? '', MAX_RECORDED_STDERR),
      })
    );
  } catch (error) {
    pluginLog().warn('os_jail.supervisor_record_failed', { err: error, target });
  }
}

/** `directory` must be `target` or below it without passing through a symlink. */
function assertRealDirectoryBelow(target: string, directory: string): void {
  if (lstatSync(target).isSymbolicLink()) {
    throw new Error(`refusing to copy into ${target}: it is a symlink`);
  }
  const rel = relative(realpathSync(target), realpathSync(directory));
  if (rel.startsWith('..') || rel.startsWith('/') || rel !== relative(target, directory)) {
    throw new Error(`refusing to copy into ${directory}: it resolves outside ${target}`);
  }
}
