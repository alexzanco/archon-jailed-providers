/**
 * A workflow run by a pinned Archon with both plugins installed, in the jailed path (with a
 * stub supervisor; test/real-supervisor.test.ts covers the real one). Runs only when
 * `ARCHON_CHECKOUT` names an Archon checkout with its dependencies installed, as in the
 * `archon` CI job. The CLIs are stubs, so no model is called.
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';
import { writeExecutable, HOME_SUPERVISOR } from '../src/testing/helpers';
import { readmeExample } from './readme';

const ARCHON = process.env.ARCHON_CHECKOUT;
const ROOT = join(import.meta.dir, '..');

// A skipped `describe` still runs its body, which would leave temporary folders behind.
if (ARCHON) describe('a pinned Archon', suite);
else test.skip('a pinned Archon (set ARCHON_CHECKOUT)', () => {});

function suite(): void {
  const root = mkdtempSync(join(tmpdir(), 'archon-host-'));
  afterAll(() => {
    // Archon keeps its workflow snapshots read-only.
    Bun.spawnSync(['chmod', '-R', 'u+w', root]);
    rmSync(root, { recursive: true, force: true });
  });
  const archonHome = join(root, 'archon-home');
  const project = join(root, 'project');
  const sup = join(root, 'supervisors');
  const runtime = join(root, 'runtime');
  // Where the README example keeps its policy and supervisor.
  const jailConfig = join(root, 'home', '.config', 'my-jail');
  const jailLib = join(root, 'home', '.local', 'lib', 'my-jail');

  /** Runs a command with this test's own HOME and Archon home; returns its output. */
  function run(command: string[], cwd: string): { code: number; output: string } {
    const env: Record<string, string> = {
      PATH: process.env.PATH as string,
      HOME: join(root, 'home'),
      ARCHON_HOME: archonHome,
      XDG_RUNTIME_DIR: runtime,
      ARCHON_USER_ID: 'ci',
      ARCHON_TELEMETRY_DISABLED: '1',
      DO_NOT_TRACK: '1',
      CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-stub',
    };
    const done = Bun.spawnSync(command, { cwd, env, timeout: 180_000 });
    return { code: done.exitCode ?? -1, output: `${done.stdout}\n${done.stderr}` };
  }

  test('runs one node per plugin through the installed plugins', () => {
    for (const directory of [join(root, 'home'), archonHome, project, sup, jailConfig, jailLib]) {
      mkdirSync(directory, { recursive: true });
    }
    mkdirSync(runtime, { mode: 0o700 });
    writeFileSync(join(jailConfig, 'policy.json'), '{}');
    writeExecutable(jailLib, 'supervisor', HOME_SUPERVISOR);
    // Archon checks each provider's login before the run starts: agy's is its token file.
    const login = join(root, 'home', '.gemini', 'antigravity-cli');
    mkdirSync(login, { recursive: true });
    writeFileSync(join(login, 'antigravity-oauth-token'), 'stub');
    const supervisor = writeExecutable(sup, 'supervisor', HOME_SUPERVISOR);
    const claude = writeExecutable(
      root,
      'claude',
      `#!/bin/sh
while [ "$#" -gt 0 ]; do case "$1" in --session-id) shift; s="$1" ;; esac; shift; done
printf '{"type":"result","is_error":false,"result":"claude-stub-reply","session_id":"%s"}\\n' "$s"
`
    );
    const agy = writeExecutable(root, 'agy', '#!/bin/sh\nprintf agy-stub-reply\n');
    const policy = join(root, 'policy.json');
    writeFileSync(policy, '{}');
    // JSON is YAML, so no quoting rules to get wrong.
    writeFileSync(
      join(archonHome, 'config.yaml'),
      JSON.stringify({
        defaultAssistant: 'claude-cli',
        assistants: {
          'claude-cli': {
            auth: 'subscription',
            claudeBinaryPath: claude,
            supervisorPaths: [sup, jailLib],
          },
          agy: { agyBinaryPath: agy, supervisorPaths: [sup] },
        },
      })
    );
    const sandbox = { os: 'bwrap', policy_path: policy, supervisor_bin: supervisor };
    mkdirSync(join(project, '.archon', 'workflows'), { recursive: true });
    writeFileSync(
      join(project, '.archon', 'workflows', 'plugin-smoke.yaml'),
      JSON.stringify({
        name: 'plugin-smoke',
        description: 'One jailed node per plugin.',
        nodes: [
          { id: 'claude', provider: 'claude-cli', model: 'haiku', prompt: 'hi', sandbox },
          {
            id: 'agy',
            provider: 'agy',
            model: 'stub-model',
            prompt: 'hi',
            sandbox,
            depends_on: ['claude'],
          },
          { id: 'show', bash: 'echo "$claude.output $agy.output"', depends_on: ['agy'] },
        ],
      })
    );

    expect(run([process.execPath, 'scripts/build.ts'], ROOT).code).toBe(0);
    const installed = run(
      [process.execPath, 'scripts/install-local.ts', '--archon-home', archonHome],
      ROOT
    );
    expect(installed.output).toContain('Installed');
    const archon = [process.execPath, join(ARCHON as string, 'packages/cli/src/cli.ts')];
    const added = run([...archon, 'project', 'add', '--folder', '--path', project], project);
    expect([added.code, added.output]).toEqual([0, added.output]);
    const workflow = run(
      [
        ...archon,
        'workflow',
        'run',
        '--workflow',
        'plugin-smoke',
        '--project',
        'project',
        '--no-worktree',
      ],
      project
    );
    const id = /workflow run ([0-9a-f-]{36})/.exec(workflow.output)?.[1] as string;
    const logs = run([...archon, 'workflow', 'logs', id], project);
    // Both replies reached the last node, which quotes what it substitutes.
    expect(logs.output).toContain("'claude-stub-reply' 'agy-stub-reply'");
    expect(workflow.code).toBe(0);

    // The workflow of the README, as written: Archon sets the variables, the plugin expands
    // them, and the last node removes the run's folder.
    const example = readmeExample();
    writeFileSync(
      join(project, '.archon', 'workflows', `${example.name}.yaml`),
      JSON.stringify(example)
    );
    const documented = run(
      [
        ...archon,
        'workflow',
        'run',
        '--workflow',
        example.name,
        '--project',
        'project',
        '--no-worktree',
      ],
      project
    );
    expect([documented.code, documented.output]).toEqual([0, documented.output]);
    // Empty, not missing: the publish node made it, and the cleanup node removed the run.
    expect(readdirSync(join(runtime, 'archon-jail'))).toEqual([]);
  }, 300_000);
}
