import { describe, expect, it } from 'vitest';

// Importing from the package entry point exercises the generated barrel at
// src/providers/index.ts, which assembles PROVIDERS declaratively from each
// generated provider module's exported registration const.
import { PROVIDERS } from '../index.js';

describe('shipped provider registry', () => {
  it('collects every provider whose directory exists under src/providers', () => {
    const integrationIds = PROVIDERS.map(p => p.integrationId).sort();
    // Extend this list when generated provider branches land.
    expect(integrationIds).toEqual([
      'anthropic',
      'clerk',
      'confluence',
      'discord',
      'elevenlabs',
      'exa',
      'figma',
      'fireflies',
      'github',
      'gitlab',
      'google-analytics',
      'google-calendar',
      'google-docs',
      'google-drive',
      'google-mail',
      'google-sheet',
      'hubspot',
      'incident-io',
      'jira',
      'linear',
      'microsoft-excel',
      'microsoft-powerpoint',
      'microsoft-teams',
      'microsoft-word',
      'notion',
      'one-drive',
      'openai',
      'outlook',
      'posthog',
      'resend',
      'sendgrid',
      'sharepoint-online',
      'slack',
      'snowflake',
      'stripe',
      'supabase',
      'twitter-v2',
      'workday-oauth',
      'workos',
      'zendesk',
    ]);
  });

  it('gives every provider the required registration fields', () => {
    for (const provider of PROVIDERS) {
      expect(provider.integrationId).toMatch(/^[a-z0-9][a-z0-9-]*$/);
      expect(provider.envVar).toMatch(/^MASTRA_[A-Z0-9_]+_CONNECTION_ID$/);
      expect(provider.transport).not.toBe('mcp');
      if (provider.transport !== 'mcp') expect(typeof provider.createTools).toBe('function');
    }
  });
});
