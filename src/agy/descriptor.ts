import {
  PROVIDER_PLUGIN_PROTOCOL,
  type ProviderPluginDescriptor,
  providerPluginDescriptorSchema,
} from '@archon/provider-contract/plugin';
import { z } from 'zod';
import { PLUGIN_VERSION } from '../version';
import { AGY_CAPABILITIES } from './capabilities';
import { agyConfigSchema } from './config';

export const AGY_PROVIDER_ID = 'agy';

/** Built from constants only: the host compares it with the install receipt on every spawn. */
export const descriptor: ProviderPluginDescriptor = providerPluginDescriptorSchema.parse({
  protocol: PROVIDER_PLUGIN_PROTOCOL,
  id: AGY_PROVIDER_ID,
  displayName: 'Antigravity CLI (jailed)',
  version: PLUGIN_VERSION,
  capabilities: AGY_CAPABILITIES,
  // AGY authenticates with its own CLI login (the seeded token file); Archon delivers none.
  credentials: { kind: 'static', specs: [] },
  configSchema: z.toJSONSchema(agyConfigSchema, { io: 'input' }),
});
