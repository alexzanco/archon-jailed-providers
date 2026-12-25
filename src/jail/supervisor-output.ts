import { misconfigured, TurnFailure } from './failure';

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

/**
 * The failure of a jailed turn whose supervisor gave no readable report and did not exit
 * zero. Nothing confirms that the jail held, so the turn fails whatever the CLI printed. With
 * a result it is `unknown`, which Archon does not retry (the turn was already paid for);
 * without one the jail could not run, which is `misconfigured`.
 */
export function unreportedFailure(
  exit: { code: number | null; signal: NodeJS.Signals | null },
  hasResult: boolean,
  detail: string
): TurnFailure {
  const ended = exit.signal
    ? `was terminated by signal ${exit.signal}`
    : `exited ${String(exit.code)}`;
  const evidence = `supervisor ${ended} without a report. ${detail}`;
  return hasResult ? new TurnFailure('unknown', evidence) : misconfigured(evidence);
}

/** Whether `raw` ends in an envelope that was cut off or damaged, which is not a reply. */
export function isCutOffEnvelope(raw: string): boolean {
  const last = raw.trimEnd().split('\n').at(-1)?.trim() ?? '';
  if (!/^\{\s*"status"\s*:/.test(last)) return false;
  try {
    JSON.parse(last);
    return false;
  } catch {
    return true;
  }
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
