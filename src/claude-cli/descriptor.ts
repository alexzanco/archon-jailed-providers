import {
  PROVIDER_PLUGIN_PROTOCOL,
  type ProviderPluginDescriptor,
  providerPluginDescriptorSchema,
} from '@archon/provider-contract/plugin';
import { z } from 'zod';
import { PLUGIN_VERSION } from '../version';
import { CLAUDE_CLI_CAPABILITIES } from './capabilities';
import { claudeCliConfigSchema } from './config';

export const CLAUDE_CLI_PROVIDER_ID = 'claude-cli';

/** Built from constants only: the host compares it with the install receipt on every spawn. */
export const descriptor: ProviderPluginDescriptor = providerPluginDescriptorSchema.parse({
  protocol: PROVIDER_PLUGIN_PROTOCOL,
  id: CLAUDE_CLI_PROVIDER_ID,
  displayName: 'Claude Code CLI (jailed)',
  version: PLUGIN_VERSION,
  capabilities: CLAUDE_CLI_CAPABILITIES,
  // A `claude setup-token` token from the plugin's own environment or token file; Archon
  // delivers none.
  credentials: { kind: 'static', specs: [] },
  configSchema: z.toJSONSchema(claudeCliConfigSchema, { io: 'input' }),
});
