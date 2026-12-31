import { z } from 'zod';
import { misconfigured } from '../jail/failure';
import { formatIssues } from '../jail/sandbox';
import { AUTH_MODES } from './auth';

/** Effort values `claude --effort` accepts. */
export const CLAUDE_CLI_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

/**
 * `assistants.claude-cli` in Archon's config, validated by the host against this schema (the
 * descriptor's `configSchema`) and parsed again here. Field names follow the fork's
 * in-process provider, so existing configs keep working.
 */
export const claudeCliConfigSchema = z.strictObject({
  /** Model passed to `claude --model`, e.g. `claude-opus-5-5`. A node's `model` wins. */
  model: z.string().min(1).optional(),
  /** Default `claude --effort`. A node's `effort` wins. */
  effort: z.enum(CLAUDE_CLI_EFFORTS).optional(),
  /**
   * The small model the CLI uses for its own side work, such as reading a page for WebFetch.
   * Default for a relayed run: see `DEFAULT_HELPER_MODEL`. Otherwise the CLI picks it.
   */
  helperModel: z.string().min(1).optional(),
  /** The `claude` binary. Overrides `CLAUDE_BIN_PATH` and PATH. */
  claudeBinaryPath: z.string().min(1).optional(),
  /**
   * How the CLI authenticates. Required, with no default: a turn without it is
   * `misconfigured`. `subscription`: the setup token is handed into the jail, where a step
   * can read it. `api-key`: the key stays on the host and the supervisor relays it, so the jail holds
   * no real credential (needs a supervisor with `--credential`; run `zai-core setup`).
   * `subscription-relay`: the same relay for the setup token. Opt-in: see the README note on
   * Anthropic's terms before using it.
   */
  auth: z.enum(AUTH_MODES).optional(),
  /** The Anthropic API key file (one line, mode 0600) for `auth: api-key`. */
  apiKeyPath: z.string().min(1).optional(),
  /**
   * The `claude setup-token` token file (one line, mode 0600). Default
   * `$CLAUDE_OAUTH_TOKEN_FILE`, then `~/.config/claude/oauth-token`.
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
  /** The plugin's log file. Default `<sessions root>/claude-cli/provider.log`. */
  logFile: z.string().min(1).optional(),
});
export type ClaudeCliConfig = z.output<typeof claudeCliConfigSchema>;

export function parseClaudeCliConfig(raw: Record<string, unknown> | undefined): ClaudeCliConfig {
  const parsed = claudeCliConfigSchema.safeParse(raw ?? {});
  if (!parsed.success) throw misconfigured(`assistants.claude-cli: ${formatIssues(parsed.error)}`);
  return parsed.data;
}
