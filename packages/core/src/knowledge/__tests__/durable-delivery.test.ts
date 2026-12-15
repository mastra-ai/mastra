import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { expect, it, vi } from 'vitest';
import { Agent } from '../../agent/agent';
import { MockMemory } from '../../memory/mock';
import { InMemoryStore } from '../../storage/mock';
import { Knowledge, KnowledgeSignalProvider, coordinateKnowledge, knowledgeInbox } from '../index';

async function setup(destination = 'desk', correlation?: string) {
  const kb = new Knowledge({ storage: new InMemoryStore(), scopes: { 'docs:$id': {} } });
  const store = await kb.getStorage();
  const { page } = await kb.upsertPage({ scope: 'docs:test', path: 'root/item', name: 'item' });
  const ledger = new Map<string, string>();
  const read = vi.fn(async (k: string) => ledger.get(k) ?? null);
  const denied = new Set<string>();
  const transaction = store.transaction.bind(store);
  vi.spyOn(store, 'getCapabilities').mockReturnValue({ ...store.getCapabilities(), coordinationV1: true });
  vi.spyOn(store, 'transaction').mockImplementation(fn =>
    transaction(async tx => {
      const spy = vi.spyOn(tx, 'coordination', 'get').mockReturnValue({
        read,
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
  const audience = (principal: string) => ({ principal, destination });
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
        outbox: { authorize, correlation, recipients: names.map(audience) },
      },
    );
  return { page, inbox, send, denied, read, kb, store };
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

it('reconciles repeated gaps without losing later entries or reviving acknowledged ones', async () => {
  const { inbox, send, denied } = await setup();
  const i = inbox('reader');
  await send('a', 'reader');
  const first = await i.next();
  const before = await i.watermark();
  await i.expireReplay();
  expect(await i.replay(0)).toEqual({ status: 'gap' });
  await send('b', 'reader');
  await i.expireReplay();
  expect(await i.reconcile(before)).toEqual({ status: 'gap' });
  const mark = await i.watermark();
  await send('c', 'reader');
  const recovered = await i.reconcile(mark);
  expect(recovered).toMatchObject({ status: 'ok', high: 2, rows: [first, { state: 'queued' }] });
  expect(await i.replay(mark)).toMatchObject({ status: 'ok', high: 3, rows: [{ state: 'queued' }] });
  await expect(i.replay(4)).rejects.toThrow(/cursor/);
  await expect(i.reconcile(-1)).rejects.toThrow(/watermark/);
  await i.acknowledge(first!.id);
  expect(await i.reconcile(mark)).toMatchObject({ rows: [{ state: 'queued' }] });
  denied.add('reader');
  expect(await i.reconcile(mark)).toMatchObject({ rows: [] });
  expect(await i.replay(mark)).toMatchObject({ rows: [] });
});

it('persists a generic idle hint, fences revoked recipients and bounds retries and feedback', async () => {
  const resourceId = 'owner',
    threadId = 'thread';
  const memory = new MockMemory();
  await memory.createThread({ resourceId, threadId });
  const bridge = new KnowledgeSignalProvider({
    resourceId,
    threadId,
    scopes: [],
    ifActive: 'deliver',
    ifIdle: 'persist',
  });
  const agent = new Agent({
    id: 'delivery',
    name: 'delivery',
    instructions: 'test',
    model: new MockLanguageModelV2({}),
    memory,
  });
  bridge.connect(agent);
  const sent = vi.spyOn(agent, 'sendSignal');
  const { inbox, send, denied } = await setup(bridge.destination, 'cycle');
  const i = inbox('reader');
  await send('a', 'reader');
  const first = (await i.next())!;
  denied.add('reader');
  expect(await bridge.wake(i, first.id)).toBe(false);
  expect(sent).not.toHaveBeenCalled();
  denied.clear();
  for (let n = 0; n < 3; n++) expect(await bridge.wake(i, first.id)).toBe(true);
  expect(await bridge.wake(i, first.id)).toBe(false);
  expect(await i.next()).toEqual(first);
  expect(sent.mock.calls[0][0]).toEqual({ type: 'reactive', id: first.id, contents: 'Check your Knowledge inbox.' });
  await i.acknowledge(first.id);
  await send('b', 'reader');
  const second = (await i.next())!;
  expect(await bridge.wake(i, second.id)).toBe(false);
  expect(sent).toHaveBeenCalledTimes(3);
  expect(await i.next()).toEqual(second);
});

it('does not resurrect suppressed delivery after reauthorization and retention expiry', async () => {
  const { inbox, send, denied } = await setup();
  const i = inbox('reader');
  await send('a', 'reader');
  const id = (await i.next())!.id;
  denied.add('reader');
  expect(await i.next()).toBeUndefined();
  denied.clear();
  const mark = await i.expireReplay();
  expect(await i.read(id)).toBeUndefined();
  expect(await i.reconcile(mark)).toEqual({ status: 'ok', high: mark, rows: [] });
});

it('does not scan unrelated active or removed subscriptions when enqueueing', async () => {
  const { kb, inbox, send, read, page } = await setup();
  const other = await kb.upsertPage({ scope: 'docs:other', path: 'other', name: 'Other' });
  const i = inbox('reader');
  await send('before');
  const baseline = read.mock.calls.length;
  for (let n = 0; n < 100; n++) {
    await i.subscribe(String(n), { depth: 'page', operations: [], target: other.page.id });
    if (n % 2) await i.unsubscribe(String(n));
  }
  read.mockClear();
  await send('after');
  expect(read).toHaveBeenCalledTimes(baseline);
  await i.subscribe('scope', { target: page.scopeId, depth: 'scope', operations: ['edit'] });
  await i.subscribe('item', { target: page.id, depth: 'page', operations: ['edit'] });
  const receipt = await send('matched');
  expect(await i.replay(0)).toMatchObject({ status: 'ok', rows: [{ event: receipt.id }, { event: receipt.id }] });
});

it('commits a coordinated deletion without delivering a missing reference', async () => {
  const { store, page, inbox } = await setup();
  const i = inbox('reader');
  await i.subscribe('item', { depth: 'page', operations: [], target: page.id });
  const authorize = async () => true;
  const result = await coordinateKnowledge(
    store,
    { key: 'remove', operation: 'remove', caller: 'one', target: page.id, version: page.version, args: {} },
    {
      policyRevision: '1',
      authorize,
      outbox: { authorize, recipients: [{ principal: 'reader', destination: 'desk' }] },
      apply: async tx => {
        await tx.deletePage({ id: page.id, expectedVersion: page.version, deletedBy: 'one' });
        return 'removed';
      },
    },
  );
  expect(result.result).toBe('removed');
  expect(await i.watermark()).toBe(0);
});
