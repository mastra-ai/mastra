import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { InMemoryStore } from '../../storage/mock';
import {
  Knowledge,
  KnowledgeImporter,
  KnowledgeOwnerRecovery,
  KnowledgeOwnerTransport,
  knowledgeOwnerEndpoint,
} from '../index';
import type { KnowledgeOwnerTicket } from '../index';

async function setup(recovery?: KnowledgeOwnerRecovery) {
  const scope = 'org:acme';
  const transport = new KnowledgeOwnerTransport(recovery);
  const local = vi.fn(async () => 'local'),
    remote = vi.fn(async () => 'remote');
  function source(execute: typeof local) {
    class Source extends KnowledgeImporter({ id: 'mail', label: 'Mail' }) {
      readonly actions = {
        reply: {
          description: 'Reply',
          revision: 'v1',
          inputSchema: z.object({}),
          outputSchema: z.string(),
          timeoutMs: 5000,
          execute,
        },
      };
      async import() {}
    }
    return new Source({ id: 'mail-local', target: `${scope}#thread` });
  }
  const storage = new InMemoryStore();
  const config = {
    storage,
    scopes: { 'org:$orgId': { access: [{ principal: 'self', role: 'owner' as const }] } },
    tools: true,
    importers: [source(local)],
  };
  const kb = new Knowledge({ ...config, ownerTransport: transport });
  const { page } = await kb.upsertPage({ scope, path: 'topic', name: 'Topic' });
  const spec = { instanceId: 'mail-local', definition: 'mail/reply', revision: 'v1', pageId: page.id };
  const updated = await kb.bindAction({ ...spec, owner: 'desk', minimumRole: 'viewer', expectedVersion: page.version });
  const cap = { ...spec, id: updated.actionBindings![0]!.id };
  const call = (service = kb, abortSignal?: AbortSignal) =>
    service.createTools({ principals: [scope] }).knowledge_call!.execute!(
      { ref: page.id, args: {}, reason: 'Preview' },
      { abortSignal },
    );
  function connect(change: (ticket: KnowledgeOwnerTicket) => KnowledgeOwnerTicket = t => t) {
    const link = transport.connect('desk', async ticket => endpoint(change(ticket)));
    const endpoint = knowledgeOwnerEndpoint('desk', link.generation, [cap], [source(remote)], link.redeem);
    return link;
  }
  return { call, local, remote, connect, plain: new Knowledge(config), transport };
}

it('requires the designated channel even with the same implementation available locally', async () => {
  const { call, local, remote, connect, plain } = await setup();
  expect(await call(plain)).toMatchObject({ code: 'unavailable' });
  const link = connect();
  expect(await call()).toMatchObject({ status: 'success', result: 'remote' });
  link.disconnect();
  expect(await call()).toMatchObject({ code: 'unavailable' });
  expect(remote).toHaveBeenCalledTimes(1);
  expect(local).not.toHaveBeenCalled();
});
it('caps the local timeout when the worker clock trails the broker by 50ms', async () => {
  const { call, local, remote, connect } = await setup();
  const now = vi.spyOn(Date, 'now');
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  try {
    connect(ticket => {
      // Only the endpoint's initial clock read is on the worker.
      now.mockReturnValueOnce(ticket.deadline - 5050);
      return ticket;
    });
    expect(await call()).toMatchObject({ status: 'success', result: 'remote' });
    expect(timeout).toHaveBeenCalledWith(5000);
    expect(remote).toHaveBeenCalledTimes(1);
    expect(local).not.toHaveBeenCalled();
  } finally {
    now.mockRestore();
    timeout.mockRestore();
  }
});

