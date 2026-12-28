import { beforeEach, describe, expect, it } from 'vitest';
import { MastraCompositeStore } from '../../storage';
import { KnowledgeNotFoundError, KnowledgeUnsupportedCapabilityError } from '../../storage/domains/knowledge';
import type { KnowledgeStorage, KnowledgeSequencesStorage } from '../../storage/domains/knowledge';
import { InMemoryStore } from '../../storage/mock';
import { knowledgeMemoryScopes } from '../declarations';
import { Knowledge } from '../index';
import { agentRunContext } from './agent-run-context';

type Result = Record<string, any>;

// What a caller may not do to a hosted store's sequences directly: these change items or hold locks.
const MUTATORS = new Set([
  'markSequence',
  'upsertItem',
  'upsertItems',
  'removeItem',
  'removeItems',
  'lockSequence',
  'purgeItems',
]);

/**
 * A store like a hosted one: the caller can't open transactions or mutate sequences directly, and
 * `createSequencePage` / `writeSequenceItems` run where the data lives (here, on `inner`).
 */
function storeSideSequenceWrites(inner: KnowledgeStorage): KnowledgeStorage {
  const sequences = new Proxy(inner.sequences!, {
    get(target, key) {
      if (typeof key === 'string' && MUTATORS.has(key)) {
        return () => {
          throw new Error(`called ${key} directly`);
        };
      }
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return new Proxy(inner, {
    get(target, key) {
      if (key === 'transaction') return () => Promise.reject(new KnowledgeUnsupportedCapabilityError('transactions'));
      if (key === 'getCapabilities') {
        return () => ({ ...target.getCapabilities(), supportsTransactions: false, supportsSequenceWrites: true });
      }
      if (key === 'sequences') return sequences;
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

describe('sequence writes on a store that runs them itself', () => {
  let inner: KnowledgeStorage;
  let knowledge: Knowledge;

  const as = (agentId: string) => {
    const tools = knowledge.createTools();
    return async (tool: string, input: Record<string, unknown>): Promise<Result> =>
      (await tools[tool]!.execute!(
        input as never,
        agentRunContext(agentId, ['org:acme', 'resource:u-acme']) as never,
      )) as Result;
  };

  beforeEach(async () => {
    inner = (await new InMemoryStore().getStore('knowledge'))!;
    const storage = new MastraCompositeStore({ id: 'remote', domains: { knowledge: storeSideSequenceWrites(inner) } });
    knowledge = new Knowledge({ storage, scopes: knowledgeMemoryScopes(), tools: true });
    (knowledge as any).logger = { warn() {}, debug() {}, info() {}, error() {} };
  });

  it('creates sequence pages and appends, edits, removes and reads items without caller transactions', async () => {
    const sam = as('sam');
    const made = await sam('knowledge_page', {
      op: 'write',
      scope: 'org:acme',
      name: 'Deploys',
      body: 'The deploy log.',
      sequence: { orderBy: 'timeline' },
    });
    expect(await inner.sequences!.getSequence({ pageId: made.page.id })).toMatchObject({ orderBy: 'timeline' });

    const pathMade = await sam('knowledge_page', {
      op: 'write',
      scope: 'org:acme',
      name: 'Ops/Incidents',
      sequence: { orderBy: 'position' },
    });
    expect(await inner.sequences!.getSequence({ pageId: pathMade.page.id })).toMatchObject({ orderBy: 'position' });

    const old = '2026-11-15T09:00:00Z';
    const { item } = await sam('knowledge_sequence', { op: 'append', in: made.page.ref, title: 'v1', occurredAt: old });
    expect(item).toMatchObject({ title: 'v1', version: 1 });

    const edited = await sam('knowledge_sequence', { op: 'edit', item: item.ref, version: 1, title: 'v1.1' });
    expect(edited.item).toMatchObject({ title: 'v1.1', version: 2 });
    const read = await sam('knowledge_read', { page: item.ref });
    expect(read.item).toMatchObject({ title: 'v1.1', version: 2 });
    expect(new Date(read.item.occurredAt).toISOString()).toBe(new Date(old).toISOString());

    expect(await sam('knowledge_sequence', { op: 'remove', item: item.ref, version: 2 })).toEqual({
      removed: item.ref,
    });
    const [stored] = (await inner.sequences!.listItems({ sequenceId: made.page.id, read: 'all' as never, limit: 10 }))
      .items;
    expect(stored).toBeUndefined();
  });

  it("refuses another agent's item as not found", async () => {
    const made = await as('sam')('knowledge_page', {
      op: 'write',
      scope: 'org:acme',
      name: 'Deploys',
      sequence: { orderBy: 'timeline' },
    });
    const { item } = await as('sam')('knowledge_sequence', { op: 'append', in: made.page.ref, title: 'mine' });
    await expect(
      as('pat')('knowledge_sequence', { op: 'edit', item: item.ref, version: 1, title: 'x' }),
    ).rejects.toThrow(/not found/i);
    await expect(as('pat')('knowledge_sequence', { op: 'remove', item: item.ref, version: 1 })).rejects.toThrow(
      /not found/i,
    );
  });
});

describe('KnowledgeStorage.writeSequenceItems', () => {
  let store: KnowledgeStorage;
  let sequences: KnowledgeSequencesStorage;
  let scopeId: string;
  let pageId: string;

  const item = (externalId: string, writtenBy: string, title: string) => ({
    externalId,
    occurredAt: new Date('2025-11-15T09:30:00Z'),
    title,
    body: null,
    links: null,
    properties: null,
    type: null,
    writtenBy,
    resolvedSchema: null,
  });

  beforeEach(async () => {
    store = (await new InMemoryStore().getStore('knowledge'))!;
    sequences = store.sequences!;
    const { scope } = await store.materializeScope({
      address: 'org:acme',
      declaration: 'org:$orgId',
      name: 'Acme',
      provenance: { author: 'host' },
    });
    scopeId = scope.id;
    const page = await store.createSequencePage({
      page: { parentId: scopeId, key: 'log', name: 'Log', body: '', provenance: { author: 'host' } },
      sequence: { orderBy: 'timeline' },
    });
    pageId = page.id;
    await store.writeSequenceItems({
      pageId,
      read: 'all',
      expect: { scopeId },
      write: { op: 'upsert', items: [item('a', 'agent:sam', 'first')] },
    });
  });

  it('writes and returns the page ref', async () => {
    const written = await store.writeSequenceItems({
      pageId,
      read: 'all',
      expect: { scopeId, itemSchema: null, item: { externalId: 'a', type: null, writtenBy: 'agent:sam' } },
      write: { op: 'upsert', items: [{ ...item('a', 'agent:sam', 'second'), expectedVersion: 1 }] },
    });
    expect(written.ref).toBe('org:acme#log');
    expect(written.results[0]).toMatchObject({ status: 'updated', item: { title: 'second', version: 2 } });
  });

  it('refuses a page that moved to another scope, writing nothing', async () => {
    await expect(
      store.writeSequenceItems({
        pageId,
        read: 'all',
        expect: { scopeId: 'elsewhere' },
        write: { op: 'upsert', items: [item('b', 'agent:sam', 'x')] },
      }),
    ).rejects.toMatchObject({ name: 'KnowledgeConflictError', message: expect.stringMatching(/moved or was removed/) });
    expect((await sequences.getItemsByExternalId({ sequenceId: pageId, externalIds: ['b'] })).size).toBe(0);
  });

  it('refuses when the item schema changed', async () => {
    await expect(
      store.writeSequenceItems({
        pageId,
        read: 'all',
        expect: { scopeId, itemSchema: 'deploys' },
        write: { op: 'upsert', items: [item('b', 'agent:sam', 'x')] },
      }),
    ).rejects.toMatchObject({ name: 'KnowledgeConflictError', message: expect.stringMatching(/item schema changed/) });
  });

  it("refuses another writer's item unless any writer is accepted", async () => {
    const remove = (writer: { writtenBy: string } | { anyWriter: true }) =>
      store.writeSequenceItems({
        pageId,
        read: 'all',
        expect: { scopeId, item: { externalId: 'a', type: null, ...writer } },
        write: { op: 'remove', items: [{ externalId: 'a', writtenBy: 'agent:pat' }] },
      });
    await expect(remove({ writtenBy: 'agent:pat' })).rejects.toBeInstanceOf(KnowledgeNotFoundError);
    const removed = await remove({ anyWriter: true });
    expect(removed.results[0]).toMatchObject({ status: 'removed' });
  });
});
