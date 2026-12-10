import { describe, expect, test } from 'bun:test';
import { parseSupervisorEnvelope } from './supervisor-output';

describe('parseSupervisorEnvelope', () => {
  test('reads the envelope on the last JSON line', () => {
    const raw =
      'noise\n{"status":"AUTHOR_EXIT_NONZERO","returncode":1,"stdout":"out","stderr":"err"}\n';
    expect(parseSupervisorEnvelope(raw)).toEqual({
      status: 'AUTHOR_EXIT_NONZERO',
      returncode: 1,
      stdout: 'out',
      stderr: 'err',
    });
  });

  test('passes through output without an envelope', () => {
    expect(parseSupervisorEnvelope('hello from agy')).toBeUndefined();
    expect(parseSupervisorEnvelope('{"type":"result","status":"x"}\n')).toBeUndefined();
    expect(parseSupervisorEnvelope('{broken\n')).toBeUndefined();
  });

  test('defaults missing fields', () => {
    expect(parseSupervisorEnvelope('{"status":"BUDGET_ABORT","returncode":null}')).toEqual({
      status: 'BUDGET_ABORT',
      returncode: null,
      stdout: '',
      stderr: '',
    });
  });
});
