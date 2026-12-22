/**
 * The supervisor may report on its last stdout line with one JSON object
 * `{ "status", "returncode", "stdout", "stderr" }` (zai-core-sandbox always does). `status` is
 * `ok` or a failure such as `AUTHOR_EXIT_NONZERO`, `BUDGET_ABORT`, `BROKER_FAILED`,
 * `SANDBOX_FAIL_CLOSED` or `AUTHOR_TURN_EXIT_STALLED`. A supervisor that passes the CLI's
 * output through unchanged prints no envelope.
 */
export interface SupervisorEnvelope {
  status: string;
  returncode: number | null;
  stdout: string;
  stderr: string;
}

/** The envelope on the last JSON line of `raw` that has a string `status`, if any. */
export function parseSupervisorEnvelope(raw: string): SupervisorEnvelope | undefined {
  const lines = raw.trimEnd().split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim();
    if (!line?.startsWith('{')) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const record = parsed as Record<string, unknown>;
    if (typeof record.status !== 'string') continue;
    // A CLI's own stream-json line is never an envelope: it has a `type`.
    if ('type' in record) continue;
    return {
      status: record.status,
      returncode: typeof record.returncode === 'number' ? record.returncode : null,
      stdout: typeof record.stdout === 'string' ? record.stdout : '',
      stderr: typeof record.stderr === 'string' ? record.stderr : '',
    };
  }
  return undefined;
}

/**
 * Supervisor statuses that mean the jail itself could not run the CLI as configured: the
 * operator's setup (policy, broker, sandbox prerequisites) must change.
 */
export const SUPERVISOR_SETUP_FAILURES: ReadonlySet<string> = new Set([
  'SANDBOX_FAIL_CLOSED',
  'BROKER_FAILED',
]);
