import { chmodSync, copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isSessionId, resolveSessionsRoot } from './os-jail';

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
 * Returns the paths written. Throws on I/O errors; callers treat that as a warning.
 */
export function copyTranscripts(target: string, files: readonly TranscriptFile[]): string[] {
  const written: string[] = [];
  for (const file of files) {
    if (!existsSync(file.source) || !statSync(file.source).isFile()) continue;
    const name = file.name ?? basename(file.source);
    if (name.split('/').some(part => part === '..' || part === '')) {
      throw new Error(`refusing to copy to unsafe name ${name}`);
    }
    const destination = join(target, name);
    mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
    copyFileSync(file.source, destination);
    chmodSync(destination, 0o600);
    written.push(destination);
  }
  return written;
}
