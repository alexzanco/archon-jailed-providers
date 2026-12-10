import type { ProviderCapabilities } from '@archon/provider-contract';

/**
 * What the agy plugin does. Constants, so the descriptor is deterministic.
 * Session resume reuses the jailed HOME; structured output is best effort (prompt
 * augmentation plus a lenient parse) and Archon does not re-ask.
 */
export const AGY_CAPABILITIES: ProviderCapabilities = {
  backgroundWork: 'unobserved',
  sessionResume: true,
  mcp: false,
  hooks: false,
  skills: false,
  plugins: false,
  agents: false,
  toolRestrictions: false,
  structuredOutput: 'best-effort',
  requiresAllPropertiesRequired: false,
  envInjection: true,
  costControl: false,
  costReporting: false,
  tokenReporting: true,
  effortControl: false,
  fallbackModel: false,
  sandbox: true,
  settingSources: false,
  nativeTools: false,
  containerExec: false,
};
