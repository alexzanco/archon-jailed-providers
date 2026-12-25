import { describe, expect, test } from 'bun:test';
import { TurnFailure } from '../jail/failure';
import { type BudgetExceeded, BudgetFuse, budgetSchema, globMatcher } from './budget-fuse';
import { resolveBudget } from './resolve';

describe('BudgetFuse', () => {
  test('enforces every live transcript threshold with typed evidence', () => {
    const cases = [
      [{ max_tool_calls: 0 }, 'call', { path: '/a' }, 'max_tool_calls', 'max_tool_calls 1>0'],
      [
        { max_single_tool_result_bytes: 2 },
        'result',
        'abc',
        'max_single_tool_result_bytes',
        'max_single_tool_result_bytes 3>2',
      ],
      [
        { max_tool_result_bytes: 2 },
        'result',
        'abc',
        'max_tool_result_bytes',
        'max_tool_result_bytes 3>2',
      ],
      [
        { forbidden_path_globs: ['**/secret/**'] },
        'call',
        { path: '/tmp/secret/a' },
        'forbidden_path_globs',
        'forbidden_path_globs **/secret/** in tool input',
      ],
      [
        { forbidden_path_globs: ['**/secret/**'] },
        'result',
        'read /tmp/secret/a',
        'forbidden_path_globs',
        'forbidden_path_globs **/secret/** in tool output',
      ],
    ] as const;

    for (const [limits, kind, value, which, evidence] of cases) {
      const seen: BudgetExceeded[] = [];
      const fuse = new BudgetFuse(budgetSchema.parse({ enforcement: 'enforce', ...limits }), e =>
        seen.push(e)
      );
      const tripped =
        kind === 'call' ? fuse.observeToolCall(value) : fuse.observeToolResult(value as string);
      expect(tripped).toEqual({ which, enforcement: 'enforce', evidence });
      expect(seen).toEqual([{ which, enforcement: 'enforce', evidence }]);
      expect(fuse.tripped()).toEqual(tripped);
      fuse.dispose();
    }
  });

  test('reports each crossed limit once without tripping in report mode', () => {
    const seen: string[] = [];
    const fuse = new BudgetFuse(
      budgetSchema.parse({ enforcement: 'report', max_tool_calls: 0, max_tool_result_bytes: 1 }),
      e => seen.push(`${e.enforcement}:${e.which}`)
    );
    expect(fuse.observeToolCall({})).toBeUndefined();
    expect(fuse.observeToolCall({})).toBeUndefined();
    expect(fuse.observeToolResult('ab')).toBeUndefined();
    expect(fuse.observeToolResult('cd')).toBeUndefined();
    expect(seen).toEqual(['report:max_tool_calls', 'report:max_tool_result_bytes']);
    expect(fuse.snapshot()).toEqual({ toolCalls: 2, toolResultBytes: 4, peakToolResultBytes: 2 });
    fuse.dispose();
  });

  test('stops counting once an enforced limit tripped', () => {
    const seen: string[] = [];
    const fuse = new BudgetFuse(
      budgetSchema.parse({ max_tool_calls: 0, max_tool_result_bytes: 0 }),
      e => seen.push(e.which)
    );
    fuse.observeToolCall({});
    fuse.observeToolResult('abc');
    expect(seen).toEqual(['max_tool_calls']);
    expect(fuse.tripped()?.which).toBe('max_tool_calls');
    fuse.dispose();
  });

  test('counts UTF-8 bytes of the full output', () => {
    const fuse = new BudgetFuse(
      budgetSchema.parse({ enforcement: 'report', max_single_tool_result_bytes: 3 }),
      () => {}
    );
    fuse.observeToolResult('ää');
    expect(fuse.snapshot().peakToolResultBytes).toBe(4);
    fuse.dispose();
  });

  test('enforces the wall-clock budget without waiting for another event', async () => {
    const seen: string[] = [];
    const fuse = new BudgetFuse(budgetSchema.parse({ max_wall_seconds: 0.01 }), e =>
      seen.push(e.evidence)
    );
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(seen).toEqual(['max_wall_seconds 0.01s elapsed']);
    expect(fuse.tripped()?.which).toBe('max_wall_seconds');
    expect(fuse.observeToolCall({})?.which).toBe('max_wall_seconds');
    fuse.dispose();
  });

  test('without a budget observes nothing', () => {
    const fuse = new BudgetFuse(undefined, () => {
      throw new Error('never');
    });
    expect(fuse.observeToolCall({})).toBeUndefined();
    expect(fuse.observeToolResult('x'.repeat(10))).toBeUndefined();
    fuse.dispose();
  });
});