it.each(['generation', 'binding', 'revision', 'deadline', 'owner'])(
  'rejects wrong %s before execution',
  async field => {
    const { call, local, remote, connect } = await setup();
    connect(t => {
      if (field === 'deadline') t.deadline = 0;
      else if (field === 'binding') t.capability.id = 'other';
      else if (field === 'revision') t.capability.revision = 'v2';
      else if (field === 'generation') t.generation = 'stale';
      else t.owner = 'other';
      return t;
    });
    expect(await call()).toMatchObject({ code: 'unavailable' });
    expect(remote).not.toHaveBeenCalled();
    expect(local).not.toHaveBeenCalled();
  },
);
it('rejects replay and fences a replaced channel even if it claims success', async () => {
  const { call, local, transport } = await setup();
  let issued = false;
  const link = transport.connect('desk', async t => {
    await link.redeem(t);
    issued = true;
    await expect(link.redeem(t)).rejects.toThrow();
    transport.connect('desk', async () => 'other');
    return 'stale';
  });
  expect(await call()).toMatchObject({ code: 'unavailable' });
  expect(issued).toBe(true);
  expect(local).not.toHaveBeenCalled();
});

async function journal() {
  const store = await new Knowledge({ storage: new InMemoryStore(), scopes: {} }).getStorage();
  expect(() => new KnowledgeOwnerRecovery(store)).toThrow();
  const entries = new Map<string, string>();
  vi.spyOn(store, 'getCapabilities').mockReturnValue({ ...store.getCapabilities(), coordinationV1: true });
  const transaction = store.transaction.bind(store);
  vi.spyOn(store, 'transaction').mockImplementation(fn =>
    transaction(async tx => {
      const spy = vi.spyOn(tx, 'coordination', 'get').mockReturnValue({
        read: async key => entries.get(key) ?? null,
        insert: async (key, value) => {
          if (entries.has(key)) return false;
          entries.set(key, value);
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
  return new KnowledgeOwnerRecovery(store);
}
it('reoffers queued work only to the replacement and rejects late redemption', async () => {
  const recovery = await journal();
  const f = await setup(recovery);
  let old: KnowledgeOwnerTicket | undefined;
  const stale = f.transport.connect('desk', async ticket => {
    old = ticket;
    f.connect();
    return 'stale';
  });
  expect(await f.call()).toMatchObject({ status: 'success', result: 'remote' });
  await expect(stale.redeem(old!)).rejects.toThrow();
  const state = await recovery.inspect(old!.invocationId);
  expect(state.issued).not.toBe(stale.generation);
  expect(state.receipt).toBe(old!.invocationId);
  expect(f.remote).toHaveBeenCalledTimes(1);
  expect(f.local).not.toHaveBeenCalled();
});
it.each(['before', 'after', 'lost', 'replaced'])('fences issuance on interruption: %s', async kind => {
  const recovery = await journal();
  const f = await setup(recovery);
  const controller = new AbortController();
  let id = '';
  const link = f.transport.connect('desk', async t => {
    id = t.invocationId;
    if (kind !== 'before') await link.redeem(t);
    if (kind === 'replaced') f.connect();
    else if (kind === 'lost') throw Error('lost');
    else controller.abort();
    return 'stale';
  });
  const result = await f.call(undefined, controller.signal);
  expect(result).toMatchObject(kind === 'before' ? { code: 'cancelled' } : { status: 'pending' });
  const state = await recovery.inspect(id);
  expect(state.cancelled).toBe(kind === 'before' || kind === 'after');
  expect(state.receipt).toBeUndefined();
  expect(state.issued).toBe(kind === 'before' ? undefined : link.generation);
  await expect(recovery.reconcile(id, 'wrong', 'receipt')).rejects.toThrow();
  if (kind !== 'before') {
    const saved = await recovery.reconcile(id, link.generation, 'receipt');
    expect(await recovery.reconcile(id, link.generation, 'receipt')).toEqual(saved);
    await expect(recovery.reconcile(id, link.generation, 'other')).rejects.toThrow();
  }
  expect(f.local).not.toHaveBeenCalled();
  expect(f.remote).not.toHaveBeenCalled();
});
