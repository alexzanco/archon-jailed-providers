import { z } from 'zod';

/**
 * Per-turn spend fuse, ported from the fork's engine (`packages/workflows/src/budget-fuse.ts`).
 * Upstream has no node-level `budget:`, so the plugin enforces it from the tool events it
 * emits itself. The limits ride in the node's `sandbox.budget`.
 *
 * It is a spend fuse, not a sandbox: a transcript-derived path match is necessarily
 * observed after the underlying read has begun.
 */
export const budgetSchema = z.strictObject({
  enforcement: z.enum(['report', 'enforce']).default('enforce'),
  max_tool_calls: z.number().int().nonnegative().optional(),
  max_tool_result_bytes: z.number().int().nonnegative().optional(),
  max_single_tool_result_bytes: z.number().int().nonnegative().optional(),
  max_wall_seconds: z.number().positive().finite().optional(),
  forbidden_path_globs: z.array(z.string().min(1)).optional(),
});
export type Budget = z.output<typeof budgetSchema>;

export type BudgetLimit =
  | 'max_tool_calls'
  | 'max_tool_result_bytes'
  | 'max_single_tool_result_bytes'
  | 'max_wall_seconds'
  | 'forbidden_path_globs';

/** One crossed limit, with operator-facing evidence such as `max_tool_calls 13>12`. */
export interface BudgetExceeded {
  which: BudgetLimit;
  enforcement: Budget['enforcement'];
  evidence: string;
}

export interface BudgetFuseSnapshot {
  toolCalls: number;
  toolResultBytes: number;
  peakToolResultBytes: number;
}

/**
 * Observes a turn's tool calls and results and reports each limit the first time it is
 * crossed. In `enforce` mode the first crossing also trips the fuse: `tripped()` returns it
 * from then on, and the provider stops the CLI. The wall-clock limit fires from a timer, so
 * a silent CLI is stopped without waiting for another event.
 */
export class BudgetFuse {
  private readonly reported = new Set<BudgetLimit>();
  private readonly timer: ReturnType<typeof setTimeout> | undefined;
  private readonly forbidden: ((value: string) => boolean)[];
  private trippedBy: BudgetExceeded | undefined;
  private toolCalls = 0;
  private toolResultBytes = 0;
  private peakToolResultBytes = 0;

  constructor(
    readonly budget: Budget | undefined,
    private readonly onExceeded: (exceeded: BudgetExceeded) => void
  ) {
    this.forbidden = (budget?.forbidden_path_globs ?? []).map(globMatcher);
    if (budget?.max_wall_seconds !== undefined) {
      const seconds = budget.max_wall_seconds;
      this.timer = setTimeout(() => {
        this.exceed('max_wall_seconds', `max_wall_seconds ${seconds}s elapsed`);
      }, seconds * 1000);
      this.timer.unref?.();
    }
  }

  /** A tool call started. `rawInput` is checked against `forbidden_path_globs`. */
  observeToolCall(rawInput: unknown): BudgetExceeded | undefined {
    if (!this.budget || this.trippedBy) return this.trippedBy;
    this.toolCalls++;
    this.check('max_tool_calls', this.toolCalls, this.budget.max_tool_calls);
    const input = JSON.stringify(rawInput ?? {});
    const pattern = this.matchForbiddenPath(input);
    if (pattern)
      this.exceed('forbidden_path_globs', `forbidden_path_globs ${pattern} in tool input`);
    return this.trippedBy;
  }

  /** A tool returned. `output` is the full text, before `truncateToolOutput`. */
  observeToolResult(output: string): BudgetExceeded | undefined {
    if (!this.budget || this.trippedBy) return this.trippedBy;
    const bytes = Buffer.byteLength(output, 'utf8');
    this.toolResultBytes += bytes;
    this.peakToolResultBytes = Math.max(this.peakToolResultBytes, bytes);
    this.check('max_single_tool_result_bytes', bytes, this.budget.max_single_tool_result_bytes);
    this.check('max_tool_result_bytes', this.toolResultBytes, this.budget.max_tool_result_bytes);
    const pattern = this.matchForbiddenPath(output);
    if (pattern) {
      this.exceed('forbidden_path_globs', `forbidden_path_globs ${pattern} in tool output`);
    }
    return this.trippedBy;
  }

