import type { ProviderCapabilities } from '@archon/provider-contract';

/**
 * What the claude-cli plugin does. Constants, so the descriptor is deterministic. Session
 * resume reuses the jailed HOME; the CLI enforces `--json-schema` itself; `-p` reports cost,
 * tokens, the turn count and the model it ran.
 */
export const CLAUDE_CLI_CAPABILITIES: ProviderCapabilities = {
  backgroundWork: 'unobserved',
  sessionResume: true,
  mcp: false,
  hooks: false,
  skills: false,
  plugins: false,
  agents: false,
  toolRestrictions: false,
  structuredOutput: 'enforced',
  requiresAllPropertiesRequired: false,
  envInjection: true,
  costControl: false,
  costReporting: true,
  tokenReporting: true,
  turnCountReporting: true,
  resolvedModelReporting: true,
  effortControl: true,
  fallbackModel: false,
  sandbox: true,
  settingSources: false,
  nativeTools: false,
  containerExec: false,
};
