import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { writePrivateFile } from './capture-fs';
import { providerSessionsRoot } from './os-jail';

/**
 * A prompt is one argument of the CLI, and Linux refuses an argument of 128 KiB or more
 * (`MAX_ARG_STRLEN`, counted in bytes, the closing NUL included). A longer prompt goes to
 * the CLI on stdin, which a supervisor hands into the jail with `run --stdin-file PATH`.
 */
export const MAX_ARGUMENT_BYTES = 128 * 1024 - 1;
/** Above this a prompt goes to stdin, where the CLI reads it. */
export const STDIN_PROMPT_BYTES = 100 * 1024;
/** The first `zai-core` whose supervisor has `run --stdin-file`. */
export const STDIN_FILE_ZAI_CORE_VERSION = '0.11.0';

const PROBE_TIMEOUT_MS = 20_000;

/** Whether the supervisor's `run --help` names `--stdin-file`. */
export function supervisorTakesStdinFile(
  supervisorPath: string,
  env: Record<string, string>
): Promise<boolean> {
  return new Promise(resolve => {
    execFile(
      supervisorPath,
      ['run', '--help'],
      { env, timeout: PROBE_TIMEOUT_MS, killSignal: 'SIGKILL' },
      (_error, stdout) => resolve(stdout.includes('--stdin-file'))
    );
  });
}

/**
 * The prompt in a private file (0600) in a folder of its own below the sessions root,
 * outside every capture root, so no jail can write it. `remove` it after the turn; one left
 * by a killed plugin is pruned with the expired session folders.
 */
export function writePromptFile(
  providerId: string,
  prompt: string
): { path: string; remove(): void } {
  const directory = mkdtempSync(join(providerSessionsRoot(providerId), '.prompt-'));
  const path = join(directory, 'prompt');
  writePrivateFile(path, prompt);
  return { path, remove: () => rmSync(directory, { recursive: true, force: true }) };
}
