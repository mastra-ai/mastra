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

const client = (tag: string) => ({ fetch: async () => new Response(tag) });
const readVault = createTool({
  id: 'read-vault',
  description: 'Read through the Vault client',
  execute: async (_, ctx) => (ctx?.vault ? await (await ctx.vault.fetch('https://api.example.com')).text() : 'none'),
});

it('prefers an explicit invocation client over the Mastra resolver', async () => {
  let resolved = 0;
  const mastra = new Mastra({ vault: () => (resolved++, client('resolved')) });
  expect(await readVault.execute!({}, { mastra, vault: client('explicit') })).toBe('explicit');
  expect(resolved).toBe(0);
});

it('passes a statically configured client to tools', async () => {
  expect(await readVault.execute!({}, { mastra: new Mastra({ vault: client('static') }) })).toBe('static');
});
