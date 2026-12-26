import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { coordinateKnowledge, Knowledge, knowledgeInbox } from '@mastra/core/knowledge';
import { expect, it } from 'vitest';
import { LibSQLStore } from '../../index';

it('recovers a subscribed delivery after reopen and commits deletion without a stale reference', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'delivery-'));
  const config = { id: 'test', url: pathToFileURL(join(dir, 'test.db')).href };
  let storage = new LibSQLStore(config);
  const authorize = async () => true;
  const audience = { principal: 'reader', destination: 'desk' };
  const open = async () => {
    await storage.init();
    const kb = new Knowledge({ storage, scopes: { 'docs:$id': {} } });
    const store = await kb.getStorage();
    return { kb, store, inbox: knowledgeInbox(store, audience, authorize) };
  };
  try {
    const first = await open();
    const { page } = await first.kb.upsertPage({ scope: 'docs:test', path: 'item', name: 'Item' });
    await first.inbox.subscribe('watch', { target: page.id, depth: 'page', operations: [] });
    const command = { key: 'a', caller: 'owner', target: page.id, version: page.version, operation: 'check', args: {} };
    const handlers = { policyRevision: '1', authorize, outbox: { authorize } };
    const receipt = await coordinateKnowledge(first.store, command, { ...handlers, apply: async () => null });
    await storage.close();
    storage = new LibSQLStore(config);
    const { store, inbox } = await open();
    const row = await inbox.next();
    expect(row?.event).toBe(receipt.id);
    const remove = () =>
      coordinateKnowledge(
        store,
        { ...command, key: 'b', operation: 'delete' },
        {
          ...handlers,
          apply: async tx => {
            await tx.deletePage({ id: page.id, expectedVersion: page.version, deletedBy: 'owner' });
            return 'deleted';
          },
        },
      );
    const deleted = await remove();
    expect(deleted.result).toBe('deleted');
    expect(await remove()).toEqual(deleted);
    expect(await inbox.watermark()).toBe(1);
    expect(await inbox.read(row!.id)).toBeUndefined();
    expect(await inbox.next()).toBeUndefined();
  } finally {
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});
