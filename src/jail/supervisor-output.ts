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

type Exit = { code: number | null; signal: NodeJS.Signals | null };

function ended(exit: Exit): string {
  return exit.signal ? `was terminated by signal ${exit.signal}` : `exited ${String(exit.code)}`;
}

/**
 * The failure of a jailed turn whose supervisor gave no readable report and did not exit
 * zero. Nothing confirms that the jail held, so the turn fails whatever the CLI printed. With
 * a result it is `unknown`, which Archon does not retry (the turn was already paid for).
 * Without one, a signal (out of memory, a restart) is `transient`, and an exit means the jail
 * could not run as set up: `misconfigured`.
 */
export function unreportedFailure(exit: Exit, hasResult: boolean, detail: string): TurnFailure {
  const evidence = `supervisor ${ended(exit)} without a report. ${detail}`;
  if (hasResult) return new TurnFailure('unknown', evidence);
  return exit.signal ? new TurnFailure('transient', evidence) : misconfigured(evidence);
}

/**
 * The failure of a jailed turn whose supervisor reported `ok` and then did not exit zero,
 * when it must not be retried: it exited, or it was killed after the CLI had a result.
 */
export function failedAfterOk(exit: Exit, detail: string): TurnFailure {
  return new TurnFailure('unknown', `supervisor reported ok, then ${ended(exit)}. ${detail}`);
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
