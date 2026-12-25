import { type ChildProcess, spawn } from 'node:child_process';
import { type ProviderChunk, truncateToolOutput } from '@archon/provider-contract';
import type { BudgetExceeded, BudgetFuse } from '../fuse/budget-fuse';
import { misconfigured, previewText, TurnFailure } from './failure';
import { pluginLog } from './log';

/**
 * The turn machinery both plugins share: the supervised child process, tool-call
 * bookkeeping with the budget fuse, a heartbeat while the CLI is silent, and the rules that
 * end every turn (a classified failure becomes one failed `result`; `settled` comes last;
 * a cancelled turn never settles).
 */

/** Silence after which a `heartbeat` resets the host's idle watchdog. */
export const DEFAULT_HEARTBEAT_MS = 45_000;
/** How long a cancelled or budget-stopped supervisor gets after SIGTERM before SIGKILL. */
export const TERMINATE_GRACE_MS = 5_000;
/** How long output may keep draining after the process exited (a grandchild may hold it). */
const OUTPUT_DRAIN_MS = 2_000;

export interface ProcessExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface RunningProcess {
  readonly child: ChildProcess;
  stdout(): string;
  stderr(): string;
  /** Resolves when the process closed. A spawn error (missing binary) is `misconfigured`. */
  readonly exited: Promise<ProcessExit>;
  /** SIGTERM, then SIGKILL after `graceMs`; resolves once the process closed. */
  terminate(graceMs?: number): Promise<void>;
}

/**
 * Start the (usually supervised) CLI. It stays in the plugin's process group, so the host's
 * group SIGKILL after `settled`, or on a stuck cancel, reaches it too.
 */
