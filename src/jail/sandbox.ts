import { z } from 'zod';
import { expandEnvReferences } from './env-expand';
import { misconfigured } from './failure';
import type { SupervisorSpec } from './os-jail';

/**
 * A node's `sandbox:` value, which reaches the plugin unchanged as `nodeConfig.sandbox`.
 * Upstream has no plugin-validated node options field, so the jail settings ride here
 * (research B0, section (a)2). Unknown keys are refused: a misspelled `polcy_path` must
 * not silently run a node without its policy.
 *
 * `enabled` keeps the CLI's own sandbox flag (agy `--sandbox`) on inside the OS jail.
 * `budget` is the per-turn fuse (`src/fuse/`).
 */
export const jailSandboxSchema = z.strictObject({
  os: z.literal('bwrap'),
  policy_path: z.string().min(1),
  supervisor_bin: z.string().min(1).optional(),
  fail_closed: z.boolean().optional(),
  enabled: z.boolean().optional(),
  budget: z.unknown().optional(),
});
export type JailSandbox = z.infer<typeof jailSandboxSchema>;

export interface ResolvedSandbox {
  /** Present when the node asks for the OS jail (`os: bwrap`). */
  supervisor?: SupervisorSpec;
  /** `sandbox.enabled`, or a bare boolean `sandbox:` (the CLI's own sandbox flag). */
  cliSandbox?: boolean;
  /** The raw `budget` object, validated by the fuse. */
  budget?: unknown;
}

/**
 * Parse and expand a node's `sandbox:`. Anything other than absent, a boolean, or a valid
 * jail object is `misconfigured`, with the zod issues as evidence. `${VAR}` references in
 * `policy_path` and `supervisor_bin` are expanded from the turn env; `supervisor_bin`
 * falls back to the plugin config's `supervisorBin`.
 */
export function resolveSandbox(
  raw: unknown,
  env: Readonly<Record<string, string | undefined>>,
  defaults: { supervisorBin?: string } = {}
): ResolvedSandbox {
  if (raw === undefined || raw === null) return {};
  if (typeof raw === 'boolean') return { cliSandbox: raw };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw misconfigured(`sandbox must be an object; got ${JSON.stringify(raw)}`);
  }
  const record = raw as Record<string, unknown>;
  if (record.os === undefined) {
    // No OS jail requested: only the CLI's own sandbox flag and a budget may be set.
    const rest = z
      .strictObject({ enabled: z.boolean().optional(), budget: z.unknown().optional() })
      .safeParse(record);
    if (!rest.success) throw misconfigured(`sandbox: ${formatIssues(rest.error)}`);
    return {
      ...(rest.data.enabled !== undefined ? { cliSandbox: rest.data.enabled } : {}),
      ...(rest.data.budget !== undefined ? { budget: rest.data.budget } : {}),
    };
  }
  const parsed = jailSandboxSchema.safeParse(record);
  if (!parsed.success) throw misconfigured(`sandbox: ${formatIssues(parsed.error)}`);
  const sandbox = parsed.data;
  const supervisorBin = sandbox.supervisor_bin ?? defaults.supervisorBin;
  if (!supervisorBin) {
    throw misconfigured(
      'sandbox.os=bwrap requires supervisor_bin on the node or supervisorBin in the plugin config'
    );
  }
  return {
    supervisor: {
      policyPath: expandEnvReferences(sandbox.policy_path, env, 'policy_path'),
      supervisorBin: expandEnvReferences(supervisorBin, env, 'supervisor_bin'),
      failClosed: sandbox.fail_closed !== false,
    },
    ...(sandbox.enabled !== undefined ? { cliSandbox: sandbox.enabled } : {}),
    ...(sandbox.budget !== undefined ? { budget: sandbox.budget } : {}),
  };
}

export function formatIssues(error: z.ZodError): string {
  return error.issues
    .map(issue => {
      const path = issue.path.map(String).join('.');
      const keys = issue.code === 'unrecognized_keys' ? ` (${issue.keys.join(', ')})` : '';
      return `${path || '<root>'}: ${issue.message}${keys}`;
    })
    .join('; ');
}
