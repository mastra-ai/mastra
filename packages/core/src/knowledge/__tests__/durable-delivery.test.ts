import { expect, it, vi } from 'vitest';
import { InMemoryStore } from '../../storage/mock';
import { Knowledge, coordinateKnowledge, knowledgeInbox } from '../index';

async function setup() {
  const kb = new Knowledge({ storage: new InMemoryStore(), scopes: { 'docs:$id': {} } });
  const store = await kb.getStorage();
  const { page } = await kb.upsertPage({ scope: 'docs:test', path: 'root/item', name: 'item' });
  const ledger = new Map<string, string>();
  const denied = new Set<string>();
  const transaction = store.transaction.bind(store);
  vi.spyOn(store, 'getCapabilities').mockReturnValue({ ...store.getCapabilities(), coordinationV1: true });
  vi.spyOn(store, 'transaction').mockImplementation(fn =>
    transaction(async tx => {
      const spy = vi.spyOn(tx, 'coordination', 'get').mockReturnValue({
        read: async k => ledger.get(k) ?? null,
        insert: async (k, v) => {
          if (ledger.has(k)) return false;
          ledger.set(k, v);
          return true;
        },
      });
      try {
        return await fn(tx);
      } finally {
        spy.mockRestore();
      }
    }),
  );
  const audience = (principal: string) => ({ principal, destination: 'desk' });
  const authorize = async (_: unknown, a: { principal: string }, target: string) =>
    !denied.has(a.principal) && !denied.has(target);
  const inbox = (name: string) => knowledgeInbox(store, audience(name), authorize);
  const send = (key: string, ...names: string[]) =>
    coordinateKnowledge(
      store,
      { key, operation: 'edit', caller: 'one', target: page.id, version: page.version, args: {} },
      {
        policyRevision: '1',
        authorize: async () => true,
        apply: async () => null,
        outbox: { authorize, recipients: names.map(audience) },
      },
    );
  return { page, inbox, send, denied };
}
it('redelivers a stable reference until seen, independently of resolution', async () => {
  const { page, inbox, send } = await setup();
  const i = inbox('one');
  await i.subscribe('watch', { target: page.parentId!, depth: 'subtree', operations: ['edit'] });
  const receipt = await send('a', 'two', 'two');
  await send('a', 'two');
  await send('b');
  const row = (await i.next())!;
  expect(row.event).toBe(receipt.id);
  expect(await i.next()).toEqual(row);
  expect(await inbox('two').read(row.id)).toBeUndefined();
  expect(await inbox('two').next()).toMatchObject({ event: receipt.id });
  expect(await i.resolve(row.id)).toBe(false);
  expect(await i.acknowledge(row.id)).toBe(true);
  expect(await i.read(row.id)).toMatchObject({ state: 'seen' });
  expect(await i.resolve(row.id)).toBe(true);
  expect(await i.read(row.id)).toMatchObject({ state: 'resolved' });
  expect((await i.next())!.event).not.toBe(receipt.id);
});
it('filters by depth and operation and suppresses withdrawn subscriptions', async () => {
  const { page, inbox, send } = await setup();
  const i = inbox('one');
  await i.subscribe('exact', { target: page.parentId!, depth: 'page', operations: [] });
  await i.subscribe('other', { target: page.id, depth: 'page', operations: ['add'] });
  await send('a');
  expect(await i.next()).toBeUndefined();
  await i.subscribe('scope', { target: page.scopeId, depth: 'scope', operations: [] });
  await send('b');
  expect(await i.next()).toBeDefined();
  await i.unsubscribe('scope');
  expect(await i.next()).toBeUndefined();
});
it('rechecks visibility at enqueue, delivery, read and acknowledgment', async () => {
  const { inbox, send, denied } = await setup();
  const i = inbox('a');
  denied.add('a');
  await send('a', 'a');
  denied.clear();
  expect(await i.next()).toBeUndefined();
  await send('b', 'a');
  const row = (await i.next())!;
  denied.add('a');
  expect(await i.read(row.id)).toBeUndefined();
  expect(await i.acknowledge(row.id)).toBe(false);
  expect(await i.next()).toBeUndefined();
});
it('rejects unqualified storage', async () => {
  const kb = new Knowledge({ storage: new InMemoryStore(), scopes: { 'docs:$id': {} } });
  await expect(
    knowledgeInbox(await kb.getStorage(), { principal: 'one', destination: 'desk' }, async () => true).next(),
  ).rejects.toThrow(/ledger/);
});