describe('budgetSchema', () => {
  test('defaults to enforce and refuses unknown or invalid limits', () => {
    expect(budgetSchema.parse({ max_tool_calls: 3 })).toEqual({
      enforcement: 'enforce',
      max_tool_calls: 3,
    });
    expect(budgetSchema.safeParse({ max_tool_call: 3 }).success).toBe(false);
    expect(budgetSchema.safeParse({ max_tool_calls: -1 }).success).toBe(false);
    expect(budgetSchema.safeParse({ max_wall_seconds: 0 }).success).toBe(false);
    expect(budgetSchema.safeParse({ enforcement: 'warn' }).success).toBe(false);
  });
});

describe('forbidden_path_globs matching', () => {
  test('stays linear on a long tool result without spaces or quotes (REV2-R6-006)', () => {
    const fuse = new BudgetFuse(
      budgetSchema.parse({ forbidden_path_globs: ['**/secret/**'] }),
      () => {}
    );
    const output = `${'A'.repeat(1_000_000)}/secret`;
    const started = performance.now();
    expect(fuse.observeToolResult(output)).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(500);
  }, 30_000);
});

describe('globMatcher', () => {
  test('keeps the fork translation', () => {
    expect(globMatcher('**/secret/**')('{"path":"/tmp/secret/a"}')).toBe(true);
    expect(globMatcher('/etc/*.key')('/etc/x.key')).toBe(true);
    expect(globMatcher('/etc/?')('/etc/a')).toBe(true);
    expect(globMatcher('/etc/*.key')('/etc/x y.key')).toBe(false);
  });

  test('agrees with the regular expression it replaced', () => {
    // The former translation: `**` became `.*`, which the `*` step then rewrote.
    const old = (pattern: string): RegExp =>
      new RegExp(
        pattern
          .replace(/[.+^${}()|[\]\\]/g, '\\$&')
          .replace(/\*\*/g, '.*')
          .replace(/\*/g, '[^\\s"\']*')
          .replace(/\?/g, '.')
      );
    const alphabet = ['a', 'b', '/', '.', ' ', '"', '\n', '\u00a0', 'é'];
    const parts = ['a', 'b', '/', '.', '*', '**', '?'];
    let seed = 1;
    const random = (n: number): number => {
      seed = (seed * 48271) % 2147483647;
      return seed % n;
    };
    const build = (from: string[], length: number): string =>
      Array.from({ length }, () => from[random(from.length)]).join('');
    for (let round = 0; round < 5000; round += 1) {
      const pattern = build(parts, 1 + random(5));
      const value = build(alphabet, random(12));
      expect([pattern, value, globMatcher(pattern)(value)]).toEqual([
        pattern,
        value,
        old(pattern).test(value),
      ]);
    }
  });
});

describe('resolveBudget', () => {
  test('parses a sandbox budget and fails misconfigured on a bad one', () => {
    expect(resolveBudget(undefined)).toBeUndefined();
    expect(resolveBudget({ enforcement: 'report', max_tool_calls: 12 })).toEqual({
      enforcement: 'report',
      max_tool_calls: 12,
    });
    let thrown: unknown;
    try {
      resolveBudget({ max_tool_calls: 'twelve' });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(TurnFailure);
    expect((thrown as TurnFailure).failureClass).toBe('misconfigured');
    expect((thrown as TurnFailure).evidence).toMatch(/^sandbox\.budget: max_tool_calls/);
  });
});
