import { randomUUID } from 'node:crypto';
import { HmacGrantSigner, Vault } from '@internal/auth/vault';
import { expect, it } from 'vitest';
import { WorkOSPipesProvider } from './pipes-provider';
const connectionId = process.env.WORKOS_LIVE_GITHUB_CONNECTION_ID;
it.skipIf(!connectionId)(
  'reads the selected GitHub account through a live WORKOS binding',
  async () => {
    const userId = process.env.WORKOS_LIVE_USER_ID;
    const orgId = process.env.WORKOS_LIVE_ORG_ID;
    const login = process.env.WORKOS_LIVE_GITHUB_LOGIN;
    if (!connectionId || !orgId || !userId || !login)
      throw new Error('Supply the designated live organization, user, connection and expected GitHub login');
    if (!process.env.WORKOS_API_KEY?.startsWith('sk_test_')) throw new Error('Use a staging API key');
    const provider = new WorkOSPipesProvider({ orgId, integration: 'github' });
    const connection = await provider.getConnection({ connectionId, userId });
    expect(connection.integrationId).toBe('github');
    const vault = new Vault({
      connections: [provider],
      signer: new HmacGrantSigner([{ id: 'test', secret: randomUUID() }]),
      onAudit: () => {},
    });
    const binding = await vault.bind({
      target: { type: 'server', id: randomUUID() },
      delivery: { type: 'local' },
      orgId,
      userId,
      proxyUrl: 'http://localhost',
    });
    try {
      await binding.grants.add({ connection, hosts: ['api.github.com'] });
      const res = await vault.fetch({
        token: binding.config.env.MASTRA_VAULT_TOKEN,
        request: new Request('https://api.github.com/user'),
      });
      expect(res.status).toBe(200);
      expect((await res.json()).login === login).toBe(true);
    } finally {
      await binding.revoke();
    }
  },
  30000,
);