export function startProcess(input: {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  /** Written to the process's stdin, which is otherwise closed. */
  stdin?: string;
}): RunningProcess {
  const child = spawn(input.command, input.args, {
    cwd: input.cwd,
    env: input.env,
    stdio: [input.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
  // A process that exits without reading it all closes the pipe: its exit says why.
  child.stdin?.on('error', () => undefined);
  child.stdin?.end(input.stdin);
  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.on('data', (chunk: string) => {
    stderr += chunk;
  });
  let exitedAlready = false;
  const exited = new Promise<ProcessExit>((resolve, reject) => {
    child.once('error', error => {
      exitedAlready = true;
      reject(misconfigured(`could not start ${input.command}: ${(error as Error).message}`));
    });
    // `exit` fires when the process ends; `close` only once its stdio closed too, which a
    // grandchild still holding the pipe can delay forever. Wait briefly for the output to
    // drain, then stop reading.
    child.once('exit', (code, signal) => {
      exitedAlready = true;
      const drained = new Promise<void>(done => child.once('close', () => done()));
      const timeout = new Promise<void>(done => setTimeout(done, OUTPUT_DRAIN_MS).unref?.());
      void Promise.race([drained, timeout]).then(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        resolve({ code, signal });
      });
    });
  });
  // The turn awaits `exited` later; keep an early spawn failure from being unhandled.
  exited.catch(() => undefined);
  return {
    child,
    stdout: () => stdout,
    stderr: () => stderr,
    exited,
    terminate: async (graceMs = TERMINATE_GRACE_MS) => {
      if (exitedAlready) {
        await exited.catch(() => undefined);
        return;
      }
      child.kill('SIGTERM');
      const timer = setTimeout(() => {
        if (!exitedAlready) child.kill('SIGKILL');
      }, graceMs);
      try {
        await exited.catch(() => undefined);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/**
 * Tool-call bookkeeping for one turn: every `tool_call` closes with exactly one
 * `tool_call_update`, output goes through `truncateToolOutput`, and every call and result
 * is shown to the budget fuse first. Methods return the chunks to yield, including any
 * `<provider>.budget_exceeded` warnings the fuse reported in `report` mode.
 */
export class ToolCallTracker {
  private readonly open = new Map<string, string>();
  private readonly used = new Set<string>();
  private readonly pending: ProviderChunk[] = [];

  constructor(
    private readonly providerId: string,
    readonly fuse: BudgetFuse | undefined
  ) {}

  /** The fuse's `onExceeded`; wire it when constructing the fuse. */
  onBudgetExceeded(exceeded: BudgetExceeded): void {
    pluginLog().warn('budget.exceeded', {
      which: exceeded.which,
      enforcement: exceeded.enforcement,
      evidence: exceeded.evidence,
    });
    if (exceeded.enforcement === 'report') {
      this.pending.push({
        type: 'warning',
        code: `${this.providerId}.budget_exceeded`,
        message: `Budget exceeded (report only): ${exceeded.evidence}`,
      });
    }
  }

  /** Start a call. Returns its id (made unique within the turn) and the chunks to yield. */
  start(
    nativeId: string,
    name: string,
    rawInput: unknown,
    title?: string
  ): { id: string; chunks: ProviderChunk[] } {
    let id = nativeId || 'tool';
    for (let n = 2; this.used.has(id); n++) id = `${nativeId}#${n}`;
    this.used.add(id);
    this.open.set(id, name);
    const chunk: ProviderChunk = { type: 'tool_call', toolCallId: id, name };
    if (title) chunk.title = title;
    if (rawInput !== undefined) chunk.rawInput = toJson(rawInput);
    this.fuse?.observeToolCall(rawInput);
    return { id, chunks: [chunk, ...this.drainWarnings()] };
  }

  /** Close an open call with its full output. An unknown or closed id yields nothing. */
  finish(
    id: string,
    output: string,
    status: 'completed' | 'failed' = 'completed',
    exitCode?: number
  ): ProviderChunk[] {
    if (!this.open.delete(id)) return [];
    const chunk: ProviderChunk = {
      type: 'tool_call_update',
      toolCallId: id,
      status,
      ...truncateToolOutput(output),
    };
    if (exitCode !== undefined) chunk.exitCode = exitCode;
    this.fuse?.observeToolResult(output);
    return [chunk, ...this.drainWarnings()];
  }

  /** Close every open call as `cancelled` (an interrupted turn). */
  cancelOpen(): ProviderChunk[] {
    const chunks: ProviderChunk[] = [...this.open.keys()].map(id => ({
      type: 'tool_call_update',
      toolCallId: id,
      status: 'cancelled',
    }));
    this.open.clear();
    return [...chunks, ...this.drainWarnings()];
  }

  /** Warnings the fuse reported outside a call, such as the wall-clock limit. */
  drainWarnings(): ProviderChunk[] {
    return this.pending.splice(0);
  }

  hasOpenCalls(): boolean {
    return this.open.size > 0;
  }
}

type ToolInput = Exclude<Extract<ProviderChunk, { type: 'tool_call' }>['rawInput'], undefined>;

/** A tool input as plain JSON (the contract's `rawInput`). */
function toJson(value: unknown): ToolInput {
  try {
    return JSON.parse(JSON.stringify(value ?? null)) as ToolInput;
  } catch {
    return String(value);
  }
}

export type Ticked<T> =
  | { kind: 'item'; item: T }
  | { kind: 'tick' }
  | { kind: 'stop' }
  | { kind: 'done' };

/**
 * Iterate `source` while also waking every `tickMs` (for heartbeats and fuse warnings) and
 * as soon as `stop` resolves (cancel or a tripped fuse). After `stop`, the source is told to
 * return and the iteration ends.
 */
export async function* withTicks<T>(
  source: AsyncIterator<T>,
  tickMs: number,
  stop: Promise<void>
): AsyncGenerator<Ticked<T>> {
  let pendingNext: Promise<IteratorResult<T>> | undefined;
  let stopped = false;
  const stopSignal = stop.then(() => {
    stopped = true;
  });
  for (;;) {
    pendingNext ??= source.next();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = new Promise<'tick'>(resolve => {
      timer = setTimeout(() => resolve('tick'), tickMs);
    });
    const winner = await Promise.race([
      pendingNext.then(result => ({ result })),
      tick,
      stopSignal.then(() => 'stop' as const),
    ]);
    clearTimeout(timer);
    if (winner === 'stop' || stopped) {
      void source.return?.(undefined)?.catch(() => undefined);
      yield { kind: 'stop' };
      return;
    }
    if (winner === 'tick') {
      yield { kind: 'tick' };
      continue;
    }
    pendingNext = undefined;
    if (winner.result.done) {
      yield { kind: 'done' };
      return;
    }
    yield { kind: 'item', item: winner.result.value };
  }
}

/**
 * Longest a turn may run unless `assistants.<id>.maxTurnSeconds` says otherwise. Heartbeats
 * keep Archon's idle timeout from ever firing, so the plugin needs a total limit of its own.
 */
export const DEFAULT_MAX_TURN_SECONDS = 3600;

/** Stop the turn after its total time limit. Returns the function that disarms it. */
export function startTurnLimit(stop: TurnStop, seconds = DEFAULT_MAX_TURN_SECONDS): () => void {
  const timer = setTimeout(() => stop.trigger({ kind: 'turn_limit', seconds }), seconds * 1000);
  timer.unref?.();
  return () => clearTimeout(timer);
}

/** The failure of a turn that a budget or the time limit stopped. */
export function stopFailure(
  cause: Exclude<StopCause, { kind: 'cancel' }>,
  providerId: string
): TurnFailure {
  return new TurnFailure(
    'budget_exceeded',
    cause.kind === 'budget'
      ? cause.exceeded.evidence
      : `the turn ran longer than assistants.${providerId}.maxTurnSeconds (${cause.seconds}s)`
  );
}

/** Why a running turn stopped early. */
export type StopCause =
  | { kind: 'cancel' }
  | { kind: 'budget'; exceeded: BudgetExceeded }
  | { kind: 'turn_limit'; seconds: number };

/** One-shot stop latch for a turn: the first cause wins. */
export class TurnStop {
  private cause: StopCause | undefined;
  private resolveStop: () => void = () => undefined;
  readonly promise: Promise<void>;

  constructor() {
    this.promise = new Promise<void>(resolve => {
      this.resolveStop = resolve;
    });
  }

  trigger(cause: StopCause): void {
    if (this.cause) return;
    this.cause = cause;
    this.resolveStop();
  }

  stopped(): StopCause | undefined {
    return this.cause;
  }
}

/** Any error from a turn as a classified failure; an unexpected exception is `unknown`. */
export function toTurnFailure(error: unknown): TurnFailure {
  if (error instanceof TurnFailure) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new TurnFailure('unknown', previewText(message || 'unexpected plugin error'));
}

/** The failed `result` chunk for a classified failure. */
export function failedResult(failure: TurnFailure, sessionId?: string): ProviderChunk {
  const chunk: ProviderChunk = {
    type: 'result',
    isError: true,
    failure: failure.toFailure(),
    errors: [failure.evidence],
  };
  if (sessionId) chunk.sessionId = sessionId;
  return chunk;
}
