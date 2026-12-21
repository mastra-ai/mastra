import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Knowledge } from '@mastra/core/knowledge';
import { KnowledgeConflictError } from '@mastra/core/storage';
import { afterAll, describe, expect, it, vi } from 'vitest';

import {
  conceptEmbedder,
  MemoryVector,
} from '../../../../../../packages/core/src/knowledge/__tests__/semantic-fixtures';
import { LibSQLStore } from '../../index';

const dir = mkdtempSync(join(tmpdir(), 'knowledge-delete-scope-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function setup(id: string, vector?: MemoryVector, embedder = conceptEmbedder({ fail: false, calls: 0 })) {
  const storage = new LibSQLStore({ id, url: `file:${join(dir, `${id}.db`)}` });
  const knowledge = new Knowledge({
    storage,
    ...(vector ? { vector, embedder } : {}),
    tools: true,
    scopes: { 'docs:$orgId': { access: [{ principal: 'self', role: 'owner' }] } },
  });
  const { page } = await knowledge.upsertPage({
    scope: 'docs:acme',
    path: 'guide/install',
    name: 'Install',
    body: 'Old installation guide',
  });
  const store = await knowledge.getStorage();
  const [scope] = await store.getScopesByAddress(['docs:acme']);
  expect(scope).toBeDefined();
  expect(page.scopeId).toBe(scope!.id);
  return { knowledge, store, scope: scope!, page };
}

describe('host-only Knowledge scope deletion on LibSQL', () => {
  it('deletes a parent scope after its child scope retires', async () => {
    const { knowledge, store } = await setup('retired-child');
    const { scope } = await store.materializeScope({
      address: 'docs:parent',
      declaration: 'docs:$orgId',
      name: 'Parent',
      provenance: { author: 'host' },
      children: [{ address: 'docs:parent/internal', declaration: 'docs:$orgId/internal', name: 'Internal' }],
    });
    const child = (await store.listChildScopes({ parentId: scope.id })).pages[0]!;
    expect(await store.countChildScopes({ parentIds: [scope.id], read: 'all' })).toEqual({ [scope.id]: 1 });
    await store.retireScope({ id: child.id, expectedVersion: child.version, deletedBy: 'host' });
    expect(await store.listChildScopes({ parentId: scope.id })).toMatchObject({ pages: [] });
    expect(await store.countChildScopes({ parentIds: [scope.id], read: 'all' })).toEqual({ [scope.id]: 0 });
    expect(await knowledge.deleteScope({ scope: 'docs:parent', expectedPages: 1 })).toMatchObject({
      status: 'completed',
      deleted: 1,
      kept: 0,
    });
    expect(await store.getScopesByAddress(['docs:parent'])).toEqual([]);
  });

  it('refreshes incoming links after deletion and recreation', async () => {
    const { knowledge, store, page } = await setup('incoming-links');
    const source = await knowledge.upsertPage({
      scope: 'docs:other',
      path: 'source',
      name: 'Source',
      body: 'See [[docs:acme#guide/install]].',
    });
    expect(await store.listPageLinks({ pageIds: [source.page.id], read: 'all' })).toHaveLength(1);
    await knowledge.deleteScope({ scope: 'docs:acme', expectedPages: 3, author: 'host:test' });
    expect(await store.listPageLinks({ pageIds: [source.page.id], read: 'all' })).toEqual([]);
    const fresh = await knowledge.upsertPage({ scope: 'docs:acme', path: 'guide/install', name: 'Install' });
    expect(fresh.page.id).not.toBe(page.id);
    expect(await store.listPageLinks({ pageIds: [source.page.id], read: 'all' })).toEqual([
      { fromPageId: source.page.id, toPageId: fresh.page.id, kind: 'body', count: 1 },
    ]);
  });

  it('scans confirmed children only once more across deletion batches', async () => {
    const { knowledge, store, scope } = await setup('bounded-batches');
    for (let index = 0; index < 498; index++) {
      await store.createPage({ parentId: scope.id, name: `Page ${index}`, provenance: { author: 'host:test' } });
    }
    const transaction = store.transaction.bind(store);
    const counts: number[] = [];
    const transactions = vi.spyOn(store, 'transaction').mockImplementation(fn =>
      transaction(async tx => {
        const pages = vi.spyOn(tx, 'listChildPages');
        const scopes = vi.spyOn(tx, 'listChildScopes');
        try {
          return await fn(tx);
        } finally {
          counts.push(pages.mock.calls.length, scopes.mock.calls.length);
          pages.mockRestore();
          scopes.mockRestore();
        }
      }),
    );
    try {
      await knowledge.deleteScope({ scope: 'docs:acme', expectedPages: 501, author: 'host:test' });
      expect(counts.length).toBeGreaterThanOrEqual(4);
      expect(Math.max(...counts)).toBeLessThanOrEqual(500);
    } finally {
      transactions.mockRestore();
    }
  }, 60_000);

  it('uses the host author when none is supplied', async () => {
    const { knowledge } = await setup('default-author');
    expect(await knowledge.deleteScope({ scope: 'docs:acme', expectedPages: 3 })).toMatchObject({
      status: 'completed',
      deletedBy: 'host',
      deleted: 3,
    });
  });

  it('excludes retired scopes from declaration changes', async () => {
    const { knowledge, store, scope } = await setup('retired-declarations');
    await knowledge.deleteScope({ scope: 'docs:acme', expectedPages: 3 });
    expect(await store.listScopeDeclarations()).toEqual([]);
    const check = vi.fn();
    expect(await store.renameScopeDeclaration({ from: 'docs:$orgId', to: 'docs:$tenantId', check })).toBe(0);
    expect((await store.getPage({ id: scope.id, read: 'all' }))?.declaration).toBe('docs:$orgId');
  });

  it('returns a missing-scope refusal without changing existing pages', async () => {
    const { knowledge, store, page } = await setup('missing-refusal');
    await expect(
      knowledge.deleteScope({ scope: 'docs:missing', expectedPages: 0, author: 'host:test' }),
    ).resolves.toEqual({ status: 'refused', reason: 'scope_missing', expectedPages: 0 });
    expect(await store.getPage({ id: page.id, read: 'all' })).toEqual(page);
  });
  it('refuses a different expected scope identity without changing pages', async () => {
    const { knowledge, store, scope, page } = await setup('expected-identity');
    await expect(
      knowledge.deleteScope({
        scope: 'docs:acme',
        expectedScopeId: 'another-scope',
        expectedPages: 3,
        author: 'host:test',
      }),
    ).resolves.toEqual({ status: 'refused', reason: 'scope_changed', expectedPages: 3 });
    expect((await store.getScopesByAddress(['docs:acme']))[0]?.id).toBe(scope.id);
    expect(await store.getPage({ id: page.id, read: 'all' })).toEqual(page);
  });

  it.each([false, true])('hides deleted content when vector cleanup fails: %s', async failDeletes => {
    const vector = new MemoryVector();
    const { knowledge, page } = await setup(`vectors_${failDeletes}`, vector);
    const tools = knowledge.createTools({ principals: ['docs:acme'] });
    await tools.knowledge_note!.execute!(
      { op: 'add', page: page.id, text: 'Refund by reimbursement' } as never,
      {} as never,
    );
    await tools.knowledge_page!.execute!(
      { op: 'write', scope: 'docs:acme', key: 'log', name: 'Refund log', sequence: { orderBy: 'timeline' } } as never,
      {} as never,
    );
    await tools.knowledge_sequence!.execute!(
      { op: 'append', in: 'docs:acme#log', body: 'Refund completed' } as never,
      { agent: { agentId: 'scope-delete-test' } } as never,
    );
    const before = vector.sources();
    expect(before.some(id => id.startsWith('note:'))).toBe(true);
    expect(before.some(id => id.startsWith('item:'))).toBe(true);
    expect(before.some(id => !id.startsWith('note:') && !id.startsWith('item:'))).toBe(true);
    const search = () => tools.knowledge_search!.execute!({ query: 'refund' } as never, {} as never);
    expect(await search()).not.toMatchObject({ results: [] });
    vector.failDeletes = failDeletes;
    await knowledge.deleteScope({ scope: 'docs:acme', expectedPages: 4, author: 'host:test' });
    if (failDeletes) expect(vector.ids().length).toBeGreaterThan(0);
    else expect(vector.ids()).toEqual([]);
    expect(await search()).toMatchObject({ results: [] });
  });

  it('omits deleted content when an in-flight embedding finishes after cleanup', async () => {
    const vector = new MemoryVector();
    const embedder = conceptEmbedder({ fail: false, calls: 0 });
    if (embedder.specificationVersion !== 'v2') throw new Error('Expected the v2 test embedder');
    const { knowledge, page } = await setup('late-embedding', vector, embedder);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const doEmbed = embedder.doEmbed.bind(embedder);
    const pendingEmbed = vi.spyOn(embedder, 'doEmbed').mockImplementationOnce(async input => {
      entered.resolve();
      await release.promise;
      return doEmbed(input);
    });
    const write = knowledge.upsertPage({
      scope: 'docs:acme',
      path: 'guide/install',
      name: 'Refund',
      body: 'Reimbursement guide',
    });
    try {
      await entered.promise;
      await knowledge.deleteScope({ scope: 'docs:acme', expectedPages: 3, author: 'host:test' });
      expect(vector.ids()).toEqual([]);
    } finally {
      release.resolve();
      await write;
      pendingEmbed.mockRestore();
    }
    expect(vector.sources()).not.toContain(`page:${page.id}`);
    expect(vector.ids()).toEqual([]);
    const tools = knowledge.createTools({ principals: ['docs:acme'] });
    expect(await tools.knowledge_search!.execute!({ query: 'refund' } as never, {} as never)).toMatchObject({
      results: [],
    });
  });

  it('keeps scope deletion out of agent tools even for an owner', async () => {
    const { knowledge, store, scope, page } = await setup('agent-refusal');
    const tools = knowledge.createTools({ principals: ['docs:acme'] });
    expect(Object.keys(tools)).not.toContain('knowledge_delete_scope');
    await expect(
      tools.knowledge_page!.execute!({ op: 'delete', page: scope.id } as never, {} as never),
    ).rejects.toThrow(/scope/i);
    expect((await store.getPage({ id: page.id, read: 'all' }))?.deletedAt).toBeFalsy();
    expect((await store.getScopesByAddress(['docs:acme']))[0]?.id).toBe(scope.id);
    await expect(
      knowledge.deleteScope({ scope: 'docs:acme', expectedPages: 3, author: 'host:test' }),
    ).resolves.toMatchObject({ deleted: 3 });
  });
  it('retires the scope identity and records the original deletion target', async () => {
    const { knowledge, store, scope, page } = await setup('retire');
    const result = await knowledge.deleteScope({ scope: 'docs:acme', expectedPages: 3, author: 'host:test' });
    expect(result).toMatchObject({
      scope: 'docs:acme',
      scopeId: scope.id,
      deletedBy: 'host:test',
      deleted: 3,
      kept: 0,
    });
    expect(await store.getScopesByAddress(['docs:acme'])).toEqual([]);
    expect((await store.getPage({ id: page.id, read: 'all' }))?.deletedAt).toBeTruthy();

    const fresh = await knowledge.upsertPage({ scope: 'docs:acme', path: 'new', name: 'New page' });
    expect(fresh.page.scopeId).not.toBe(scope.id);
    const live = await store.listPages({ scopeId: fresh.page.scopeId, read: 'all' });
    expect(live.pages.map(p => p.id)).toEqual([fresh.page.id]);
  });

  it('keeps nested scopes, their descendants and their ancestors', async () => {
    const { knowledge, store, scope, page } = await setup('nested');
    const { scope: child } = await store.materializeScope({
      address: 'team:nested',
      declaration: 'team:$teamId',
      name: 'Nested team',
      parentId: page.id,
      provenance: { author: 'host:test' },
    });
    const nestedPage = await store.createPage({
      parentId: child.id,
      name: 'Nested content',
      provenance: { author: 'host:test' },
    });
    const sibling = await knowledge.upsertPage({ scope: 'docs:acme', path: 'disposable', name: 'Disposable' });
    const result = await knowledge.deleteScope({ scope: 'docs:acme', expectedPages: 1, author: 'host:test' });
    expect(result).toMatchObject({ deleted: 1, kept: 5, scopeId: scope.id });
    expect((await store.getPage({ id: sibling.page.id, read: 'all' }))?.deletedAt).toBeTruthy();
    for (const id of [scope.id, page.parentId!, page.id, child.id, nestedPage.id]) {
      const kept = await store.getPage({ id, read: 'all' });
      expect(kept).not.toBeNull();
      expect(kept?.deletedAt).toBeFalsy();
    }
    expect((await store.getScopesByAddress(['docs:acme']))[0]?.id).toBe(scope.id);
  });

  it.each([new Error('interrupted between batches'), new KnowledgeConflictError('remaining-page')])(
    'retries after a committed batch fails with %s',
    async failure => {
      const { knowledge, store, scope } = await setup(`recovery_${failure.name}`);
      for (let index = 0; index < 498; index++) {
        await store.createPage({ parentId: scope.id, name: `Page ${index}`, provenance: { author: 'host:test' } });
      }
      const transaction = store.transaction.bind(store);
      const calls = vi.spyOn(store, 'transaction').mockImplementationOnce(transaction).mockRejectedValueOnce(failure);
      try {
        await expect(
          knowledge.deleteScope({ scope: 'docs:acme', expectedPages: 501, author: 'host:test' }),
        ).rejects.toBe(failure);
        expect(calls).toHaveBeenCalledTimes(2);
      } finally {
        calls.mockRestore();
      }
      expect((await store.getScopesByAddress(['docs:acme']))[0]?.id).toBe(scope.id);
      expect((await store.listPages({ scopeId: scope.id, read: 'all' })).pages).toEqual([]);
      await expect(
        knowledge.deleteScope({ scope: 'docs:acme', expectedPages: 1, author: 'host:retry' }),
      ).resolves.toMatchObject({ deleted: 1, kept: 0, scopeId: scope.id });
      expect(await store.getScopesByAddress(['docs:acme'])).toEqual([]);
    },
    60_000,
  );

  it.each(['address', 'child'] as const)(
    'keeps retired history host-only after recreation with a %s grant',
    async grant => {
      const { knowledge, store, scope } = await setup(`history_${grant}`);
      const { scope: parent } = await store.materializeScope({
        address: 'org:parent',
        declaration: 'org:$orgId',
        name: 'Parent',
        provenance: { author: 'host:test' },
      });
      await store.materializeScope({
        address: 'docs:acme',
        declaration: 'docs:$orgId',
        name: 'Docs',
        parentId: parent.id,
        provenance: { author: 'host:test' },
      });
      const read = {
        addresses: grant === 'address' ? ['docs:acme'] : [],
        prefixes: [],
        children: grant === 'child' ? [{ declaration: 'docs:$orgId', parentId: parent.id }] : [],
      };
      const before = await store.listPageActivity({ read, scopeId: scope.id });
      expect(before.events.length).toBeGreaterThan(0);
      await knowledge.deleteScope({ scope: 'docs:acme', expectedPages: 3, author: 'host:test' });
      const { scope: fresh } = await store.materializeScope({
        address: 'docs:acme',
        declaration: 'docs:$orgId',
        name: 'New docs',
        parentId: parent.id,
        provenance: { author: 'host:test' },
      });
      expect(fresh.id).not.toBe(scope.id);
      const historical = await store.listPageActivity({ read: 'all', scopeId: scope.id, limit: 100 });
      expect(historical.events.map(event => event.id)).toEqual(
        expect.arrayContaining(before.events.map(event => event.id)),
      );
      expect((await store.listPageActivity({ read, scopeId: scope.id })).events).toEqual([]);
      expect((await store.listPageActivity({ read, scopeId: fresh.id })).events.length).toBeGreaterThan(0);
    },
  );

  it('refuses a stale confirmation without changing any page', async () => {
    const { knowledge, store, scope, page } = await setup('count');
    await expect(knowledge.deleteScope({ scope: 'docs:acme', expectedPages: 2, author: 'host:test' })).resolves.toEqual(
      { status: 'refused', reason: 'count_changed', expectedPages: 2, actualPages: 3 },
    );
    expect((await store.getScopesByAddress(['docs:acme']))[0]?.id).toBe(scope.id);
    expect((await store.getPage({ id: page.id, read: 'all' }))?.deletedAt).toBeFalsy();
    expect((await store.listPages({ scopeId: scope.id, read: 'all' })).pages).toHaveLength(2);
  });
});
