import { describe, expect, test } from 'bun:test';
import { expandEnvReferences } from './env-expand';
import { TurnFailure } from './failure';
import { resolveSandbox } from './sandbox';

function failureOf(run: () => unknown): TurnFailure {
  try {
    run();
  } catch (error) {
    if (error instanceof TurnFailure) return error;
    throw error;
  }
  throw new Error('expected a TurnFailure');
}

const env = { XDG_RUNTIME_DIR: '/run/user/1000', WORKFLOW_ID: 'run-42', EMPTY: '' };

describe('expandEnvReferences', () => {
  test('expands braced references from the turn env', () => {
    expect(
      expandEnvReferences(
        '${XDG_RUNTIME_DIR}/archon-jail/${WORKFLOW_ID}/curate/policy.json',
        env,
        'policy_path'
      )
    ).toBe('/run/user/1000/archon-jail/run-42/curate/policy.json');
  });

  test('leaves a bare $VAR and plain text alone', () => {
    expect(expandEnvReferences('$WORKFLOW_ID/plain', env, 'policy_path')).toBe(
      '$WORKFLOW_ID/plain'
    );
  });

  test.each([
    ['${MISSING}/p', /\$\{MISSING\} is not set/],
    ['${EMPTY}/p', /\$\{EMPTY\} is not set/],
    ['${1BAD}/p', /malformed reference \$\{1BAD\}/],
    ['${}/p', /malformed reference/],
  ])('refuses %s as misconfigured', (value, message) => {
    const failure = failureOf(() => expandEnvReferences(value, env, 'policy_path'));
    expect(failure.failureClass).toBe('misconfigured');
    expect(failure.evidence).toMatch(message);
    expect(failure.evidence).toContain('sandbox.policy_path');
  });
});

describe('resolveSandbox', () => {
  test('no sandbox means no jail', () => {
    expect(resolveSandbox(undefined, env)).toEqual({});
    expect(resolveSandbox(null, env)).toEqual({});
    expect(resolveSandbox(true, env)).toEqual({ cliSandbox: true });
    expect(resolveSandbox({ enabled: false }, env)).toEqual({ cliSandbox: false });
  });

  test('parses a bwrap node, expands it and defaults to fail-closed', () => {
    expect(
      resolveSandbox(
        {
          os: 'bwrap',
          policy_path: '${XDG_RUNTIME_DIR}/p.json',
          supervisor_bin: '${XDG_RUNTIME_DIR}/sup',
        },
        env
      )
    ).toEqual({
      supervisor: {
        policyPath: '/run/user/1000/p.json',
        supervisorBin: '/run/user/1000/sup',
        failClosed: true,
      },
    });
    expect(
      resolveSandbox(
        { os: 'bwrap', policy_path: '/p', supervisor_bin: 'sup', fail_closed: false },
        env
      ).supervisor?.failClosed
    ).toBe(false);
  });

  test('falls back to the configured supervisor and keeps enabled and budget', () => {
    const budget = { enforcement: 'report', max_tool_calls: 3 };
    expect(
      resolveSandbox({ os: 'bwrap', policy_path: '/p', enabled: true, budget }, env, {
        supervisorBin: 'zai-core-sandbox',
      })
    ).toEqual({
      supervisor: { policyPath: '/p', supervisorBin: 'zai-core-sandbox', failClosed: true },
      cliSandbox: true,
      budget,
    });
  });

  test.each([
    [{ os: 'bwrap', supervisor_bin: 'sup' }, /policy_path/],
    [{ os: 'bwrap', policy_path: '', supervisor_bin: 'sup' }, /policy_path/],
    [{ os: 'bwrap', policy_path: '/p' }, /requires supervisor_bin/],
    [{ os: 'seatbelt', policy_path: '/p', supervisor_bin: 'sup' }, /^sandbox: os/],
    [{ os: 'bwrap', polcy_path: '/p', supervisor_bin: 'sup' }, /polcy_path/],
    [{ os: 'bwrap', policy_path: '/p', supervisor_bin: 'sup', fail_closed: 'yes' }, /fail_closed/],
    [{ allowWrite: ['/tmp'] }, /allowWrite/],
    ['bwrap', /must be an object/],
    [['bwrap'], /must be an object/],
  ])('refuses %j as misconfigured', (raw, message) => {
    const failure = failureOf(() => resolveSandbox(raw, env));
    expect(failure.failureClass).toBe('misconfigured');
    expect(failure.evidence).toMatch(message);
  });
});
