import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { HmacGrantSigner, LocalEncryption, Vault } from '@mastra/core/vault/ee';
import { expect, it } from 'vitest';

import { RouteHandlerService } from '../services/route-handler.service';

it('serves Vault routes only when a Vault is configured', async () => {
  const storage = new InMemoryStore();
  await storage.init();
  const vault = new Vault({
    orgId: 'o',
    storage: (await storage.getStore('vault'))!,
    encryption: new LocalEncryption({ keys: [{ id: 'test', secret: 'e'.repeat(32) }] }),
    signer: new HmacGrantSigner([{ id: 'test', secret: 'x'.repeat(32) }]),
  });
  const find = (mastra: Mastra) =>
    new RouteHandlerService(mastra, { mastra }).findRoute('POST', '/vault/requests/submit');

  expect(find(new Mastra({ logger: false }))).toBeUndefined();
  expect(find(new Mastra({ logger: false, vault }))).toMatchObject({ requiresAuth: true });
});
