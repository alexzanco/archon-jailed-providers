/** The guard of test/preload.ts: a test run can never start a real CLI (REV2-R6-011). */
import { describe, expect, test } from 'bun:test';
import { resolveAgyBinaryPath } from '../src/agy/binary-resolver';
import { resolveClaudeBinary } from '../src/claude-cli/provider';
import { userHome } from '../src/jail/home';

describe('test isolation', () => {
  test('the variables that name a real CLI are unset and HOME is temporary', () => {
    expect(process.env.CLAUDE_BIN_PATH).toBeUndefined();
    expect(process.env.AGY_BIN_PATH).toBeUndefined();
    expect(process.env.HOME).toBe(process.env.ARCHON_JAILED_TEST_HOME);
    expect(userHome()).toBe(process.env.HOME as string);
  });

  test('without configuration both CLIs resolve to the failing stubs', () => {
    const env = { PATH: process.env.PATH };
    expect(resolveClaudeBinary(undefined, env)).toContain('archon-jailed-test-env-');
    expect(resolveAgyBinaryPath(undefined, env).path).toContain('archon-jailed-test-env-');
  });
});
