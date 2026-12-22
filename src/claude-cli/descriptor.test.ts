import { describe, expect, test } from 'bun:test';
import { providerPluginDescriptorSchema } from '@archon/provider-contract/plugin';
import { z } from 'zod';
import { claudeCliConfigSchema, parseClaudeCliConfig } from './config';
import { descriptor } from './descriptor';

describe('claude-cli descriptor', () => {
  test('is a valid protocol-8 descriptor for id claude-cli', () => {
    expect(providerPluginDescriptorSchema.parse(descriptor)).toEqual(descriptor);
    expect(descriptor).toMatchObject({
      protocol: 8,
      id: 'claude-cli',
      credentials: { kind: 'static', specs: [] },
    });
    expect(descriptor.capabilities).toMatchObject({
      sessionResume: true,
      sandbox: true,
      backgroundWork: 'unobserved',
      tokenReporting: true,
      costReporting: true,
      effortControl: true,
      structuredOutput: 'enforced',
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
      model: 'claude-opus-5-5',
      effort: 'high' as const,
      supervisorBin: 'zai-core-sandbox',
      oauthTokenPath: '~/.config/claude/oauth-token',
    };
    expect(host.safeParse(config).success).toBe(true);
    expect(parseClaudeCliConfig(config)).toEqual(config);
    expect(host.safeParse({ futureField: true }).success).toBe(false);
    expect(claudeCliConfigSchema.safeParse({ effort: 'ultra' }).success).toBe(false);
  });
});