  /** The enforced crossing that stopped the turn, if any. */
  tripped(): BudgetExceeded | undefined {
    return this.trippedBy;
  }

  snapshot(): BudgetFuseSnapshot {
    return {
      toolCalls: this.toolCalls,
      toolResultBytes: this.toolResultBytes,
      peakToolResultBytes: this.peakToolResultBytes,
    };
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
  }

  private check(
    which: Exclude<BudgetLimit, 'forbidden_path_globs' | 'max_wall_seconds'>,
    actual: number,
    limit: number | undefined
  ): void {
    if (limit !== undefined && actual > limit) this.exceed(which, `${which} ${actual}>${limit}`);
  }

  private exceed(which: BudgetLimit, evidence: string): void {
    if (!this.budget || this.reported.has(which) || this.trippedBy) return;
    this.reported.add(which);
    const exceeded: BudgetExceeded = { which, enforcement: this.budget.enforcement, evidence };
    if (this.budget.enforcement === 'enforce') this.trippedBy = exceeded;
    this.onExceeded(exceeded);
  }

  private matchForbiddenPath(value: string): string | undefined {
    const index = this.forbidden.findIndex(matches => matches(value));
    return index < 0 ? undefined : this.budget?.forbidden_path_globs?.[index];
  }
}

type GlobToken = { kind: 'char'; code: number } | { kind: 'any' } | { kind: 'star' };

/**
 * A substring search for a `forbidden_path_globs` pattern, with the fork's meaning, so a
 * ported budget matches the same paths: `*` is any run of characters that are neither
 * whitespace nor a quote, `**` is any one character followed by such a run, `?` is any one
 * character, everything else is literal. No "one character" crosses a line.
 *
 * It runs in time linear in the text: a regular expression with a leading `**` backtracks
 * quadratically over a long result without spaces, which blocked the plugin for minutes.
 */
export function globMatcher(pattern: string): (value: string) => boolean {
  const tokens = globTokens(pattern);
  const literal = longestLiteral(pattern);
  return value => value.includes(literal) && search(tokens, value);
}

function globTokens(pattern: string): GlobToken[] {
  const tokens: GlobToken[] = [];
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === '*' && pattern[index + 1] === '*') {
      tokens.push({ kind: 'any' }, { kind: 'star' });
      index += 1;
    } else if (char === '*') tokens.push({ kind: 'star' });
    else if (char === '?') tokens.push({ kind: 'any' });
    else tokens.push({ kind: 'char', code: pattern.charCodeAt(index) });
  }
  return tokens;
}

function longestLiteral(pattern: string): string {
  return pattern
    .split(/[*?]/)
    .reduce((best, part) => (part.length > best.length ? part : best), '');
}

/** Simulate all partial matches at once: `active[i]` says the first `i` tokens matched. */
function search(tokens: readonly GlobToken[], value: string): boolean {
  const end = tokens.length;
  let active = new Uint8Array(end + 1);
  let next = new Uint8Array(end + 1);
  for (let index = 0; ; index += 1) {
    active[0] = 1; // A match may start anywhere.
    for (let at = 0; at < end; at += 1) {
      if (active[at] && tokens[at]?.kind === 'star') active[at + 1] = 1;
    }
    if (active[end]) return true;
    if (index >= value.length) return false;
    const code = value.charCodeAt(index);
    const anyChar = code !== 10 && code !== 13 && code !== 0x2028 && code !== 0x2029;
    const pathChar = isPathChar(code);
    next.fill(0);
    for (let at = 0; at < end; at += 1) {
      if (!active[at]) continue;
      const token = tokens[at] as GlobToken;
      if (token.kind === 'star') {
        if (pathChar) next[at] = 1;
      } else if (token.kind === 'any' ? anyChar : token.code === code) {
        next[at + 1] = 1;
      }
    }
    [active, next] = [next, active];
  }
}

/** Neither whitespace nor a quote. */
function isPathChar(code: number): boolean {
  if (code === 34 || code === 39 || code === 32 || (code >= 9 && code <= 13)) return false;
  return code < 128 || !/\s/.test(String.fromCharCode(code));
}
