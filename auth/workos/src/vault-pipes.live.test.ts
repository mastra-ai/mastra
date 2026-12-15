/* oxlint-disable no-restricted-imports -- integration test runs a real Mastra tool */
import { Mastra } from '@mastra/core';
import { MASTRA_NORMALIZED_USER_KEY, RequestContext } from '@mastra/core/request-context';
import { createTool } from '@mastra/core/tools';
import { Vault } from '@mastra/core/vault/ee';
import { expect, it } from 'vitest';
import { WorkOSPipesSource } from './vault-pipes';

const userId = process.env.WORKOS_LIVE_USER_ID;

it.skipIf(!userId)(
  'reads the designated staging user’s GitHub login through Pipes',
  async () => {
    if (!userId || !process.env.WORKOS_API_KEY?.startsWith('sk_test_') || !process.env.WORKOS_CLIENT_ID) {
      throw new Error('Set staging WorkOS credentials and WORKOS_LIVE_USER_ID');
    }
    const vault = new Vault({ sources: [new WorkOSPipesSource()] });
    const githubUser = createTool({
      id: 'github-user',
      description: 'Get the signed-in GitHub login',
      execute: async (_, context) => {
        if (!context?.vault) throw new Error('Vault is not configured');
        const response = await context.vault.fetch('https://api.github.com/user');
        if (!response.ok) throw new Error(`GitHub request failed: ${response.status}`);
        return (await response.json()).login;
      },
    });
    const mastra = new Mastra({ vault, tools: { githubUser } });
    const orgId = 'local-pipes-test';
    await vault.addGrant({
      orgId,
      owner: { kind: 'user', id: userId },
      label: 'GitHub',
      hosts: ['api.github.com'],
      credential: { type: 'source', source: 'workos-pipes', params: { provider: 'github' } },
    });
    const requestContext = new RequestContext();
    requestContext.set(MASTRA_NORMALIZED_USER_KEY, { id: userId });
    requestContext.set('organizationId', orgId);
    const login = await githubUser.execute!({}, { requestContext, mastra });
    expect(typeof login === 'string' && login.length > 0).toBe(true);
  },
  30000,
);
