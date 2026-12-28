import { describe, expect, it } from 'vitest';
import type { MastraCompositeStore } from '../../storage';
import { knowledgeMemoryScopes } from '../declarations';
import { searchKnowledgeExplorerPages } from '../explorer-pages';
import { Knowledge } from '../index';
import { conceptEmbedder, MemoryVector } from './semantic-fixtures';

export function createHostSearchTests(createStore: () => MastraCompositeStore) {
  function setup(semantic = true) {
    const state = { fail: false, calls: 0 };
    const vector = new MemoryVector();
    const knowledge = new Knowledge({
      storage: createStore(),
      scopes: knowledgeMemoryScopes(),
      ...(semantic ? { vector, embedder: conceptEmbedder(state) } : {}),
    });
    return { knowledge, state, vector };
  }

  describe('Knowledge host search', () => {
    it('finds a synonym through the public host API without changing explorer search', async () => {
      const { knowledge } = setup();
      const { page } = await knowledge.upsertPage({
        scope: 'org:acme',
        path: 'refunds',
        name: 'Refund policy',
        body: 'Refunds within thirty days.',
      });
      const input = { query: 'reimbursement', read: 'all' as const };
      expect(await searchKnowledgeExplorerPages(await knowledge.getStorage(), input)).toEqual([]);
      expect((await knowledge.searchPages(input)).map(hit => hit.page.id)).toEqual([page.id]);
    });

    it('preserves keyword results and the explorer default limit without semantic configuration', async () => {
      const { knowledge } = setup(false);
      for (let i = 0; i < 22; i++) {
        await knowledge.upsertPage({
          scope: 'org:acme',
          path: `guide-${i}`,
          name: `Refund guide ${i}`,
          body: 'Refund policy',
        });
      }
      const input = { query: 'refund', read: 'all' as const };
      const expected = await searchKnowledgeExplorerPages(await knowledge.getStorage(), input);
      expect(expected).toHaveLength(20);
      expect(await knowledge.searchPages(input)).toEqual(expected);
      expect(await knowledge.searchPages({ ...input, scopeIds: [] })).toEqual([]);
    });

    it('returns keyword results when the embedder fails', async () => {
      const { knowledge, state } = setup();
      await knowledge.upsertPage({
        scope: 'org:acme',
        path: 'refunds',
        name: 'Refund policy',
        body: 'Refunds within thirty days.',
      });
      state.fail = true;
      const input = { query: 'refund', read: 'all' as const };
      expect(await knowledge.searchPages(input)).toEqual(
        await searchKnowledgeExplorerPages(await knowledge.getStorage(), input),
      );
    });

    it('honors read scopes and explicit scope narrowing for semantic hits', async () => {
      const { knowledge } = setup();
      await knowledge.upsertPage({
        scope: 'org:other',
        path: 'refunds',
        name: 'Other refund',
        body: 'Refund money reimbursement',
      });
      const { page } = await knowledge.upsertPage({
        scope: 'org:acme',
        path: 'refunds',
        name: 'Refund policy',
        body: 'Refunds within thirty days.',
      });
      const read = { addresses: ['org:acme'], prefixes: [], children: [] };
      expect((await knowledge.searchPages({ query: 'reimbursement', read, limit: 1 })).map(hit => hit.page.id)).toEqual(
        [page.id],
      );
      expect(
        (await knowledge.searchPages({ query: 'reimbursement', read: 'all', scopeIds: [page.scopeId] })).map(
          hit => hit.page.id,
        ),
      ).toEqual([page.id]);
      expect(await knowledge.searchPages({ query: 'reimbursement', read: 'all', scopeIds: [] })).toEqual([]);
    });
    it('returns readable notes but not stale notes, deleted pages, or sequence items', async () => {
      const { knowledge } = setup();
      const { page } = await knowledge.upsertPage({ scope: 'org:acme', path: 'ops', name: 'Operations' });
      const note = await knowledge.addNote({ scope: 'org:acme', path: 'ops', text: 'Vacation requests go to HR.' });
      const store = await knowledge.getStorage();
      await store.sequences!.markSequence({ pageId: page.id });
      await store.sequences!.upsertItem({
        sequenceId: page.id,
        externalId: 'calendar',
        occurredAt: new Date(),
        body: 'Vacation calendar',
        writtenBy: 'host',
        resolvedSchema: null,
      });
      await knowledge.reembed();
      const input = { query: 'holiday', read: 'all' as const };
      const hits = await knowledge.searchPages(input);
      expect(hits[0]).toMatchObject({ type: 'note', note: { id: note.id } });
      expect(hits.every(hit => hit.type === 'page' || hit.type === 'note')).toBe(true);
      // Direct storage deletion leaves vectors stale, as can happen after failed vector cleanup.
      await store.removeNote({ id: note.id, deletedBy: 'host', provenance: { author: 'host' } });
      const live = await store.getPage({ id: page.id, read: 'all' });
      await store.deletePage({ id: page.id, expectedVersion: live!.version, deletedBy: 'host' });
      expect(await knowledge.searchPages(input)).toEqual([]);
    });

    it('deduplicates lexical and semantic matches and preserves keyword results on vector failure', async () => {
      const { knowledge, vector } = setup();
      const { page } = await knowledge.upsertPage({ scope: 'org:acme', path: 'refunds', name: 'Refund policy' });
      const input = { query: 'refund', read: 'all' as const };
      expect((await knowledge.searchPages(input)).map(hit => hit.page.id)).toEqual([page.id]);
      vector.query = async () => {
        throw new Error('vector unavailable');
      };
      expect(await knowledge.searchPages(input)).toEqual(
        await searchKnowledgeExplorerPages(await knowledge.getStorage(), input),
      );
    });

    it('starts keyword and vector reads before either finishes', async () => {
      const { knowledge, vector } = setup();
      await knowledge.upsertPage({ scope: 'org:acme', path: 'refunds', name: 'Refund policy' });
      const store = await knowledge.getStorage();
      const deferred = () => {
        let resolve!: () => void;
        const promise = new Promise<void>(done => {
          resolve = done;
        });
        return { promise, resolve };
      };
      const lexicalStarted = deferred();
      const vectorStarted = deferred();
      const release = deferred();
      const lexical = store.searchPages.bind(store);
      const semantic = vector.query.bind(vector);
      store.searchPages = async input => {
        lexicalStarted.resolve();
        await release.promise;
        return lexical(input);
      };
      vector.query = async input => {
        vectorStarted.resolve();
        await release.promise;
        return semantic(input);
      };
      const result = knowledge.searchPages({ query: 'refund', read: 'all' });
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.all([lexicalStarted.promise, vectorStarted.promise]),
          new Promise((_, reject) => {
            timeout = setTimeout(() => reject(new Error('search did not start concurrently')), 2000);
          }),
        ]);
      } finally {
        clearTimeout(timeout);
        release.resolve();
        store.searchPages = lexical;
        vector.query = semantic;
        await result;
      }
      expect(await result).toHaveLength(1);
    });
  });
}
