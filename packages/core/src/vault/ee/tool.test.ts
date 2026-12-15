import { expect, it } from 'vitest';
import { Mastra } from '../../mastra';
import { InMemoryStore } from '../../storage/mock';
import { createTool } from '../../tools';
import { HmacGrantSigner, StorageVaultStore, VaultEngine } from './index';

it('keeps a tool on its server binding and rejects ungranted hosts', async () => {
  const db = new InMemoryStore();
  await db.init();
  const storage = await db.getStore('vault');
  if (!storage) throw new Error('missing vault');
  const engine = new VaultEngine({
    store: new StorageVaultStore({ storage, encryptionKey: 'e'.repeat(32) }),
    signer: new HmacGrantSigner([{ id: 'key', secret: 'k'.repeat(32) }]),
    onAudit: () => {},
  });
  const binding = await engine.bind({
    orgId: 'org',
    userId: 'user',
    projectId: 'project',
    environmentId: 'env',
    target: { type: 'server', serverId: 'server' },
    delivery: { type: 'remote' },
    proxyUrl: 'https://vault.example.com',
  });
  const tool = createTool({
    id: 'lookup',
    description: 'Look up a record',
    execute: async (_, ctx) => (ctx?.vault ? (await ctx.vault.fetch('https://ungranted.example.com')).status : 0),
  });
  const mastra = new Mastra({
    vault: () => ({
      fetch: (input, init) =>
        engine.fetch({ token: binding.config.env.MASTRA_VAULT_TOKEN, request: new Request(input, init) }),
    }),
  });
  expect(await tool.execute!({}, { mastra })).toBe(403);
  expect(await tool.execute!({}, {})).toBe(0);
});
