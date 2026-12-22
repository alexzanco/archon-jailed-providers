import { describe, expect, test } from 'bun:test';
import { providerPluginDescriptorSchema } from '@archon/provider-contract/plugin';
import { z } from 'zod';
import { agyConfigSchema, parseAgyConfig } from './config';
import { descriptor } from './descriptor';

describe('agy descriptor', () => {
  test('is a valid protocol-8 descriptor for id agy', () => {
    expect(providerPluginDescriptorSchema.parse(descriptor)).toEqual(descriptor);
    expect(descriptor).toMatchObject({
      protocol: 8,
      id: 'agy',
      credentials: { kind: 'static', specs: [] },
    });
    expect(descriptor.capabilities).toMatchObject({
      sessionResume: true,
      sandbox: true,
      backgroundWork: 'unobserved',
      tokenReporting: true,
      structuredOutput: 'best-effort',
      envInjection: true,
    });
  });

  test('is deterministic', async () => {
    const again = await import(`./descriptor?again=${Date.now()}`);
    expect(JSON.stringify(again.descriptor)).toBe(JSON.stringify(descriptor));
  });

  test('its config schema accepts what the host validates and refuses unknown keys', () => {
    const host = z.fromJSONSchema(descriptor.configSchema as z.core.JSONSchema.BaseSchema);
    const config = {
      model: 'gemini-3.6-flash-medium',
      printTimeout: '5m0s',
      dangerouslySkipPermissions: true,
      supervisorBin: 'zai-core-sandbox',
      oauthTokenPath: '~/.gemini/antigravity-cli/antigravity-oauth-token',
    };
    expect(host.safeParse(config).success).toBe(true);
    expect(parseAgyConfig(config)).toEqual(config);
    expect(host.safeParse({ futureField: true }).success).toBe(false);
    expect(agyConfigSchema.safeParse({ printTimeout: 20 }).success).toBe(false);
  });
});
