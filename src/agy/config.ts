import { z } from 'zod';
import { misconfigured } from '../jail/failure';
import { formatIssues } from '../jail/sandbox';

/**
 * `assistants.agy` in Archon's config, validated by the host against this schema (the
 * descriptor's `configSchema`) and parsed again here. Field names follow the fork's
 * in-process provider, so existing configs keep working.
 */
export const agyConfigSchema = z.strictObject({
  /** Default AGY model, e.g. `gemini-3.6-flash-medium`. A node's `model` wins. */
  model: z.string().min(1).optional(),
  /** AGY CLI binary. Overrides `AGY_BIN_PATH`, `$ARCHON_HOME/vendor/agy/agy` and autodetect. */
  agyBinaryPath: z.string().min(1).optional(),
  /** Value passed to `agy --print-timeout`, e.g. `30s` or `5m0s`. */
  printTimeout: z.string().min(1).optional(),
  /** Extra directories passed as repeated `--add-dir <path>`. */
  additionalDirectories: z.array(z.string().min(1)).optional(),
  /** Pass AGY's own `--sandbox` flag (only outside the OS jail unless `sandbox.enabled`). */
  sandbox: z.boolean().optional(),
  /** Pass `--dangerously-skip-permissions`. */
  dangerouslySkipPermissions: z.boolean().optional(),
  /** Tail AGY's private transcript and stream tool calls (default true). */
  transcriptToolEvents: z.boolean().optional(),
  /**
   * Host AGY login token seeded into a fresh jailed HOME (`~` allowed). Default
   * `~/.gemini/antigravity-cli/antigravity-oauth-token`, else AGY 1.6's
   * `antigravity-oauth-token-unified` next to it, seeded only when one exists; a
   * configured path must exist.
   */
  oauthTokenPath: z.string().min(1).optional(),
  /** Supervisor used when a node's `sandbox` names none. */
  supervisorBin: z.string().min(1).optional(),
  /**
   * Directories (absolute, `~` allowed) whose executables may supervise a jail, besides
   * `supervisorBin`. A node naming any other supervisor is refused.
   */
  supervisorPaths: z.array(z.string().min(1)).optional(),
  /** Run without the OS jail when a node declares none. Off: such a node is refused. */
  allowUnjailed: z.boolean().optional(),
  /**
   * Longest one turn may run, in seconds (default 3600). Independent of the node's budget,
   * `enforcement: report` included.
   */
  maxTurnSeconds: z.number().int().positive().max(2_000_000).optional(),
  /** The plugin's log file. Default `<sessions root>/agy/provider.log`. */
  logFile: z.string().min(1).optional(),
});
export type AgyConfig = z.output<typeof agyConfigSchema>;

/** Parse `assistants.agy`. Invalid config is `misconfigured`: the host validated it already. */
export function parseAgyConfig(raw: Record<string, unknown> | undefined): AgyConfig {
  const parsed = agyConfigSchema.safeParse(raw ?? {});
  if (!parsed.success) throw misconfigured(`assistants.agy: ${formatIssues(parsed.error)}`);
  return parsed.data;
}
