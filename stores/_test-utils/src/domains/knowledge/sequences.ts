import { Knowledge, knowledgeMemoryScopes } from '@mastra/core/knowledge';
import type { KnowledgeStorage, KnowledgeSequencesStorage, KnowledgeReadScope } from '@mastra/core/storage';
import {
  KnowledgeNotFoundError,
  KnowledgeSchemaRequiredError,
  KnowledgeSequenceItemInvalidError,
  KnowledgeSequenceItemPropertiesError,
  KnowledgeSequenceItemVersionError,
  KnowledgeSequenceNotFoundError,
  KnowledgeSequenceOrderByChangeError,
  KnowledgeSequencePageItemError,
  KnowledgeSequencePurgeRefusedError,
  KnowledgeSequenceSchemaInvalidError,
  KnowledgeSequenceTooManyChildrenError,
  knowledgeItemTypeHidden,
  MAX_KNOWLEDGE_SEQUENCE_ITEM_STAMPS,
  MAX_KNOWLEDGE_SEQUENCE_JSON_DEPTH,
  MAX_KNOWLEDGE_SEQUENCE_MARK_CHILDREN,
  MastraCompositeStore,
} from '@mastra/core/storage';
import { describe, expect, it } from 'vitest';

const host = { author: 'host' };
const importer = 'importer:slack';
const at = (minute: number) => new Date(Date.UTC(2026, 10, 23, 12, minute));

function sequencesOf(store: KnowledgeStorage): KnowledgeSequencesStorage {
  const sequences = store.sequences;
  if (!sequences) throw new Error('store has no sequence storage');
  return sequences;
}

/**
 * The sequence item contract every Knowledge store implements (r437 step 2): idempotent upsert by
 * `(sequenceId, externalId)`, edits ordered by `editedAt`, tombstones, `(occurredAt, id)` cursor
 * reads both ways, thread reads, visibility through the sequence page, and bounded purge.
 *
 * `createStore` returns a fresh, initialized store per call.
 */
export function createKnowledgeSequenceTests(createStore: () => Promise<KnowledgeStorage>): void {
  describe('knowledge sequence storage contract', () => {
    async function setup() {
      const store = await createStore();
      const { scope } = await store.materializeScope({
        address: 'org:acme',
        declaration: 'org:$orgId',
        name: 'Acme',
        provenance: host,
      });
      const { scope: other } = await store.materializeScope({
        address: 'org:other',
        declaration: 'org:$orgId',
        name: 'Other',
        provenance: host,
      });
      const page = await store.createPage({ parentId: scope.id, key: 'general', name: '#general', provenance: host });
      const sequences = sequencesOf(store);
      expect(await sequences.markSequence({ pageId: page.id })).toEqual({ status: 'created' });
      const item = (externalId: string, minute: number, extra: Record<string, unknown> = {}) =>
        sequences.upsertItem({
          resolvedSchema: null,
          sequenceId: page.id,
          externalId,
          occurredAt: at(minute),
          body: `message ${externalId}`,
          writtenBy: importer,
          ...extra,
        });
      return { store, scope, other, page, sequences, item };
    }

    const acme = { addresses: ['org:acme'], prefixes: [], children: [] };

    it.each([
      { explicit: true, operation: 'create' },
      { explicit: false, operation: 'create' },
      { explicit: true, operation: 'move' },
      { explicit: false, operation: 'move' },
    ])('serializes $operation and item placement with explicit position $explicit', async ({ explicit, operation }) => {
      const { store, scope, sequences } = await setup();
      const page = await store.createPage({ parentId: scope.id, name: 'Ordered', provenance: host });
      const incoming =
        operation === 'move'
          ? await store.createPage({ parentId: scope.id, name: 'Incoming', provenance: host })
          : null;
      await sequences.markSequence({ pageId: page.id, orderBy: 'position' });
      const placement = explicit ? { position: 'a1' } : {};
      const light = sequences.upsertItem({
        sequenceId: page.id,
        externalId: 'light',
        body: 'Light',
        ...placement,
        writtenBy: importer,
        resolvedSchema: null,
      });
      await Promise.resolve();
      const child = incoming
        ? store.movePage({
            id: incoming.id,
            expectedVersion: incoming.version,
            parentId: page.id,
            ...placement,
            provenance: host,
          })
        : store.createPage({ parentId: page.id, name: 'Child', ...placement, provenance: host });
      const results = await Promise.allSettled([light, child]);
      const { items } = await sequences.listItems({ sequenceId: page.id, read: 'all', limit: 100 });
      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(explicit ? 1 : 2);
      expect(items).toHaveLength(explicit ? 1 : 2);
      expect(new Set(items.map(item => item.position)).size).toBe(items.length);
    });

    it('marks a live page a sequence once, and refuses a deleted one', async () => {
      const { store, scope, page, sequences } = await setup();
      expect(await sequences.markSequence({ pageId: page.id })).toEqual({ status: 'unchanged' });
      expect(await sequences.listSequenceSummaries({ read: 'all', pageIds: [page.id, scope.id] })).toEqual([
        { pageId: page.id, orderBy: 'timeline', itemCount: 0 },
      ]);

      const gone = await store.createPage({ parentId: scope.id, name: 'Gone', provenance: host });
      await store.deletePage({ id: gone.id, expectedVersion: gone.version, deletedBy: 'host' });
      await expect(sequences.markSequence({ pageId: gone.id })).rejects.toBeInstanceOf(KnowledgeNotFoundError);
      await expect(sequences.markSequence({ pageId: 'no-such-page' })).rejects.toBeInstanceOf(KnowledgeNotFoundError);
    });

    it('summarises sequences with their order and live item count, leaving other pages out', async () => {
      const { store, scope, page, sequences, item } = await setup();
      await item('a', 1);
      await item('b', 2);
      await item('reply', 3, { externalParentId: 'a' });
      await item('gone', 4);
      await sequences.removeItem({ sequenceId: page.id, externalId: 'gone', writtenBy: importer });
      await store.createPage({ parentId: page.id, name: 'Child page', provenance: host });
      const steps = await store.createPage({ parentId: scope.id, key: 'steps', name: 'Steps', provenance: host });
      await sequences.markSequence({ pageId: steps.id, orderBy: 'position' });
      const plain = await store.createPage({ parentId: scope.id, key: 'plain', name: 'Plain', provenance: host });

      // Deleted items aren't counted; nested items and page items are. Input order is kept.
      expect(
        await sequences.listSequenceSummaries({ read: 'all', pageIds: [steps.id, plain.id, page.id, 'no-such-page'] }),
      ).toEqual([
        { pageId: steps.id, orderBy: 'position', itemCount: 0 },
        { pageId: page.id, orderBy: 'timeline', itemCount: 4 },
      ]);
      expect(await sequences.listSequenceSummaries({ read: 'all', pageIds: [] })).toEqual([]);
    });

    it('refuses items for a page that is not a sequence', async () => {
      const { store, scope, sequences } = await setup();
      const plain = await store.createPage({ parentId: scope.id, name: 'Plain', provenance: host });
      await expect(
        sequences.upsertItem({
          resolvedSchema: null,
          sequenceId: plain.id,
          externalId: '1',
          occurredAt: at(0),
          body: 'x',
          writtenBy: importer,
        }),
      ).rejects.toBeInstanceOf(KnowledgeSequenceNotFoundError);
    });

    it('creates an item, then is inert on an identical replay', async () => {
      const { item } = await setup();
      const created = await item('1', 0, { editedAt: null });
      expect(created.status).toBe('created');
      expect(created.item).toMatchObject({
        externalId: '1',
        body: 'message 1',
        version: 1,
        title: null,
        links: [],
        properties: null,
        type: null,
        editedAt: null,
        deletedAt: null,
        writtenBy: importer,
      });
      expect(created.item.occurredAt?.getTime()).toBe(at(0).getTime());
      // Items carry no message-shaped fields; a source's author or thread goes in typed properties.
      expect(created.item).not.toHaveProperty('author');
      expect(created.item).not.toHaveProperty('externalParentId');
      const replay = await item('1', 0);
      expect(replay).toEqual({ status: 'unchanged', item: created.item });
    });

    it('applies a newer edit in place and ignores an older one', async () => {
      const { item } = await setup();
      const created = await item('1', 0);
      const edited = await item('1', 0, { body: 'edited', editedAt: at(5) });
      expect(edited.status).toBe('updated');
      expect(edited.item).toMatchObject({ id: created.item.id, body: 'edited', version: 2 });
      expect(edited.item.editedAt?.getTime()).toBe(at(5).getTime());
      expect(edited.item.writtenAt.getTime()).toBe(created.item.writtenAt.getTime());

      const older = await item('1', 0, { body: 'first edit', editedAt: at(3) });
      expect(older).toMatchObject({ status: 'ignored', reason: 'stale', item: { body: 'edited', version: 2 } });
      const unedited = await item('1', 0, { body: 'message 1' });
      expect(unedited).toMatchObject({ status: 'ignored', reason: 'stale', item: { body: 'edited' } });
    });

    it('writes or removes an item only at the expected version, and reports the current one on a miss', async () => {
      const { page, sequences, item } = await setup();
      const created = await item('1', 0);
      const stale = item('1', 0, { body: 'late', editedAt: at(1), expectedVersion: 2 });
      await expect(stale).rejects.toBeInstanceOf(KnowledgeSequenceItemVersionError);
      await expect(stale).rejects.toMatchObject({ externalId: '1', expectedVersion: 2, currentVersion: 1 });
      await expect(item('new', 0, { expectedVersion: 1 })).rejects.toMatchObject({
        externalId: 'new',
        currentVersion: null,
      });
      expect(await sequences.getItemsByExternalId({ sequenceId: page.id, externalIds: ['new'] })).toEqual(new Map());

      const edited = await item('1', 0, { body: 'edited', editedAt: at(1), expectedVersion: created.item.version });
      expect(edited.item).toMatchObject({ body: 'edited', version: 2 });
      const remove = (expectedVersion: number) =>
        sequences.removeItem({ sequenceId: page.id, externalId: '1', writtenBy: importer, expectedVersion });
      await expect(remove(1)).rejects.toMatchObject({ expectedVersion: 1, currentVersion: 2 });
      expect((await item('1', 0, { body: 'edited', editedAt: at(1) })).status).toBe('unchanged');
      expect(await remove(2)).toMatchObject({ status: 'removed', item: { version: 3 } });
    });

    it('logs one sequence-updated event per write call that changed an item, when asked', async () => {
      const { store, page, sequences, item } = await setup();
      const agent = { author: 'agent:sam' };
      const events = async () =>
        (await store.listPageActivity({ read: acme, pageId: page.id })).events.filter(
          event => event.action === 'sequence-updated',
        );

      await item('quiet', 0);
      expect(await events()).toEqual([]);

      const created = await item('1', 1, { activity: agent });
      expect(await events()).toMatchObject([{ action: 'sequence-updated', pageId: page.id, provenance: agent }]);

      expect((await item('1', 1, { activity: agent })).status).toBe('unchanged');
      await expect(
        item('1', 1, { body: 'late', editedAt: at(2), expectedVersion: 9, activity: agent }),
      ).rejects.toBeInstanceOf(KnowledgeSequenceItemVersionError);
      expect(await events()).toHaveLength(1);

      await sequences.removeItem({
        sequenceId: page.id,
        externalId: '1',
        writtenBy: 'agent:sam',
        expectedVersion: created.item.version,
        activity: agent,
      });
      expect(await events()).toHaveLength(2);
      await sequences.removeItem({ sequenceId: page.id, externalId: '1', writtenBy: 'agent:sam', activity: agent });
      expect(await events()).toHaveLength(2);
    });

    it('keeps a deleted item deleted on replay unless restored', async () => {
      const { item, sequences, page } = await setup();
      const created = await item('1', 0);
      const removed = await sequences.removeItem({ sequenceId: page.id, externalId: '1', writtenBy: importer });
      expect(removed).toMatchObject({ status: 'removed', item: { id: created.item.id, body: null, version: 2 } });
      expect(removed.status === 'removed' && removed.item.deletedAt).toBeInstanceOf(Date);
      expect(await sequences.removeItem({ sequenceId: page.id, externalId: '1', writtenBy: importer })).toMatchObject({
        status: 'unchanged',
      });
      expect(await sequences.removeItem({ sequenceId: page.id, externalId: 'nope', writtenBy: importer })).toEqual({
        status: 'missing',
      });

      expect(await item('1', 0)).toMatchObject({ status: 'ignored', reason: 'deleted', item: { body: null } });
      const restored = await item('1', 0, { restore: true });
      expect(restored).toMatchObject({
        status: 'updated',
        item: { id: created.item.id, body: 'message 1', deletedAt: null, version: 3 },
      });
    });

    it('keeps external IDs that differ only by case apart', async () => {
      const { item } = await setup();
      const lower = await item('abc', 0);
      const upper = await item('ABC', 1);
      expect(upper.status).toBe('created');
      expect(upper.item.id).not.toBe(lower.item.id);
    });

    it('reads a range newest first and oldest first, by cursor, with since and until', async () => {
      const { item, sequences, page } = await setup();
      for (let minute = 0; minute < 7; minute++) await item(`m${minute}`, minute);
      const read = async (order: 'asc' | 'desc', extra: Record<string, unknown> = {}) => {
        const seen: string[] = [];
        let cursor: string | undefined;
        do {
          const result = await sequences.listItems({
            sequenceId: page.id,
            read: 'all',
            order,
            limit: 3,
            ...extra,
            ...(cursor ? { cursor } : {}),
          });
          seen.push(...result.items.map(e => e.externalId));
          cursor = result.nextCursor ?? undefined;
        } while (cursor);
        return seen;
      };
      expect(await read('desc')).toEqual(['m6', 'm5', 'm4', 'm3', 'm2', 'm1', 'm0']);
      expect(await read('asc')).toEqual(['m0', 'm1', 'm2', 'm3', 'm4', 'm5', 'm6']);
      expect(await read('asc', { since: at(2), until: at(5) })).toEqual(['m2', 'm3', 'm4']);
      const first = await sequences.listItems({ sequenceId: page.id, read: 'all', limit: 7 });
      expect(first.nextCursor).toBeNull();
    });

    it('orders items at the same time by id, and a cursor stays put when more arrive at that time', async () => {
      const { item, sequences, page } = await setup();
      const ids = [];
      for (const name of ['a', 'b', 'c']) ids.push((await item(name, 1)).item.id);
      const first = await sequences.listItems({ sequenceId: page.id, read: 'all', order: 'asc', limit: 2 });
      expect(first.items.map(e => e.id)).toEqual([...ids].sort().slice(0, 2));
      await item('d', 1);
      await item('early', 0);
      const tied = (await sequences.listItems({ sequenceId: page.id, read: 'all', order: 'asc', limit: 10 })).items
        .filter(e => e.externalId !== 'early')
        .map(e => e.id);
      expect(tied).toEqual([...tied].sort());
      expect(tied.slice(0, 2)).toEqual(first.items.map(e => e.id));
      const rest = await sequences.listItems({
        sequenceId: page.id,
        read: 'all',
        order: 'asc',
        limit: 10,
        cursor: first.nextCursor!,
      });
      expect(rest.items.map(e => e.id)).toEqual(tied.slice(2));
      expect(rest.items.map(e => e.externalId)).toContain('d');
    });

    it('reads items only through a live sequence page readable under the read scope, which follows a move', async () => {
      const { store, item, sequences, page, other } = await setup();
      await item('1', 0);
      const list = (read: Parameters<KnowledgeSequencesStorage['listItems']>[0]['read']) =>
        sequences.listItems({ sequenceId: page.id, read, limit: 10 }).then(r => r.items.length);
      expect(await list(acme)).toBe(1);
      expect(await list({ addresses: ['org:other'], prefixes: [], children: [] })).toBe(0);
      // A cursor for the other ordering must not reveal how a sequence the caller can't read is ordered.
      await expect(
        sequences.listItems({
          sequenceId: page.id,
          read: { addresses: ['org:other'], prefixes: [], children: [] },
          limit: 10,
          cursor: 'pa_x',
        }),
      ).resolves.toEqual({ items: [], nextCursor: null });

      const moved = await store.movePage({
        id: page.id,
        expectedVersion: page.version,
        parentId: other.id,
        provenance: host,
      });
      expect(await list(acme)).toBe(0);
      expect(await list({ addresses: ['org:other'], prefixes: [], children: [] })).toBe(1);

      await store.deletePage({ id: moved.id, expectedVersion: moved.version, deletedBy: 'host' });
      expect(await list('all')).toBe(0);
      await expect(item('2', 1)).rejects.toBeInstanceOf(KnowledgeSequenceNotFoundError);
    });

    it('stores its own copy of a removal date', async () => {
      const { item, sequences, page } = await setup();
      const { item: written } = await item('1', 0);

      const deletedAt = at(5);
      await sequences.removeItem({ sequenceId: page.id, externalId: '1', writtenBy: importer, deletedAt });
      deletedAt.setTime(0);
      const removed = await sequences.getItem({ sequenceId: page.id, id: written.id, read: 'all' });
      expect(removed?.deletedAt?.getTime()).toBe(at(5).getTime());
    });

    it('gets one item by store id through its readable sequence, deleted ones included', async () => {
      const { store, item, sequences, page, scope } = await setup();
      const { item: one } = await item('1', 0);
      const get = (
        read: Parameters<KnowledgeSequencesStorage['getItem']>[0]['read'],
        id = one.id,
        sequenceId = page.id,
      ) => sequences.getItem({ sequenceId, id, read });
      expect(await get(acme)).toEqual(one);
      expect(await get({ addresses: ['org:other'], prefixes: [], children: [] })).toBeNull();
      expect(await get(acme, 'no-such-item')).toBeNull();
      const plain = await store.createPage({ parentId: scope.id, name: 'Plain', provenance: host });
      expect(await get(acme, one.id, plain.id)).toBeNull();

      await sequences.removeItem({ sequenceId: page.id, externalId: '1', writtenBy: importer });
      expect(await get(acme)).toMatchObject({ id: one.id, body: null, deletedAt: expect.any(Date) });

      const live = await store.getPage({ id: page.id, read: 'all' });
      await store.deletePage({ id: page.id, expectedVersion: live!.version, deletedBy: 'host' });
      expect(await get('all')).toBeNull();
    });

    it('refuses a purge with an invalid cutoff or batch size, and purges nothing', async () => {
      const { store, item, sequences, page } = await setup();
      await item('1', 0);
      await item('2', 1);
      await store.deletePage({ id: page.id, expectedVersion: page.version, deletedBy: 'host' });
      const cutoff = new Date(Date.now() + 60_000);
      for (const input of [
        { deletedBefore: new Date(Number.NaN), limit: 2 },
        { deletedBefore: cutoff, limit: 0 },
        { deletedBefore: cutoff, limit: -1 },
        { deletedBefore: cutoff, limit: 1.5 },
        { deletedBefore: cutoff, limit: Number.NaN },
      ]) {
        await expect(sequences.purgeItems({ sequenceId: page.id, ...input })).rejects.toBeInstanceOf(RangeError);
      }
      // Both items are still stored: the first valid purge removes them.
      const purged = await sequences.purgeItems({ sequenceId: page.id, deletedBefore: cutoff, limit: 10 });
      expect(purged.purgedIds).toHaveLength(2);
      expect(purged.done).toBe(true);
    });

    it('purges a deleted sequence in bounded batches, and refuses a live one or one deleted after the cutoff', async () => {
      const { store, item, sequences, page } = await setup();
      for (let minute = 0; minute < 5; minute++) await item(`m${minute}`, minute);
      await expect(
        sequences.purgeItems({ sequenceId: page.id, deletedBefore: new Date(Date.now() + 60_000), limit: 2 }),
      ).rejects.toBeInstanceOf(KnowledgeSequencePurgeRefusedError);

      const before = new Date(Date.now() - 60_000);
      await store.deletePage({ id: page.id, expectedVersion: page.version, deletedBy: 'host' });
      // Deleting hides the items; the mark stays until the purge drops it.
      expect((await sequences.listSequenceSummaries({ read: 'all', pageIds: [page.id] })).map(s => s.pageId)).toEqual([
        page.id,
      ]);
      expect(await sequences.listItems({ sequenceId: page.id, read: 'all', limit: 10 })).toEqual({
        items: [],
        nextCursor: null,
      });
      await expect(
        sequences.purgeItems({ sequenceId: page.id, deletedBefore: before, limit: 2 }),
      ).rejects.toBeInstanceOf(KnowledgeSequencePurgeRefusedError);

      const cutoff = new Date(Date.now() + 60_000);
      const purged: string[] = [];
      let done = false;
      let calls = 0;
      while (!done) {
        const result = await sequences.purgeItems({ sequenceId: page.id, deletedBefore: cutoff, limit: 2 });
        expect(result.purgedIds.length).toBeLessThanOrEqual(2);
        purged.push(...result.purgedIds);
        done = result.done;
        expect(++calls).toBeLessThan(10);
      }
      expect(new Set(purged).size).toBe(5);
      expect(await sequences.listSequenceSummaries({ read: 'all', pageIds: [page.id] })).toEqual([]);
      expect(await sequences.listItems({ sequenceId: page.id, read: 'all', limit: 10, includeDeleted: true })).toEqual({
        items: [],
        nextCursor: null,
      });
    });

    it('matches typed item properties before ranking and resumes ties inside the read scope', async () => {
      const { store, other, sequences, item } = await setup();
      const properties = { 'a.b': 'eu', edition: 2, published: true, retired: null };
      for (const [i, mismatch] of [
        { edition: '2' },
        { published: 1 },
        { 'a.b': 'EU' },
        { retired: 'null' },
      ].entries()) {
        await item(`wrong${i}`, 3, { body: 'release launch', properties: { ...properties, ...mismatch } });
      }
      await item('missing', 3, { body: 'release launch', properties: { 'a.b': 'eu', edition: 2, published: true } });
      const hidden = await store.createPage({ parentId: other.id, name: 'Other', provenance: host });
      await sequences.markSequence({ pageId: hidden.id });
      await sequences.upsertItem({
        sequenceId: hidden.id,
        externalId: 'hidden',
        resolvedSchema: null,
        body: 'release launch',
        properties,
        occurredAt: at(4),
        writtenBy: importer,
      });
      for (const id of ['one', 'two', 'three']) await item(id, 1, { body: 'release', properties });
      const input = { query: 'release launch', read: acme, properties, limit: 2 };
      const first = await sequences.searchItems(input);
      expect(first).toHaveLength(2);
      const next = { ...input, cursor: first[1]!.id };
      await item('new', 5, { body: 'release launch', properties });
      const second = await sequences.searchItems(next);
      expect(second).toHaveLength(1);
      expect([...first, ...second].map(row => row.externalId).sort()).toEqual(['one', 'three', 'two']);
      expect(await sequences.searchItems({ ...next, read: { addresses: [], prefixes: [], children: [] } })).toEqual([]);
    });

    it.each([
      ['a NUL character', '\u0000'],
      ['half of a surrogate pair', '\ud800'],
    ])('searches items for a property holding %s', async (_, odd) => {
      const { sequences, item } = await setup();
      const code = JSON.stringify(odd).slice(3, -1);
      // The last two are how a store might write the character it can't hold.
      for (const text of ['', '\ufffd', `\uf8ff${code}`, `\u0001${code}`]) {
        await item(`plain-${text}`, 1, { body: 'release', properties: { note: `a${text}b` } });
      }
      const input = { query: 'release', read: acme, properties: { note: `a${odd}b` }, limit: 2 };
      expect(await sequences.searchItems(input)).toEqual([]);
    });

    it.each(['a\\u0000b', 'a\\ud800b', 'C:\\udata', 'C:\\udb12x'])(
      'finds an item by the property text %s, where the backslash is ordinary text',
      async note => {
        const { sequences, item } = await setup();
        await item('escaped', 1, { body: 'release', properties: { note } });
        const found = await sequences.searchItems({ query: 'release', read: acme, properties: { note }, limit: 2 });
        expect(found.map(row => row.externalId)).toEqual(['escaped']);
      },
    );

    it('searches item bodies by word, ranked by words matched then newest, within readable sequences', async () => {
      const { store, scope, other, page, sequences, item } = await setup();
      await item('old-both', 1, { body: 'Deploy failed: the Postgres migration timed out' });
      await item('new-one', 5, { body: 'postgres is back up' });
      await item('newer-one', 6, { body: 'Who owns the deploy runbook?' });
      await item('nothing', 7, { body: 'lunch?' });
      await item('gone', 8, { body: 'postgres deploy notes' });
      await sequences.removeItem({ sequenceId: page.id, externalId: 'gone', writtenBy: importer });

      const hidden = await store.createPage({ parentId: other.id, key: 'secret', name: '#secret', provenance: host });
      await sequences.markSequence({ pageId: hidden.id });
      await sequences.upsertItem({
        resolvedSchema: null,
        sequenceId: hidden.id,
        externalId: 'h1',
        occurredAt: at(9),
        body: 'postgres deploy secrets',
        writtenBy: importer,
      });

      const ids = (items: { externalId: string }[]) => items.map(e => e.externalId);
      expect(ids(await sequences.searchItems({ query: 'Postgres DEPLOY', read: acme, limit: 10 }))).toEqual([
        'old-both',
        'newer-one',
        'new-one',
      ]);
      // A hidden sequence can't take a slot ahead of the limit.
      expect(ids(await sequences.searchItems({ query: 'postgres deploy', read: acme, limit: 1 }))).toEqual([
        'old-both',
      ]);
      expect(ids(await sequences.searchItems({ query: 'postgres deploy', read: 'all', limit: 1 }))).toEqual(['h1']);
      expect(
        ids(await sequences.searchItems({ query: 'postgres', read: 'all', since: at(5), until: at(9), limit: 10 })),
      ).toEqual(['new-one']);
      expect(ids(await sequences.searchItems({ query: 'postgres', read: acme, since: at(5), limit: 10 }))).toEqual([
        'new-one',
      ]);
      expect(ids(await sequences.searchItems({ query: 'postgres', read: acme, until: at(5), limit: 10 }))).toEqual([
        'old-both',
      ]);
      expect(
        ids(await sequences.searchItems({ query: 'postgres', read: 'all', sequenceIds: [hidden.id], limit: 10 })),
      ).toEqual(['h1']);
      expect(
        ids(await sequences.searchItems({ query: 'postgres', read: 'all', scopeIds: [scope.id], limit: 10 })),
      ).toEqual(['new-one', 'old-both']);
      expect(await sequences.searchItems({ query: '   ', read: 'all', limit: 10 })).toEqual([]);
      // A wildcard character is matched literally.
      expect(await sequences.searchItems({ query: '%', read: 'all', limit: 10 })).toEqual([]);

      await store.deletePage({ id: hidden.id, expectedVersion: hidden.version, deletedBy: 'host' });
      expect(ids(await sequences.searchItems({ query: 'secrets', read: 'all', limit: 10 }))).toEqual([]);
    });

    it('stores the item envelope, and a delete clears its content but keeps its type', async () => {
      const { item, sequences, page } = await setup();
      const links = [{ url: 'https://ci.example/run/7', title: 'Run 7' }, { url: 'http://ci.example/log' }];
      const properties = { status: 'failed', durationMs: 4200, flaky: false, failed: ['a.test.ts', 'b.test.ts'] };
      const created = await item('build-7', 0, { title: 'Build 7', body: undefined, links, properties, type: 'build' });
      expect(created.item).toMatchObject({ title: 'Build 7', body: null, links, properties, type: 'build' });

      // Properties compare by value, not key order.
      const reordered = { failed: ['a.test.ts', 'b.test.ts'], flaky: false, durationMs: 4200, status: 'failed' };
      expect(
        await item('build-7', 0, { title: 'Build 7', body: undefined, links, properties: reordered, type: 'build' }),
      ).toMatchObject({ status: 'unchanged' });
      const passed = await item('build-7', 0, {
        title: 'Build 7',
        body: undefined,
        links,
        properties: { ...properties, status: 'passed' },
        type: 'build',
        editedAt: at(1),
      });
      expect(passed).toMatchObject({ status: 'updated', item: { properties: { status: 'passed' }, version: 2 } });
      const untyped = await item('build-7', 0, { title: 'Build 7', body: undefined, type: null, editedAt: at(2) });
      expect(untyped.item).toMatchObject({ type: null, links: [], properties: null, version: 3 });

      await item('build-8', 1, { title: 'Build 8', body: undefined, links, properties, type: 'build' });
      const removed = await sequences.removeItem({ sequenceId: page.id, externalId: 'build-8', writtenBy: importer });
      expect(removed).toMatchObject({
        status: 'removed',
        item: { title: null, body: null, links: [], properties: null, type: 'build' },
      });
      const [stored] = (
        await sequences.listItems({
          sequenceId: page.id,
          read: 'all',
          limit: 10,
          includeDeleted: true,
          types: ['build'],
        })
      ).items;
      expect(stored).toMatchObject({ externalId: 'build-8', type: 'build', title: null });
    });

    it('refuses an item with no content or a field over its limit, and writes nothing', async () => {
      const { item, sequences, page } = await setup();
      const refused = [
        { body: undefined },
        { body: '' },
        { body: undefined, title: '', links: [], properties: {} },
        { title: 'x'.repeat(301) },
        { title: 'two\nlines' },
        { links: Array.from({ length: 11 }, (_, i) => ({ url: `https://example.com/${i}` })) },
        { links: [{ url: 'javascript:alert(1)' }] },
        { links: [{ url: 'not a url' }] },
        { properties: ['not', 'an', 'object'] },
        { properties: { blob: 'x'.repeat(16 * 1024) } },
        { type: 'Build' },
        { type: '-build' },
        { type: 'b'.repeat(65) },
      ];
      for (const extra of refused) {
        await expect(item('self', 0, extra), JSON.stringify(extra).slice(0, 80)).rejects.toBeInstanceOf(
          KnowledgeSequenceItemInvalidError,
        );
      }
      expect((await sequences.listItems({ sequenceId: page.id, read: 'all', limit: 10 })).items).toEqual([]);
      // At the limits is fine.
      await item('ok', 0, {
        title: 't'.repeat(300),
        links: Array.from({ length: 10 }, (_, i) => ({ url: `https://example.com/${i}` })),
        type: 'a'.repeat(64),
      });
    });

    it('refuses properties that are not plain JSON, so an empty-looking object never stands in for content', async () => {
      const { sequences, page } = await setup();
      const put = (properties: Record<string, unknown>) =>
        sequences.upsertItem({
          resolvedSchema: null,
          sequenceId: page.id,
          externalId: 'p',
          occurredAt: at(1),
          properties,
          writtenBy: importer,
        });
      const cyclic: Record<string, unknown> = { a: 1 };
      cyclic.self = cyclic;
      const hooked: Record<string, unknown> = { payload: 'x'.repeat(20_000) };
      Object.defineProperty(hooked, 'toJSON', { value: () => ({}) });
      const hookedList = [1];
      Object.defineProperty(hookedList, 'toJSON', { value: () => [] });
      const getter = Object.defineProperty({}, 'n', { get: () => 1, enumerable: true });
      const symbolKey = { [Symbol('s')]: 1, a: 1 };
      for (const properties of [
        { omitted: undefined },
        { nested: { omitted: undefined } },
        { list: [1, undefined] },
        { n: Number.NaN },
        { n: Number.POSITIVE_INFINITY },
        { when: new Date(0) },
        { fn: () => 1 },
        { big: 1n },
        { list: new Array(1) },
        { list: [1, , 2] },
        cyclic,
        hooked,
        { list: Object.assign(new Array(1), { extra: 'not an array element' }) },
        { nested: hookedList },
        getter,
        symbolKey,
      ]) {
        await expect(put(properties)).rejects.toBeInstanceOf(KnowledgeSequenceItemInvalidError);
      }
      expect((await sequences.listItems({ sequenceId: page.id, read: 'all', limit: 10 })).items).toEqual([]);
      const shared = { c: true };
      const ok = await put({ a: null, b: [1, 'x', null, shared], d: shared });
      expect(ok).toMatchObject({
        status: 'created',
        item: { properties: { a: null, b: [1, 'x', null, { c: true }], d: { c: true } } },
      });
    });

    it('filters reads and search by type before the limit, with full pages and no item skipped', async () => {
      const { item, sequences, page } = await setup();
      // 12 items: every 4th a deploy, every 4th (offset 1) untyped, the rest notes.
      for (let minute = 0; minute < 12; minute++) {
        const type = minute % 4 === 0 ? 'deploy' : minute % 4 === 1 ? null : 'note';
        await item(`i${minute}`, minute, { body: `release ${minute}`, type });
      }
      const ext = (items: { externalId: string }[]) => items.map(e => e.externalId);
      const all = async (order: 'asc' | 'desc', filter: { types?: string[]; untyped?: boolean }) => {
        const seen: string[] = [];
        let cursor: string | undefined;
        do {
          const result = await sequences.listItems({
            sequenceId: page.id,
            read: 'all',
            order,
            limit: 2,
            ...filter,
            ...(cursor ? { cursor } : {}),
          });
          if (result.nextCursor) expect(result.items).toHaveLength(2);
          seen.push(...ext(result.items));
          cursor = result.nextCursor ?? undefined;
        } while (cursor);
        return seen;
      };
      expect(await all('asc', {})).toHaveLength(12);
      expect(await all('asc', { untyped: false })).toHaveLength(12);
      expect(await all('asc', { untyped: true })).toEqual(['i1', 'i5', 'i9']);
      expect(await all('asc', { types: ['deploy'] })).toEqual(['i0', 'i4', 'i8']);
      expect(await all('desc', { types: ['deploy'] })).toEqual(['i8', 'i4', 'i0']);
      expect(await all('asc', { types: ['deploy'], untyped: true })).toEqual(['i0', 'i1', 'i4', 'i5', 'i8', 'i9']);
      expect(await all('asc', { types: ['missing'] })).toEqual([]);

      const search = (filter: { types?: string[]; untyped?: boolean }, limit = 10) =>
        sequences.searchItems({ query: 'release', read: 'all', limit, ...filter }).then(ext);
      expect(await search({})).toHaveLength(10);
      expect(await search({ untyped: true })).toEqual(['i9', 'i5', 'i1']);
      expect(await search({ types: ['deploy'] }, 2)).toEqual(['i8', 'i4']);
      expect(await search({ types: ['deploy'], untyped: true }, 3)).toEqual(['i9', 'i8', 'i5']);

      for (const types of [[], Array.from({ length: 21 }, (_, i) => `t${i}`), ['Bad']]) {
        await expect(sequences.listItems({ sequenceId: page.id, read: 'all', limit: 2, types })).rejects.toBeInstanceOf(
          RangeError,
        );
        await expect(sequences.searchItems({ query: 'release', read: 'all', limit: 2, types })).rejects.toBeInstanceOf(
          RangeError,
        );
      }
    });

    it('searches titles, link titles and string property values, but not numbers', async () => {
      const { item, sequences } = await setup();
      await item('m', 0, { body: undefined, title: 'Milestone: beta launch' });
      await item('l', 1, { body: 'see the runbook', links: [{ url: 'https://example.com', title: 'Rollback guide' }] });
      await item('p', 2, { body: undefined, properties: { owner: 'Ada Lovelace', tags: ['infra'], count: 4242 } });
      const ext = (query: string) =>
        sequences.searchItems({ query, read: 'all', limit: 10 }).then(items => items.map(e => e.externalId));
      expect(await ext('beta')).toEqual(['m']);
      expect(await ext('rollback')).toEqual(['l']);
      expect(await ext('lovelace')).toEqual(['p']);
      expect(await ext('infra')).toEqual(['p']);
      expect(await ext('4242')).toEqual([]);
      // Property keys aren't searched, only values.
      expect(await ext('owner')).toEqual([]);
    });

    it('rolls item writes back with the transaction they were in', async () => {
      const { store, page } = await setup();
      await expect(
        store.transaction(async tx => {
          await sequencesOf(tx).upsertItem({
            resolvedSchema: null,
            sequenceId: page.id,
            externalId: 'tx',
            occurredAt: at(0),
            body: 'in tx',
            writtenBy: importer,
          });
          throw new Error('roll back');
        }),
      ).rejects.toThrow('roll back');
      const read = await sequencesOf(store).listItems({ sequenceId: page.id, read: 'all', limit: 10 });
      expect(read.items).toEqual([]);
    });

    it('holds off item writes in other transactions until the locking transaction ends', async () => {
      const { store, page, item } = await setup();
      const written = await item('a', 1);
      let release!: () => void;
      const released = new Promise<void>(resolve => (release = resolve));
      let locked!: () => void;
      const lockTaken = new Promise<void>(resolve => (locked = resolve));
      const first = store.transaction(async tx => {
        const record = await sequencesOf(tx).lockSequence({ sequenceId: page.id });
        expect(record).toMatchObject({ pageId: page.id, orderBy: 'timeline' });
        locked();
        await released;
        await sequencesOf(tx).upsertItem({
          resolvedSchema: null,
          sequenceId: page.id,
          externalId: 'a',
          occurredAt: at(1),
          editedAt: at(2),
          body: 'first',
          writtenBy: importer,
        });
      });
      await lockTaken;
      let secondDone = false;
      const second = store
        .transaction(tx =>
          sequencesOf(tx).upsertItem({
            resolvedSchema: null,
            sequenceId: page.id,
            externalId: 'a',
            occurredAt: at(1),
            editedAt: at(3),
            body: 'second',
            writtenBy: 'importer:linear',
          }),
        )
        .then(() => {
          secondDone = true;
        });
      await new Promise(resolve => setTimeout(resolve, 200));
      const doneWhileLocked = secondDone;
      release();
      await first;
      await second;
      expect(doneWhileLocked).toBe(false);
      const now = await sequencesOf(store).getItem({ sequenceId: page.id, id: written.item.id, read: 'all' });
      expect(now).toMatchObject({ body: 'second', writtenBy: 'importer:linear', version: 3 });
    });

    it('locks nothing and returns null for a sequence that is not live', async () => {
      const { store, scope, page } = await setup();
      const plain = await store.createPage({ parentId: scope.id, name: 'Plain', provenance: host });
      expect(await store.transaction(tx => sequencesOf(tx).lockSequence({ sequenceId: plain.id }))).toBeNull();
      const live = await store.getPage({ id: page.id, read: 'all' });
      await store.deletePage({ id: page.id, expectedVersion: live!.version, deletedBy: 'host' });
      expect(await store.transaction(tx => sequencesOf(tx).lockSequence({ sequenceId: page.id }))).toBeNull();
    });

    it('creates a sequence page in one write, and leaves no page when the mark is refused', async () => {
      const { store, scope, sequences } = await setup();
      const made = await store.createSequencePage({
        page: { parentId: scope.id, key: 'deploys', name: 'Deploys', provenance: host },
        sequence: { orderBy: 'position' },
      });
      expect(await sequences.getSequence({ pageId: made.id })).toMatchObject({ orderBy: 'position' });
      await expect(
        store.createSequencePage({
          page: { parentId: scope.id, key: 'refused', name: 'Refused', provenance: host },
          sequence: { orderBy: 'timeline', itemSchema: 'not a schema name' },
        }),
      ).rejects.toBeInstanceOf(KnowledgeSequenceSchemaInvalidError);
      expect(await store.getPageByPath({ scopeId: scope.id, path: ['refused'], read: 'all' })).toBeNull();
    });

    it('writes items only while the page, its item schema and the targeted item are as the caller checked', async () => {
      const { store, scope, other, page, sequences, item } = await setup();
      await item('a', 1);
      const upsert = (externalId: string, writtenBy = importer) => ({
        op: 'upsert' as const,
        items: [{ externalId, occurredAt: at(2), body: externalId, writtenBy, resolvedSchema: null }],
      });

      const written = await store.writeSequenceItems({
        pageId: page.id,
        read: 'all',
        expect: { scopeId: scope.id, itemSchema: null, item: { externalId: 'a', type: null, writtenBy: importer } },
        write: upsert('a'),
      });
      expect(written.ref).toBe('org:acme#general');
      expect(written.results[0]).toMatchObject({ status: 'updated', item: { body: 'a', version: 2 } });
      // An edit of the checked item keeps the date it has under the lock, whatever date the caller read.
      expect(written.results[0]!.item!.occurredAt).toEqual(at(1));

      await expect(
        store.writeSequenceItems({
          pageId: page.id,
          read: 'all',
          expect: { scopeId: scope.id, item: { externalId: 'a', type: null, writtenBy: 'agent:pat' } },
          write: upsert('a', 'agent:pat'),
        }),
      ).rejects.toBeInstanceOf(KnowledgeNotFoundError);
      await expect(
        store.writeSequenceItems({
          pageId: page.id,
          read: 'all',
          expect: { scopeId: scope.id, itemSchema: 'slack/message' },
          write: upsert('b'),
        }),
      ).rejects.toMatchObject({
        name: 'KnowledgeConflictError',
        message: expect.stringMatching(/item schema changed/),
      });
      // A target whose type changed since the check, and one removed since, read as not found.
      await expect(
        store.writeSequenceItems({
          pageId: page.id,
          read: 'all',
          expect: { scopeId: scope.id, item: { externalId: 'a', type: 'deploy', writtenBy: importer } },
          write: upsert('a'),
        }),
      ).rejects.toBeInstanceOf(KnowledgeNotFoundError);
      await item('d', 1);
      await sequences.removeItems({ sequenceId: page.id, items: [{ externalId: 'd', writtenBy: importer }] });
      await expect(
        store.writeSequenceItems({
          pageId: page.id,
          read: 'all',
          expect: { scopeId: scope.id, item: { externalId: 'd', type: null, writtenBy: importer } },
          write: upsert('d'),
        }),
      ).rejects.toBeInstanceOf(KnowledgeNotFoundError);
      const refused = await sequences.getItemsByExternalId({ sequenceId: page.id, externalIds: ['a', 'd'] });
      expect(refused.get('a')).toMatchObject({ version: 2 });
      expect(refused.get('d')?.deletedAt).toBeInstanceOf(Date);

      const live = (await store.getPage({ id: page.id, read: 'all' }))!;
      await store.movePage({ id: page.id, expectedVersion: live.version, parentId: other.id, provenance: host });
      await expect(
        store.writeSequenceItems({ pageId: page.id, read: 'all', expect: { scopeId: scope.id }, write: upsert('c') }),
      ).rejects.toMatchObject({
        name: 'KnowledgeConflictError',
        message: expect.stringMatching(/moved or was removed/),
      });
      const stored = await sequences.getItemsByExternalId({ sequenceId: page.id, externalIds: ['b', 'c'] });
      expect(stored.size).toBe(0);

      const removed = await store.writeSequenceItems({
        pageId: page.id,
        read: 'all',
        expect: { scopeId: other.id, item: { externalId: 'a', type: null, anyWriter: true } },
        write: { op: 'remove', items: [{ externalId: 'a', writtenBy: 'agent:owner' }] },
      });
      expect(removed).toMatchObject({ ref: 'org:other#general', results: [{ status: 'removed' }] });
    });

    describe('agent item writes and a concurrent importer flush', () => {
      // The importer's flush starts just after the agent read the item its write depends on, inside
      // the agent's transaction, and runs in its own transaction as the importer host's does.
      async function race(op: 'edit' | 'remove') {
        const { store } = await setup();
        const storage = new MastraCompositeStore({ id: 'agent-item-race', domains: { knowledge: store } });
        const knowledge = new Knowledge({ storage, scopes: knowledgeMemoryScopes(), tools: true });
        const tools = knowledge.createTools();
        const resourceId = `u-${Math.random().toString(36).slice(2, 10)}`;
        const call = async (tool: string, input: Record<string, unknown>): Promise<any> =>
          tools[tool]!.execute!(
            input as never,
            { agent: { agentId: 'a', resourceId, threadId: `t-${resourceId}` } } as never,
          );
        const { page } = await call('knowledge_page', { op: 'write', scope: `resource:${resourceId}`, name: 'Log' });
        await sequencesOf(store).markSequence({ pageId: page.id, orderBy: 'timeline' });
        const { item } = await call('knowledge_sequence', { op: 'append', in: page.ref, body: 'mine' });
        const transaction = store.transaction.bind(store);
        const flush = () =>
          transaction<unknown>(tx =>
            sequencesOf(tx).upsertItems({
              sequenceId: page.id,
              items: [
                {
                  resolvedSchema: null,
                  externalId: item.externalId,
                  occurredAt: new Date(item.occurredAt),
                  editedAt: new Date(Date.now() + 60_000),
                  body: 'imported',
                  writtenBy: importer,
                },
              ],
            }),
          );
        const proto = Object.getPrototypeOf(sequencesOf(store)) as KnowledgeSequencesStorage;
        const read = proto.getItemsByExternalId;
        const upsert = proto.upsertItems;
        const remove = proto.removeItems;
        let flushed: Promise<unknown> | undefined;
        let flushedDuringWrite = false;
        // Whether the flush had finished when the transaction holding the agent's own write committed;
        // work the tool does after that commit (link refresh, embedding) may overlap the flush and doesn't count.
        let flushedFirst: boolean | undefined;
        let agentWrote = false;
        const agentWrite = (items: { writtenBy: string }[]) => {
          if (items.some(written => written.writtenBy !== importer)) agentWrote = true;
        };
        store.transaction = async operation => {
          const result = await transaction(operation);
          if (agentWrote) flushedFirst ??= flushedDuringWrite;
          return result;
        };
        proto.getItemsByExternalId = async function (this: KnowledgeSequencesStorage, input) {
          const found = await read.call(this, input);
          if (!flushed) {
            flushed = flush().then(() => (flushedDuringWrite = true));
            await Promise.race([flushed, new Promise(resolve => setTimeout(resolve, 200))]);
          }
          return found;
        };
        proto.upsertItems = async function (this: KnowledgeSequencesStorage, input) {
          const written = await Reflect.apply(upsert, this, [input]);
          agentWrite(input.items);
          return written;
        };
        proto.removeItems = async function (this: KnowledgeSequencesStorage, input) {
          const removed = await remove.call(this, input);
          agentWrite(input.items);
          return removed;
        };
        try {
          const input =
            op === 'edit'
              ? { op, item: item.ref, version: item.version, body: 'agent edit' }
              : { op, item: item.ref, version: item.version };
          const result = await call('knowledge_sequence', input);
          await flushed;
          const now = await sequencesOf(store).getItemsByExternalId({
            sequenceId: page.id,
            externalIds: [item.externalId],
          });
          return { result, flushedFirst, now: now.get(item.externalId)! };
        } finally {
          proto.getItemsByExternalId = read;
          proto.upsertItems = upsert;
          proto.removeItems = remove;
          store.transaction = transaction;
        }
      }

      it.each(['edit', 'remove'] as const)('holds the flush off until the agent %s commits', async op => {
        const { result, flushedFirst, now } = await race(op);
        expect(flushedFirst).toBe(false);
        expect(result).toHaveProperty(op === 'edit' ? 'item' : 'removed');
        // The flush ran after the agent's write: an edit is then overwritten, a removal stays removed.
        if (op === 'edit') expect(now).toMatchObject({ body: 'imported', writtenBy: importer });
        else expect(now).toMatchObject({ writtenBy: 'agent:a', deletedAt: expect.any(Date) });
      });
    });

    it('refuses a read limit over 100 and an invalid time', async () => {
      const { sequences, page } = await setup();
      await expect(sequences.listItems({ sequenceId: page.id, read: 'all', limit: 101 })).rejects.toBeInstanceOf(
        RangeError,
      );
      await expect(sequences.searchItems({ query: 'x', read: 'all', limit: 101 })).rejects.toBeInstanceOf(RangeError);
      await expect(
        sequences.upsertItem({
          resolvedSchema: null,
          sequenceId: page.id,
          externalId: 'bad',
          occurredAt: new Date(Number.NaN),
          body: 'x',
          writtenBy: importer,
        }),
      ).rejects.toBeInstanceOf(TypeError);
    });

    describe('bulk item writes', () => {
      const body = (externalId: string, minute: number, extra: Record<string, unknown> = {}) => ({
        resolvedSchema: null,
        externalId,
        occurredAt: at(minute),
        body: `message ${externalId}`,
        writtenBy: importer,
        ...extra,
      });

      it('applies upserts in order as single upserts would, with results in input order', async () => {
        const { page, sequences, item } = await setup();
        await item('kept', 0);
        await item('edited', 1, { editedAt: at(1) });
        await item('gone', 2);
        await sequences.removeItem({ sequenceId: page.id, externalId: 'gone', writtenBy: importer });
        const results = await sequences.upsertItems({
          sequenceId: page.id,
          items: [
            body('new', 3),
            body('kept', 0),
            body('edited', 1, { body: 'edited', editedAt: at(5) }),
            body('edited', 1, { body: 'older', editedAt: at(4) }),
            body('gone', 2),
            body('new', 3, { body: 'new, again' }),
          ],
        });
        expect(results.map(result => result.status)).toEqual([
          'created',
          'unchanged',
          'updated',
          'ignored',
          'ignored',
          'updated',
        ]);
        expect(results[3]).toMatchObject({ reason: 'stale', item: { body: 'edited', version: 2 } });
        expect(results[4]).toMatchObject({ reason: 'deleted' });
        expect(results[5]).toMatchObject({ item: { id: results[0]!.item.id, body: 'new, again', version: 2 } });
        const stored = await sequences.getItemsByExternalId({ sequenceId: page.id, externalIds: ['new', 'edited'] });
        expect(stored.get('new')).toEqual(results[5]!.item);
        expect(stored.get('edited')).toEqual(results[2]!.item);
      });

      it('writes nothing when any item is refused', async () => {
        const { page, sequences } = await setup();
        const results = await sequences.upsertItems({ sequenceId: page.id, items: [body('a', 0), body('b', 1)] });
        expect(results.map(result => result.status)).toEqual(['created', 'created']);
        await expect(
          sequences.upsertItems({
            sequenceId: page.id,
            items: [body('fine', 2), body('bad', 3, { title: 'two\nlines' })],
          }),
        ).rejects.toBeInstanceOf(KnowledgeSequenceItemInvalidError);
        await expect(
          sequences.upsertItems({ sequenceId: page.id, items: [body('fine', 2), body('page:x', 3)] }),
        ).rejects.toBeInstanceOf(KnowledgeSequencePageItemError);
        const read = await sequences.listItems({ sequenceId: page.id, read: 'all', limit: 10, order: 'asc' });
        expect(read.items.map(i => i.externalId)).toEqual(['a', 'b']);
      });

      it("reports a refused item in its own slot with refusals: 'report', and writes the rest", async () => {
        const { page, sequences } = await setup();
        await sequences.upsertItems({ sequenceId: page.id, items: [body('root', 0)] });
        const results = await sequences.upsertItems({
          sequenceId: page.id,
          refusals: 'report',
          items: [
            body('fine', 2),
            body('empty', 3, { body: undefined }),
            body('page:x', 6),
            // A refused item is not in the call's view: sent again, it is new.
            body('empty', 7),
          ],
        });
        expect(results.map(result => result.status)).toEqual(['created', 'refused', 'refused', 'created']);
        const errors = results.map(result => (result.status === 'refused' ? result.error : null));
        expect(errors[1]).toBeInstanceOf(KnowledgeSequenceItemInvalidError);
        expect(errors[2]).toBeInstanceOf(KnowledgeSequencePageItemError);
        expect(results[3]).toMatchObject({ item: { externalId: 'empty', version: 1 } });
        const read = await sequences.listItems({ sequenceId: page.id, read: 'all', limit: 10, order: 'asc' });
        expect(read.items.map(i => i.externalId)).toEqual(['root', 'fine', 'empty']);
      });

      it('reports the first refusal in input order, as single upserts in turn would', async () => {
        const { page, sequences } = await setup();
        await expect(
          sequences.upsertItems({
            sequenceId: page.id,
            items: [body('page:x', 0), body('bad', 1, { title: 'two\nlines' })],
          }),
        ).rejects.toBeInstanceOf(KnowledgeSequencePageItemError);
        await expect(
          sequences.upsertItems({
            sequenceId: page.id,
            items: [body('fine', 0), body('bad', 1, { title: 'two\nlines' }), body('page:x', 2)],
          }),
        ).rejects.toBeInstanceOf(KnowledgeSequenceItemInvalidError);
        const read = await sequences.listItems({ sequenceId: page.id, read: 'all', limit: 10 });
        expect(read.items).toEqual([]);
      });

      it('places anchored items in one call exactly where one call per item puts them', async () => {
        const { store, scope, sequences } = await setup();
        const lists = await Promise.all(
          ['bulk', 'single'].map(async key => {
            const list = await store.createPage({ parentId: scope.id, key, name: key, provenance: host });
            await sequences.markSequence({ pageId: list.id, orderBy: 'position' });
            for (const [externalId, position] of [
              ['a', 'c'],
              ['b', 'h'],
              ['c', 'p'],
            ] as const) {
              await sequences.upsertItem({
                resolvedSchema: null,
                sequenceId: list.id,
                externalId,
                title: externalId,
                position,
                writtenBy: importer,
              });
            }
            return list.id;
          }),
        );
        const put = (externalId: string, extra: Record<string, unknown>) => ({
          resolvedSchema: null,
          externalId,
          title: externalId,
          writtenBy: importer,
          ...extra,
        });
        const batch = [
          put('x1', { after: 'a' }),
          put('x2', { after: 'x1' }),
          put('x3', { before: 'x2' }),
          put('y1', { before: 'c' }),
          put('y2', { before: 'y1' }),
          // A stored item moved next to its stored neighbour: the neighbour read leaves it out.
          put('a', { after: 'b' }),
          put('b', { before: 'a' }),
          // An anchor the call placed at an explicit key, between stored keys no read has covered.
          put('z1', { position: 'm' }),
          put('z2', { after: 'z1' }),
          put('z3', { before: 'z1' }),
          put('end', { after: 'c' }),
        ];
        await sequences.upsertItems({ sequenceId: lists[0]!, items: batch });
        for (const item of batch) await sequences.upsertItem({ sequenceId: lists[1]!, ...item });
        const order = async (sequenceId: string) =>
          (await sequences.listItems({ sequenceId, read: 'all', limit: 100 })).items.map(item => [
            item.externalId,
            item.position,
          ]);
        const bulk = await order(lists[0]!);
        expect(bulk).toEqual(await order(lists[1]!));
        expect(bulk.map(([externalId]) => externalId)).toEqual([
          'x1',
          'x3',
          'x2',
          'b',
          'a',
          'y2',
          'y1',
          'z3',
          'z1',
          'z2',
          'c',
          'end',
        ]);
      });

      describe('after a stored item moves earlier in the call', () => {
        const put = (externalId: string, extra: Record<string, unknown> = {}) => ({
          resolvedSchema: null,
          externalId,
          title: externalId,
          writtenBy: importer,
          ...extra,
        });
        // Lists holding a@c, b@h, c@p, one per key, so one call and one call per item can be compared.
        const lists = async (...keys: string[]) => {
          const { store, scope, sequences } = await setup();
          const ids = await Promise.all(
            keys.map(async key => {
              const list = await store.createPage({ parentId: scope.id, key, name: key, provenance: host });
              await sequences.markSequence({ pageId: list.id, orderBy: 'position' });
              for (const [externalId, position] of [
                ['a', 'c'],
                ['b', 'h'],
                ['c', 'p'],
              ] as const) {
                await sequences.upsertItem({ sequenceId: list.id, ...put(externalId, { position }) });
              }
              return list.id;
            }),
          );
          const order = async (sequenceId: string) =>
            (await sequences.listItems({ sequenceId, read: 'all', limit: 100 })).items.map(item => [
              item.externalId,
              item.position,
            ]);
          return { sequences, ids, order };
        };

        it('anchors past the moved neighbour, as one call per item does', async () => {
          const { sequences, ids, order } = await lists('bulk', 'single', 'unmoved');
          const [bulk, single, unmoved] = ids as [string, string, string];
          // The key an item after `a` would take while `b` still sat at `h`.
          const [stale] = await sequences.upsertItems({ sequenceId: unmoved, items: [put('x', { after: 'a' })] });
          const batch = [
            put('b', { after: 'c' }),
            put('x', { after: 'a' }),
            put('claim', { position: (stale as { item: { position: string } }).item.position }),
          ];
          for (const item of batch) await sequences.upsertItem({ sequenceId: single, ...item });
          await sequences.upsertItems({ sequenceId: bulk, items: batch });
          expect(await order(bulk)).toEqual(await order(single));
        });

        it('appends after the current last item, as one call per item does', async () => {
          const { sequences, ids, order } = await lists('bulk', 'single');
          const [bulk, single] = ids as [string, string];
          const batch = [put('c', { before: 'a' }), put('n')];
          for (const item of batch) await sequences.upsertItem({ sequenceId: single, ...item });
          await sequences.upsertItems({ sequenceId: bulk, items: batch });
          const placed = await order(bulk);
          expect(placed).toEqual(await order(single));
          expect(placed.map(([externalId]) => externalId)).toEqual(['c', 'a', 'b', 'n']);
        });
      });

      it('places position items against the items written before them in the same call', async () => {
        const { store, scope, sequences } = await setup();
        const list = await store.createPage({ parentId: scope.id, key: 'steps', name: 'Steps', provenance: host });
        await sequences.markSequence({ pageId: list.id, orderBy: 'position' });
        await sequences.upsertItem({
          resolvedSchema: null,
          sequenceId: list.id,
          externalId: 'z',
          title: 'z',
          position: 'z',
          writtenBy: importer,
        });
        const put = (externalId: string, extra: Record<string, unknown> = {}) => ({
          resolvedSchema: null,
          externalId,
          title: externalId,
          writtenBy: importer,
          ...extra,
        });
        await sequences.upsertItems({
          sequenceId: list.id,
          items: [
            put('a'),
            put('c'),
            put('b', { after: 'a' }),
            put('start', { before: 'a' }),
            put('m', { position: 'm' }),
            put('n', { after: 'm' }),
          ],
        });
        const ids = async () =>
          (await sequences.listItems({ sequenceId: list.id, read: 'all', limit: 100 })).items.map(i => i.externalId);
        expect(await ids()).toEqual(['m', 'n', 'z', 'start', 'a', 'b', 'c']);
        await expect(
          sequences.upsertItems({
            sequenceId: list.id,
            items: [put('q', { position: 'q' }), put('r', { position: 'q' })],
          }),
        ).rejects.toBeInstanceOf(KnowledgeSequenceItemInvalidError);
        // A key freed earlier in the call can be taken by a later item.
        await sequences.upsertItems({
          sequenceId: list.id,
          items: [put('m', { position: 'k' }), put('mm', { position: 'm' })],
        });
        expect((await ids()).slice(0, 3)).toEqual(['m', 'mm', 'n']);
      });

      it('removes in order, reports missing and unchanged, and refuses a page item whole', async () => {
        const { page, sequences, item } = await setup();
        await item('1', 0);
        await item('2', 1);
        const results = await sequences.removeItems({
          sequenceId: page.id,
          items: [
            { externalId: '1', writtenBy: importer },
            { externalId: '1', writtenBy: importer },
            { externalId: 'nope', writtenBy: importer },
          ],
        });
        expect(results.map(result => result.status)).toEqual(['removed', 'unchanged', 'missing']);
        expect(results[0]).toMatchObject({ item: { body: null, version: 2 } });
        await expect(
          sequences.removeItems({
            sequenceId: page.id,
            items: [
              { externalId: '2', writtenBy: importer },
              { externalId: 'page:x', writtenBy: importer },
            ],
          }),
        ).rejects.toBeInstanceOf(KnowledgeSequencePageItemError);
        expect(
          (await sequences.getItemsByExternalId({ sequenceId: page.id, externalIds: ['2'] })).get('2'),
        ).toMatchObject({
          deletedAt: null,
        });
      });

      it('reads stored items by external id, deleted ones included, and leaves unknown ids out', async () => {
        const { page, sequences, item } = await setup();
        await item('live', 0);
        await item('dead', 1);
        await sequences.removeItem({ sequenceId: page.id, externalId: 'dead', writtenBy: importer });
        const found = await sequences.getItemsByExternalId({
          sequenceId: page.id,
          externalIds: ['live', 'dead', 'unknown'],
        });
        expect([...found.keys()].sort()).toEqual(['dead', 'live']);
        expect(found.get('dead')!.deletedAt).toBeInstanceOf(Date);
        expect(await sequences.getItemsByExternalId({ sequenceId: page.id, externalIds: [] })).toEqual(new Map());
      });

      it('writes and removes a call larger than any store chunk, in one transaction', async () => {
        const { store, page, sequences } = await setup();
        const ids = Array.from({ length: 205 }, (_, i) => `m${String(i).padStart(3, '0')}`);
        const created = await sequences.upsertItems({
          sequenceId: page.id,
          items: ids.map((id, i) => body(id, i % 60, { properties: { n: i } })),
        });
        expect(created.every(result => result.status === 'created')).toBe(true);
        expect(created.map(result => result.item.externalId)).toEqual(ids);
        const replay = await sequences.upsertItems({
          sequenceId: page.id,
          items: ids.map((id, i) => body(id, i % 60, { properties: { n: i } })),
        });
        expect(replay.every(result => result.status === 'unchanged')).toBe(true);
        const stored = await sequences.getItemsByExternalId({ sequenceId: page.id, externalIds: ids });
        expect(stored.size).toBe(205);
        await expect(
          store.transaction(async tx => {
            await sequencesOf(tx).removeItems({
              sequenceId: page.id,
              items: ids.map(externalId => ({ externalId, writtenBy: importer })),
            });
            throw new Error('roll back');
          }),
        ).rejects.toThrow('roll back');
        const removed = await sequences.removeItems({
          sequenceId: page.id,
          items: ids.map(externalId => ({ externalId, writtenBy: importer })),
        });
        expect(
          removed.map(result => ({ id: result.status === 'removed' ? result.item.id : null, status: result.status })),
        ).toEqual(created.map(result => ({ id: result.item.id, status: 'removed' })));
        const read = await sequences.listItems({ sequenceId: page.id, read: 'all', limit: 10 });
        expect(read.items).toEqual([]);
      });

      it('refuses a call on a page that is not a live sequence', async () => {
        const { store, scope, sequences } = await setup();
        const plain = await store.createPage({ parentId: scope.id, name: 'Plain', provenance: host });
        await expect(sequences.upsertItems({ sequenceId: plain.id, items: [body('1', 0)] })).rejects.toBeInstanceOf(
          KnowledgeSequenceNotFoundError,
        );
        await expect(
          sequences.removeItems({ sequenceId: plain.id, items: [{ externalId: '1', writtenBy: importer }] }),
        ).rejects.toBeInstanceOf(KnowledgeSequenceNotFoundError);
        expect(await sequences.upsertItems({ sequenceId: plain.id, items: [] })).toEqual([]);
      });
    });

    describe('position order', () => {
      async function positioned() {
        const base = await setup();
        const list = await base.store.createPage({
          parentId: base.scope.id,
          key: 'roadmap',
          name: 'Roadmap',
          provenance: host,
        });
        expect(await base.sequences.markSequence({ pageId: list.id, orderBy: 'position' })).toEqual({
          status: 'created',
        });
        const put = (externalId: string, extra: Record<string, unknown> = {}) =>
          base.sequences.upsertItem({
            resolvedSchema: null,
            sequenceId: list.id,
            externalId,
            title: externalId,
            writtenBy: 'agent:a',
            ...extra,
          });
        const ids = async (extra: Record<string, unknown> = {}) =>
          (await base.sequences.listItems({ sequenceId: list.id, read: 'all', limit: 100, ...extra })).items.map(
            i => i.externalId,
          );
        return { ...base, list, put, ids };
      }

      it('appends, inserts after and before, and reads first-by-position by default, both ways', async () => {
        const { put, ids } = await positioned();
        await put('a');
        await put('c');
        await put('b', { after: 'a' });
        await put('start', { before: 'a' });
        await put('end');
        expect(await ids()).toEqual(['start', 'a', 'b', 'c', 'end']);
        expect(await ids({ order: 'desc' })).toEqual(['end', 'c', 'b', 'a', 'start']);
      });

      it('takes no occurredAt, keeps an item in place on edit, and moves it only when told', async () => {
        const { put, ids, sequences, list } = await positioned();
        const a = await put('a');
        expect(a.status).toBe('created');
        if (a.status !== 'created') return;
        expect(a.item.occurredAt).toBeNull();
        expect(a.item.position).toMatch(/^[0-9a-z]+$/);
        await put('b');
        await put('c');
        const edited = await put('a', { title: 'a2' });
        expect(edited.status).toBe('updated');
        if (edited.status !== 'updated') return;
        expect(edited.item.position).toBe(a.item.position);
        expect(await put('a', { title: 'a2' })).toMatchObject({ status: 'unchanged' });
        expect(await put('a', { title: 'a2', after: 'c' })).toMatchObject({ status: 'updated' });
        expect(await ids()).toEqual(['b', 'c', 'a']);
        const dated = await sequences.upsertItem({
          resolvedSchema: null,
          sequenceId: list.id,
          externalId: 'd',
          title: 'dated',
          occurredAt: at(3),
          writtenBy: 'agent:a',
        });
        expect(dated).toMatchObject({ status: 'created', item: { occurredAt: at(3) } });
      });

      it('keeps a replayed after placement in place, and ignores an older edit to a key another item now holds', async () => {
        const { put, ids } = await positioned();
        await put('a');
        await put('x', { editedAt: at(1) });
        await put('b', { after: 'a' });
        expect(await ids()).toEqual(['a', 'b', 'x']);
        const moved = await put('x', { after: 'a', editedAt: at(2) });
        expect(moved).toMatchObject({ status: 'updated' });
        expect(await ids()).toEqual(['a', 'x', 'b']);
        await put('c', { after: 'a' });
        expect(await ids()).toEqual(['a', 'c', 'x', 'b']);
        expect(await put('x', { after: 'a', editedAt: at(2) })).toMatchObject({ status: 'unchanged' });
        expect(await ids()).toEqual(['a', 'c', 'x', 'b']);

        const old = moved.status === 'updated' ? moved.item.position! : '';
        await put('y', { position: 'zz', editedAt: at(1) });
        // x holds the key y asks for; the edit is older than y's, so it is stale, not a clash.
        expect(await put('y', { position: old, editedAt: at(0) })).toMatchObject({
          status: 'ignored',
          reason: 'stale',
        });
      });

      it('moves an item to a new anchor even when content and editedAt are unchanged', async () => {
        const { put, ids } = await positioned();
        await put('a', { editedAt: at(1) });
        await put('b', { editedAt: at(1) });
        const placed = await put('x', { after: 'b', editedAt: at(1) });
        expect(await ids()).toEqual(['a', 'b', 'x']);
        const moved = await put('x', { before: 'a', editedAt: at(1) });
        expect(moved).toMatchObject({ status: 'updated' });
        expect(await ids()).toEqual(['x', 'a', 'b']);
        expect(moved.status === 'updated' && placed.status === 'created' && moved.item.version).toBe(
          placed.status === 'created' ? placed.item.version + 1 : -1,
        );
        // The same request again is a retry, even after another item lands beside the anchor.
        await put('c', { before: 'a' });
        expect(await put('x', { before: 'a', editedAt: at(1) })).toMatchObject({ status: 'unchanged' });
        expect(await ids()).toEqual(['x', 'c', 'a', 'b']);
      });

      it('re-places a version-checked edit against where its anchor is now', async () => {
        const { put, ids } = await positioned();
        await put('a');
        await put('b');
        const placed = await put('x', { after: 'a', editedAt: at(1) });
        const version = placed.status === 'created' ? placed.item.version : -1;
        await put('a', { after: 'b', editedAt: at(1) });
        expect(await ids()).toEqual(['x', 'b', 'a']);
        // Same request, same edit time: an unversioned replay keeps its key.
        expect(await put('x', { after: 'a', editedAt: at(1) })).toMatchObject({ status: 'unchanged' });
        expect(await ids()).toEqual(['x', 'b', 'a']);
        // A writer that read the current version asked for "after a", so it lands after a.
        expect(await put('x', { after: 'a', editedAt: at(1), expectedVersion: version })).toMatchObject({
          status: 'updated',
          item: { version: version + 1 },
        });
        expect(await ids()).toEqual(['b', 'a', 'x']);
        // Already beside its anchor: the same version-checked request leaves the key alone.
        expect(await put('x', { after: 'a', editedAt: at(1), expectedVersion: version + 1 })).toMatchObject({
          status: 'unchanged',
        });
        // A stale retry is still refused by its version.
        await expect(put('x', { after: 'a', editedAt: at(1), expectedVersion: version })).rejects.toMatchObject({
          currentVersion: version + 1,
        });
      });

      it('treats a changed placement kind as a move, and keeps the last placement across content-only edits', async () => {
        const { put, ids } = await positioned();
        await put('a', { position: 'm' });
        await put('x', { after: 'a', editedAt: at(1) });
        expect(await put('x', { position: 'c', editedAt: at(1) })).toMatchObject({
          status: 'updated',
          item: { position: 'c' },
        });
        expect(await ids()).toEqual(['x', 'a']);
        expect(await put('x', { after: 'a', editedAt: at(1) })).toMatchObject({ status: 'updated' });
        expect(await ids()).toEqual(['a', 'x']);
        // A content edit with no placement keeps the item and its last placement.
        expect(await put('x', { body: 'b2', editedAt: at(2) })).toMatchObject({ status: 'updated' });
        await put('y', { after: 'a' });
        expect(await ids()).toEqual(['a', 'y', 'x']);
        expect(await put('x', { body: 'b2', after: 'a', editedAt: at(2) })).toMatchObject({ status: 'unchanged' });
        expect(await ids()).toEqual(['a', 'y', 'x']);
      });

      it('resolves placement afresh after a removal and restore', async () => {
        const { put, ids, sequences, list } = await positioned();
        await put('a');
        await put('b');
        await put('x', { after: 'a', editedAt: at(1) });
        await sequences.removeItem({ sequenceId: list.id, externalId: 'x', writtenBy: 'agent:a' });
        expect(await ids()).toEqual(['a', 'b']);
        expect(await put('x', { after: 'b', editedAt: at(1), restore: true })).toMatchObject({ status: 'updated' });
        expect(await ids()).toEqual(['a', 'b', 'x']);
      });

      it('takes an explicit position key, and refuses a bad key, two placements, or an unknown anchor', async () => {
        const { put, ids } = await positioned();
        await put('x', { position: 'm' });
        await put('y', { position: 'c' });
        expect(await ids()).toEqual(['y', 'x']);
        for (const extra of [{ position: 'A' }, { position: 'a_b' }, { position: '' }, { after: 'x', before: 'y' }]) {
          await expect(put('bad', extra)).rejects.toBeInstanceOf(KnowledgeSequenceItemInvalidError);
        }
        await expect(put('bad', { after: 'nope' })).rejects.toBeInstanceOf(KnowledgeSequenceItemInvalidError);
        expect(await ids()).toEqual(['y', 'x']);
      });

      it('refuses an explicit key another item holds, so every anchor has room on both sides', async () => {
        const { put, ids } = await positioned();
        await put('a', { position: 'm' });
        await expect(put('b', { position: 'm' })).rejects.toBeInstanceOf(KnowledgeSequenceItemInvalidError);
        expect((await put('a', { position: 'm', body: 'edited' })).status).toBe('updated');
        await put('b', { position: 'n' });
        await put('c', { after: 'a' });
        await put('d', { before: 'b' });
        await put('e', { before: 'a' });
        expect(await ids()).toEqual(['e', 'a', 'c', 'd', 'b']);
      });

      it("reports a held key or unknown anchor in its slot with refusals: 'report', and places the rest", async () => {
        const { put, ids, sequences, list } = await positioned();
        await put('a', { position: 'm' });
        const results = await sequences.upsertItems({
          sequenceId: list.id,
          refusals: 'report',
          items: [
            { externalId: 'b', position: 'm', body: 'b', writtenBy: importer, resolvedSchema: null },
            { externalId: 'c', after: 'nope', body: 'c', writtenBy: importer, resolvedSchema: null },
            { externalId: 'd', after: 'a', body: 'd', writtenBy: importer, resolvedSchema: null },
            { externalId: 'e', after: 'b', body: 'e', writtenBy: importer, resolvedSchema: null },
          ],
        });
        expect(results.map(result => result.status)).toEqual(['refused', 'refused', 'created', 'refused']);
        expect(await ids()).toEqual(['a', 'd']);
      });

      it('gives concurrent appends distinct keys in call order', async () => {
        const { put, ids, sequences, list } = await positioned();
        await Promise.all(['w', 'x', 'y', 'z'].map(id => put(id)));
        const { items } = await sequences.listItems({ sequenceId: list.id, read: 'all', limit: 100 });
        expect(new Set(items.map(item => item.position)).size).toBe(4);
        expect((await ids()).sort()).toEqual(['w', 'x', 'y', 'z']);
      });

      it('breaks equal search scores by position on a position sequence, whatever the items are dated', async () => {
        const { put, sequences, list } = await positioned();
        await put('last-new', { position: 'z', body: 'release notes', occurredAt: at(9) });
        await put('first-undated', { position: 'b', body: 'release notes' });
        await put('middle-old', { position: 'm', body: 'release notes', occurredAt: at(1) });
        const hits = await sequences.searchItems({ query: 'release', read: 'all', sequenceIds: [list.id], limit: 10 });
        expect(hits.map(hit => hit.externalId)).toEqual(['first-undated', 'middle-old', 'last-new']);
      });

      it('pages by position cursor both ways with no item skipped, and refuses a time cursor', async () => {
        const { put, sequences, list } = await positioned();
        const all: string[] = [];
        for (let i = 0; i < 7; i++) {
          await put(`i${i}`);
          all.push(`i${i}`);
        }
        for (const order of ['asc', 'desc'] as const) {
          const seen: string[] = [];
          let cursor: string | undefined;
          do {
            const page = await sequences.listItems({ sequenceId: list.id, read: 'all', limit: 3, order, cursor });
            seen.push(...page.items.map(i => i.externalId));
            if (page.nextCursor) expect(page.nextCursor).toMatch(/^p[0-9a-z]+_.+$/);
            cursor = page.nextCursor ?? undefined;
          } while (cursor);
          expect(seen).toEqual(order === 'asc' ? all : [...all].reverse());
        }
        for (const cursor of ['t0_x', 'pA_x', 'p_x', 'pab', 'nonsense']) {
          await expect(
            sequences.listItems({ sequenceId: list.id, read: 'all', limit: 3, cursor }),
          ).rejects.toBeInstanceOf(TypeError);
        }
      });

      it('keeps the order mode fixed, and keeps time sequences to occurredAt', async () => {
        const { sequences, list, page, item } = await positioned();
        expect(await sequences.markSequence({ pageId: list.id, orderBy: 'position' })).toEqual({ status: 'unchanged' });
        await expect(sequences.markSequence({ pageId: list.id })).rejects.toBeInstanceOf(
          KnowledgeSequenceOrderByChangeError,
        );
        await expect(sequences.markSequence({ pageId: page.id, orderBy: 'position' })).rejects.toBeInstanceOf(
          KnowledgeSequenceOrderByChangeError,
        );
        expect(await sequences.markSequence({ pageId: page.id, orderBy: 'timeline' })).toEqual({ status: 'unchanged' });
        await expect(item('placed', 1, { after: 'x' })).rejects.toBeInstanceOf(KnowledgeSequenceItemInvalidError);
        await expect(item('keyed', 1, { position: 'm' })).rejects.toBeInstanceOf(KnowledgeSequenceItemInvalidError);
        await expect(
          sequences.upsertItem({
            resolvedSchema: null,
            sequenceId: page.id,
            externalId: 'undated',
            body: 'x',
            writtenBy: importer,
          }),
        ).rejects.toBeInstanceOf(KnowledgeSequenceItemInvalidError);
        const created = await item('dated', 1);
        expect(created).toMatchObject({ status: 'created', item: { position: null } });
      });
    });

    describe('child pages as page items', () => {
      async function withChildren(orderBy: 'timeline' | 'position') {
        const base = await setup();
        const list = await base.store.createPage({ parentId: base.scope.id, name: 'Plan', provenance: host });
        const make = (name: string, extra: Record<string, unknown> = {}) =>
          base.store.createPage({ parentId: list.id, name, provenance: host, ...extra });
        const read = async (extra: Record<string, unknown> = {}) =>
          (await base.sequences.listItems({ sequenceId: list.id, read: 'all', limit: 100, ...extra })).items;
        const titles = async (extra: Record<string, unknown> = {}) => (await read(extra)).map(i => i.title);
        const pageOf = async (id: string) => (await base.store.getPage({ id, read: 'all' }))!;
        /** Every live page item carries its page's position, and every live child has one. */
        const consistent = async () => {
          const items = (await read()).filter(i => i.pageId);
          const children = (await base.store.listChildPages({ parentId: list.id, read: 'all', limit: 100 })).pages;
          expect(items.map(i => i.pageId).sort()).toEqual(children.map(c => c.id).sort());
          if (orderBy === 'position') {
            for (const child of children) expect(items.find(i => i.pageId === child.id)!.position).toBe(child.position);
          }
        };
        return { ...base, list, make, read, titles, pageOf, consistent, orderBy };
      }

      it('marks a page that has children, giving each a page item titled with its page name', async () => {
        for (const orderBy of ['timeline', 'position'] as const) {
          const { list, make, sequences, read, consistent } = await withChildren(orderBy);
          const first = await make('First');
          const second = await make('Second');
          expect(await sequences.markSequence({ pageId: list.id, orderBy })).toEqual({ status: 'created' });
          const items = await read();
          expect(items.map(i => [i.pageId, i.title, i.externalId])).toEqual([
            ...(orderBy === 'timeline'
              ? [
                  [second.id, 'Second', `page:${second.id}`],
                  [first.id, 'First', `page:${first.id}`],
                ]
              : [
                  [first.id, 'First', `page:${first.id}`],
                  [second.id, 'Second', `page:${second.id}`],
                ]),
          ]);
          if (orderBy === 'timeline') expect(items[1]!.occurredAt).toEqual(first.createdAt);
          await consistent();
        }
      });

      it('gives a page created under a sequence its item, appended after the light items on a position sequence', async () => {
        const { list, make, sequences, titles, consistent } = await withChildren('position');
        await sequences.markSequence({ pageId: list.id, orderBy: 'position' });
        await sequences.upsertItem({
          resolvedSchema: null,
          sequenceId: list.id,
          externalId: 'a',
          title: 'a',
          writtenBy: 'agent:a',
        });
        await make('Page');
        await sequences.upsertItem({
          resolvedSchema: null,
          sequenceId: list.id,
          externalId: 'b',
          title: 'b',
          writtenBy: 'agent:a',
        });
        expect(await titles()).toEqual(['a', 'Page', 'b']);
        await consistent();
      });

      it('takes a page position as the item key, and refuses one another item holds', async () => {
        const { list, make, sequences, titles, consistent } = await withChildren('position');
        await sequences.markSequence({ pageId: list.id, orderBy: 'position' });
        await sequences.upsertItem({
          resolvedSchema: null,
          sequenceId: list.id,
          externalId: 'm',
          title: 'm',
          position: 'm',
          writtenBy: 'x',
        });
        await make('Early', { position: 'c' });
        await expect(make('Clash', { position: 'm' })).rejects.toBeInstanceOf(KnowledgeSequenceItemInvalidError);
        expect(await titles()).toEqual(['Early', 'm']);
        await consistent();
      });

      it('re-keys child positions a cursor cannot decode on marking, and refuses one on a later page write', async () => {
        const { store, list, make, sequences, consistent } = await withChildren('position');
        await make('One', { position: 'A' });
        await make('Two', { position: 'B' });
        await make('Three', { position: 'b_c' });
        await sequences.markSequence({ pageId: list.id, orderBy: 'position' });
        const seen: string[] = [];
        let cursor: string | undefined;
        do {
          const page = await sequences.listItems({ sequenceId: list.id, read: 'all', limit: 1, cursor });
          seen.push(...page.items.map(i => i.title!));
          cursor = page.nextCursor ?? undefined;
        } while (cursor);
        expect(seen).toEqual(['One', 'Two', 'Three']);
        await consistent();

        await expect(make('Bad', { position: 'a_b' })).rejects.toBeInstanceOf(KnowledgeSequenceItemInvalidError);
        const outside = await store.createPage({ parentId: list.parentId!, name: 'Outside', provenance: host });
        await expect(
          store.movePage({
            id: outside.id,
            parentId: list.id,
            position: 'Z',
            expectedVersion: outside.version,
            provenance: host,
          }),
        ).rejects.toBeInstanceOf(KnowledgeSequenceItemInvalidError);
        expect((await sequences.listItems({ sequenceId: list.id, read: 'all', limit: 100 })).items).toHaveLength(3);
        await consistent();
      });

      it('reorders a page within a position sequence in both rows, and keeps them equal under concurrent moves', async () => {
        const { store, list, make, sequences, titles, pageOf, consistent } = await withChildren('position');
        await sequences.markSequence({ pageId: list.id, orderBy: 'position' });
        const a = await make('A', { position: 'b' });
        const b = await make('B', { position: 'd' });
        const c = await make('C', { position: 'f' });
        await store.movePage({
          id: c.id,
          parentId: list.id,
          position: 'a',
          expectedVersion: c.version,
          provenance: host,
        });
        expect(await titles()).toEqual(['C', 'A', 'B']);
        await consistent();
        const [ma, mb] = [await pageOf(a.id), await pageOf(b.id)];
        await Promise.all([
          store.movePage({
            id: ma.id,
            parentId: list.id,
            position: 'x',
            expectedVersion: ma.version,
            provenance: host,
          }),
          store.movePage({
            id: mb.id,
            parentId: list.id,
            position: 'w',
            expectedVersion: mb.version,
            provenance: host,
          }),
        ]);
        expect(await titles()).toEqual(['C', 'B', 'A']);
        await consistent();
      });

      it('tombstones the page item when the page moves out or is deleted, and revives it when the page comes back', async () => {
        const { store, scope, list, make, sequences, read, pageOf, consistent } = await withChildren('timeline');
        await sequences.markSequence({ pageId: list.id });
        const stays = await make('Stays');
        const leaves = await make('Leaves');
        const goes = await make('Goes');
        const reply = await sequences.upsertItem({
          resolvedSchema: null,
          sequenceId: list.id,
          externalId: 'reply',
          body: 'about Goes',
          occurredAt: at(5),
          writtenBy: importer,
        });
        expect(reply.status).toBe('created');
        await store.movePage({ id: leaves.id, parentId: scope.id, expectedVersion: leaves.version, provenance: host });
        await store.deletePage({ id: goes.id, expectedVersion: goes.version, deletedBy: 'host' });
        await consistent();
        const all = await read({ includeDeleted: true });
        expect(
          all
            .filter(i => i.pageId && i.deletedAt)
            .map(i => i.pageId)
            .sort(),
        ).toEqual([leaves.id, goes.id].sort());
        expect((await read()).find(i => i.externalId === 'reply')).toMatchObject({ body: 'about Goes' });
        const moved = await pageOf(leaves.id);
        await store.movePage({ id: moved.id, parentId: list.id, expectedVersion: moved.version, provenance: host });
        await consistent();
        expect((await read()).map(i => i.pageId).filter(Boolean)).toEqual(
          expect.arrayContaining([stays.id, leaves.id]),
        );
      });

      it('carries a page item through a merge into or out of a sequence', async () => {
        const { store, scope, list, make, sequences, consistent } = await withChildren('position');
        await sequences.markSequence({ pageId: list.id, orderBy: 'position' });
        await make('Kept');
        const outside = await store.createPage({ parentId: scope.id, name: 'Outside', provenance: host });
        await store.createPage({ parentId: outside.id, name: 'Arrives', provenance: host });
        await store.mergePages({
          sourceId: outside.id,
          targetId: list.id,
          sourceVersion: outside.version,
          provenance: host,
        });
        await consistent();
        const leaving = await make('Leaving');
        const target = await store.createPage({ parentId: scope.id, name: 'Target', provenance: host });
        await store.mergePages({
          sourceId: leaving.id,
          targetId: target.id,
          sourceVersion: leaving.version,
          provenance: host,
        });
        await consistent();
      });

      it('appends merged children to a position sequence in their old order, whatever order they were created in', async () => {
        const { store, scope, list, make, sequences, titles, consistent } = await withChildren('position');
        await sequences.markSequence({ pageId: list.id, orderBy: 'position' });
        await make('Kept');
        const outside = await store.createPage({ parentId: scope.id, name: 'Outside', provenance: host });
        await store.createPage({ parentId: outside.id, name: 'Late', position: 'm', provenance: host });
        await store.createPage({ parentId: outside.id, name: 'Early', position: 'c', provenance: host });
        await store.mergePages({
          sourceId: outside.id,
          targetId: list.id,
          sourceVersion: outside.version,
          provenance: host,
        });
        expect(await titles()).toEqual(['Kept', 'Early', 'Late']);
        await consistent();
      });

      it("records the merging writer, not the page's creator, on an item a merge carries into a sequence", async () => {
        const { store, scope, list, sequences, read } = await withChildren('timeline');
        await sequences.markSequence({ pageId: list.id });
        const outside = await store.createPage({ parentId: scope.id, name: 'Outside', provenance: host });
        const arrives = await store.createPage({
          parentId: outside.id,
          name: 'Arrives',
          provenance: { author: 'agent:creator' },
        });
        await store.mergePages({
          sourceId: outside.id,
          targetId: list.id,
          sourceVersion: outside.version,
          provenance: { author: 'agent:merger' },
        });
        expect((await read()).find(i => i.pageId === arrives.id)).toMatchObject({ writtenBy: 'agent:merger' });
      });

      it("records the deleting writer on a deleted page's item tombstone", async () => {
        const { store, list, sequences, read } = await withChildren('timeline');
        await sequences.markSequence({ pageId: list.id });
        const page = await store.createPage({
          parentId: list.id,
          name: 'Doomed',
          provenance: { author: 'agent:creator' },
        });
        await store.deletePage({ id: page.id, expectedVersion: page.version, deletedBy: 'agent:deleter' });
        expect((await read({ includeDeleted: true })).find(i => i.pageId === page.id)).toMatchObject({
          writtenBy: 'agent:deleter',
        });
      });

      it("finds a page item by its page's name, follows renames, and drops it once the page leaves", async () => {
        for (const orderBy of ['timeline', 'position'] as const) {
          const { store, scope, list, make, sequences } = await withChildren(orderBy);
          const seeded = await make('Postgres runbook');
          await sequences.markSequence({ pageId: list.id, orderBy });
          const created = await make('Redis runbook');
          const search = async (query: string) =>
            (await sequences.searchItems({ query, read: 'all', sequenceIds: [list.id], limit: 10 })).map(i => i.pageId);
          expect(await search('runbook')).toEqual(expect.arrayContaining([seeded.id, created.id]));
          expect(await search('POSTGRES')).toEqual([seeded.id]);
          await store.updatePage({
            id: created.id,
            name: 'Valkey notes',
            expectedVersion: created.version,
            provenance: host,
          });
          expect(await search('redis')).toEqual([]);
          expect(await search('valkey')).toEqual([created.id]);
          const moved = await store.getPage({ id: seeded.id, read: 'all' });
          await store.movePage({
            id: seeded.id,
            parentId: scope.id,
            expectedVersion: moved!.version,
            provenance: host,
          });
          expect(await search('postgres')).toEqual([]);
          const back = await store.getPage({ id: seeded.id, read: 'all' });
          await store.movePage({ id: seeded.id, parentId: list.id, expectedVersion: back!.version, provenance: host });
          expect(await search('postgres')).toEqual([seeded.id]);
          const renamed = await store.getPage({ id: created.id, read: 'all' });
          await store.deletePage({ id: created.id, expectedVersion: renamed!.version, deletedBy: 'host' });
          expect(await search('valkey')).toEqual([]);
        }
      });

      it('shows a renamed page by its new name, and refuses item writes to a page item', async () => {
        const { store, list, make, sequences, titles } = await withChildren('position');
        await sequences.markSequence({ pageId: list.id, orderBy: 'position' });
        const page = await make('Old name');
        await store.updatePage({ id: page.id, name: 'New name', expectedVersion: page.version, provenance: host });
        expect(await titles()).toEqual(['New name']);
        await sequences.upsertItem({
          resolvedSchema: null,
          sequenceId: list.id,
          externalId: 'after-page',
          title: 'after',
          after: `page:${page.id}`,
          writtenBy: 'agent:a',
        });
        expect(await titles()).toEqual(['New name', 'after']);
        await expect(
          sequences.upsertItem({
            resolvedSchema: null,
            sequenceId: list.id,
            externalId: `page:${page.id}`,
            title: 'x',
            writtenBy: 'agent:a',
          }),
        ).rejects.toBeInstanceOf(KnowledgeSequencePageItemError);
        await expect(
          sequences.removeItem({ sequenceId: list.id, externalId: `page:${page.id}`, writtenBy: 'agent:a' }),
        ).rejects.toBeInstanceOf(KnowledgeSequencePageItemError);
        await expect(
          sequences.upsertItem({
            resolvedSchema: null,
            sequenceId: list.id,
            externalId: 'page:other',
            title: 'x',
            writtenBy: 'agent:a',
          }),
        ).rejects.toBeInstanceOf(KnowledgeSequencePageItemError);
        expect(await titles()).toEqual(['New name', 'after']);
      });

      it('refuses to mark a page with more children than one mark may write', async () => {
        const { store, list, sequences } = await withChildren('timeline');
        for (let i = 0; i <= MAX_KNOWLEDGE_SEQUENCE_MARK_CHILDREN; i++) {
          await store.createPage({ parentId: list.id, name: `p${i}`, provenance: host });
        }
        await expect(sequences.markSequence({ pageId: list.id })).rejects.toBeInstanceOf(
          KnowledgeSequenceTooManyChildrenError,
        );
        expect(await sequences.listSequenceSummaries({ read: 'all', pageIds: [list.id] })).toEqual([]);
      });
    });

    describe('property schemas and item types', () => {
      const untypedSchema = {
        type: 'object' as const,
        properties: { channel: { type: 'string' as const } },
        required: ['channel'],
      };
      const deploySchema = {
        type: 'object' as const,
        properties: {
          env: { type: 'string' as const, enum: ['staging', 'production'] },
          at: { type: 'date' as const },
          ok: { type: 'boolean' as const },
          ms: { type: 'number' as const },
          failed: { type: 'array' as const, items: { type: 'string' as const }, maxItems: 3 },
        },
        required: ['env'],
      };
      const itemTypes = {
        deploy: { label: 'Deploy', description: 'A release to an environment', propertiesSchema: deploySchema },
        note: { label: 'Note' },
      };

      // What config's `propertySchemas.releases` resolves to; storage gets the body with each write.
      const releases = { propertiesSchema: untypedSchema, types: itemTypes };

      async function typed() {
        const { store, scope, sequences } = await setup();
        const page = await store.createPage({ parentId: scope.id, name: 'Releases', provenance: host });
        expect(await sequences.markSequence({ pageId: page.id, itemSchema: 'releases' })).toEqual({
          status: 'created',
        });
        const put = (externalId: string, extra: Record<string, unknown>) =>
          sequences.upsertItem({
            resolvedSchema: releases,
            sequenceId: page.id,
            externalId,
            occurredAt: at(1),
            title: externalId,
            writtenBy: importer,
            ...extra,
          });
        return { store, sequences, page, put };
      }

      async function refusedBySchema(write: Promise<unknown>, itemType: string | null, key: string) {
        const error = await write.then(
          () => undefined,
          (e: unknown) => e,
        );
        expect(error).toBeInstanceOf(KnowledgeSequenceItemPropertiesError);
        expect(error).toBeInstanceOf(KnowledgeSequenceItemInvalidError);
        expect(error).toMatchObject({ itemType, key });
      }

      it('stores the item schema name on the sequence and reads it back', async () => {
        const { sequences, page } = await typed();
        expect(await sequences.getSequence({ pageId: page.id })).toEqual({
          pageId: page.id,
          orderBy: 'timeline',
          itemSchema: 'releases',
        });
        expect(await sequences.getSequence({ pageId: 'no-such-page' })).toBeNull();
      });

      it('refuses an item write without resolvedSchema, and writes nothing', async () => {
        const { sequences, page, put } = await typed();
        const { resolvedSchema: _, ...withoutSchema } = {
          resolvedSchema: null,
          sequenceId: page.id,
          externalId: 'bare',
          occurredAt: at(1),
          title: 'bare',
          writtenBy: importer,
        };
        await expect(
          sequences.upsertItem(withoutSchema as Parameters<typeof sequences.upsertItem>[0]),
        ).rejects.toBeInstanceOf(KnowledgeSchemaRequiredError);
        await expect(put('also-bare', { resolvedSchema: undefined })).rejects.toBeInstanceOf(
          KnowledgeSchemaRequiredError,
        );
        const { items } = await sequences.listItems({ sequenceId: page.id, read: 'all', limit: 10 });
        expect(items).toEqual([]);
      });

      it('checks an untyped item against the sequence schema', async () => {
        const { sequences, page, put } = await typed();
        expect((await put('ok', { properties: { channel: 'general', extra: [1, { a: 2 }] } })).status).toBe('created');
        await refusedBySchema(put('missing', { properties: { other: 'x' } }), null, 'channel');
        await refusedBySchema(put('wrong', { properties: { channel: 3 } }), null, 'channel');
        await refusedBySchema(put('none', {}), null, 'channel');
        const { items } = await sequences.listItems({ sequenceId: page.id, read: acme, limit: 10 });
        expect(items.map(item => item.externalId)).toEqual(['ok']);
      });

      it("checks a typed item against its type's schema only, not the sequence schema", async () => {
        const { put } = await typed();
        const deploy = {
          env: 'production',
          at: '2026-11-23T12:00:00Z',
          ok: true,
          ms: 1.5,
          failed: ['a', 'b'],
          free: { any: 'json' },
        };
        expect((await put('d1', { type: 'deploy', properties: deploy })).status).toBe('created');
        await refusedBySchema(put('d2', { type: 'deploy', properties: { env: 'dev' } }), 'deploy', 'env');
        await refusedBySchema(put('d3', { type: 'deploy', properties: { at: 'yesterday' } }), 'deploy', 'env');
        await refusedBySchema(
          put('d4', { type: 'deploy', properties: { env: 'staging', at: '2026-02-30T00:00:00Z' } }),
          'deploy',
          'at',
        );
        await refusedBySchema(put('d5', { type: 'deploy', properties: { env: 'staging', ok: 'yes' } }), 'deploy', 'ok');
        await refusedBySchema(put('d6', { type: 'deploy', properties: { env: 'staging', ms: '1' } }), 'deploy', 'ms');
        await refusedBySchema(
          put('d7', { type: 'deploy', properties: { env: 'staging', failed: ['a', 'b', 'c', 'd'] } }),
          'deploy',
          'failed',
        );
        await refusedBySchema(
          put('d8', { type: 'deploy', properties: { env: 'staging', failed: ['a', 2] } }),
          'deploy',
          'failed',
        );
        await refusedBySchema(
          put('d9', { type: 'deploy', properties: { env: 'staging', failed: 'a' } }),
          'deploy',
          'failed',
        );
      });

      it('leaves a type without a schema, or an undeclared type, free-form within the common limits', async () => {
        const { put } = await typed();
        const wouldFailEverySchema = { env: 'dev', channel: 3 };
        expect((await put('n1', { type: 'note', properties: wouldFailEverySchema })).status).toBe('created');
        expect((await put('u1', { type: 'unknown-kind', properties: wouldFailEverySchema })).status).toBe('created');
        await expect(put('n2', { type: 'note', properties: { big: 'x'.repeat(17 * 1024) } })).rejects.toBeInstanceOf(
          KnowledgeSequenceItemInvalidError,
        );
        await expect(put('n3', { type: 'Not A Key', properties: {} })).rejects.toBeInstanceOf(
          KnowledgeSequenceItemInvalidError,
        );
      });

      it('checks an edit against its new type, and clearing the type falls back to the sequence schema', async () => {
        const { put } = await typed();
        await put('e', { type: 'note', properties: { anything: 1 } });
        await refusedBySchema(
          put('e', { type: 'deploy', properties: { anything: 1 }, editedAt: at(2) }),
          'deploy',
          'env',
        );
        expect((await put('e', { type: 'deploy', properties: { env: 'staging' }, editedAt: at(3) })).item.type).toBe(
          'deploy',
        );
        await refusedBySchema(put('e', { properties: { env: 'staging' }, editedAt: at(4) }), null, 'channel');
        expect((await put('e', { properties: { channel: 'c' }, editedAt: at(5) })).item.type).toBeNull();
      });

      it('lets a write with a null resolvedSchema take any properties', async () => {
        const { item } = await setup();
        expect((await item('free', 1, { type: 'deploy', properties: { env: 3 } })).status).toBe('created');
        expect((await item('free2', 2, { properties: { channel: 3 } })).status).toBe('created');
      });

      it('refuses a malformed item schema name when marking, and writes nothing', async () => {
        const { store, scope, sequences } = await setup();
        const page = await store.createPage({ parentId: scope.id, name: 'Bad', provenance: host });
        for (const itemSchema of ['', 'Has Space', 'UPPER', '-lead', 'x'.repeat(65), 3, { types: {} }]) {
          await expect(
            sequences.markSequence({ pageId: page.id, itemSchema: itemSchema as string }),
          ).rejects.toBeInstanceOf(KnowledgeSequenceSchemaInvalidError);
        }
        expect(await sequences.getSequence({ pageId: page.id })).toBeNull();
        expect(await sequences.listSequenceSummaries({ read: 'all', pageIds: [page.id] })).toEqual([]);
      });

      it('marks with a schema name config does not declare: storage checks the name only', async () => {
        const { store, scope, sequences } = await setup();
        const page = await store.createPage({ parentId: scope.id, name: 'Unknown', provenance: host });
        expect(await sequences.markSequence({ pageId: page.id, itemSchema: 'not-declared-anywhere' })).toEqual({
          status: 'created',
        });
        expect(await sequences.getSequence({ pageId: page.id })).toMatchObject({ itemSchema: 'not-declared-anywhere' });
      });

      it('stores properties at 2,500 levels and refuses 2,501 with a typed error before encoding', async () => {
        const { store, scope, sequences } = await setup();
        const page = await store.createPage({ parentId: scope.id, name: 'Depth', provenance: host });
        await sequences.markSequence({ pageId: page.id });
        const write = (depth: number) => {
          let value: unknown = [];
          for (let i = 1; i < depth - 1; i++) value = [value];
          return sequences.upsertItem({
            resolvedSchema: null,
            sequenceId: page.id,
            externalId: `depth-${depth}`,
            occurredAt: at(1),
            properties: { list: value },
            writtenBy: importer,
          });
        };
        const created = await write(2500);
        expect(created.status).toBe('created');
        expect((await write(2500)).status).toBe('unchanged');
        expect(await sequences.getItem({ sequenceId: page.id, id: created.item.id, read: 'all' })).not.toBeNull();
        const refusal = await write(2501).then(
          () => null,
          error => ({ name: error.name, field: error.field, message: error.message }),
        );
        expect(refusal).toEqual({
          name: 'KnowledgeSequenceItemInvalidError',
          field: 'properties',
          message: "A sequence item's properties nest at most 2500 levels.",
        });
        expect(
          (await sequences.listItems({ sequenceId: page.id, read: 'all', limit: 10 })).items.map(i => i.externalId),
        ).toEqual(['depth-2500']);
      });

      it('takes free-form properties nested within the depth and byte limits, and replays them unchanged', async () => {
        const { store, scope, sequences } = await setup();
        const page = await store.createPage({ parentId: scope.id, name: 'Free', provenance: host });
        await sequences.markSequence({ pageId: page.id });
        const nested = (depth: number) => {
          let value: Record<string, unknown> = {};
          for (let i = 1; i < depth; i++) value = { a: value };
          return value;
        };
        const write = (externalId: string, properties: Record<string, unknown>) =>
          sequences.upsertItem({
            resolvedSchema: null,
            sequenceId: page.id,
            externalId,
            occurredAt: at(1),
            title: externalId,
            properties,
            writtenBy: importer,
          });
        // 2,500 levels is about 15 KB of JSON, under the 16 KB limit; key order mustn't matter at depth.
        for (const depth of [MAX_KNOWLEDGE_SEQUENCE_JSON_DEPTH + 1, 2500]) {
          const id = `deep-${depth}`;
          const created = await write(id, nested(depth));
          expect(created.status).toBe('created');
          expect((await write(id, nested(depth))).status).toBe('unchanged');
          const stored = await sequences.getItem({ sequenceId: page.id, id: created.item.id, read: 'all' });
          expect(JSON.stringify(stored!.properties)).toBe(JSON.stringify(nested(depth)));
        }
        // Arrays nest a level per two bytes: 9,000 levels are over the byte limit whether or not the
        // runtime's JSON.stringify can reach that depth, so the refusal is typed on every runtime.
        let deepArray: unknown = [];
        for (let i = 1; i < 9000; i++) deepArray = [deepArray];
        await expect(write('too-deep', { list: deepArray })).rejects.toMatchObject({
          name: 'KnowledgeSequenceItemInvalidError',
          field: 'properties',
        });
        const { items } = await sequences.listItems({ sequenceId: page.id, read: 'all', limit: 10 });
        expect(items.map(i => i.externalId).sort()).toEqual(['deep-2500', 'deep-65']);
      });

      it('re-declares: the same name writes nothing, another name replaces it in place', async () => {
        const { sequences, page, put } = await typed();
        await put('kept', { type: 'deploy', properties: { env: 'production' } });
        expect(await sequences.markSequence({ pageId: page.id, itemSchema: 'releases' })).toEqual({
          status: 'unchanged',
        });

        expect(await sequences.markSequence({ pageId: page.id, itemSchema: 'loose' })).toEqual({ status: 'updated' });
        expect(await sequences.getSequence({ pageId: page.id })).toMatchObject({ itemSchema: 'loose' });
        expect(await sequences.markSequence({ pageId: page.id, itemSchema: 'loose' })).toEqual({ status: 'unchanged' });
        await expect(
          sequences.markSequence({ pageId: page.id, orderBy: 'position', itemSchema: 'loose' }),
        ).rejects.toBeInstanceOf(KnowledgeSequenceOrderByChangeError);
        expect(await sequences.getSequence({ pageId: page.id })).toMatchObject({
          orderBy: 'timeline',
          itemSchema: 'loose',
        });
        // Leaving the name out clears it: the sequence's items become free-form.
        expect(await sequences.markSequence({ pageId: page.id })).toEqual({ status: 'updated' });
        expect(await sequences.getSequence({ pageId: page.id })).toMatchObject({ itemSchema: null });

        // Changing the schema checks new writes only; items already stored stay as they are.
        const loose = { types: { deploy: { label: 'Deploy' } } };
        expect((await put('loose', { type: 'deploy', properties: { env: 1 }, resolvedSchema: loose })).status).toBe(
          'created',
        );
        const after = await sequences.listItems({ sequenceId: page.id, read: acme, limit: 10 });
        expect(after.items.map(item => [item.externalId, item.properties]).sort()).toEqual([
          ['kept', { env: 'production' }],
          ['loose', { env: 1 }],
        ]);
        await expect(put('loose', { type: 'deploy', properties: { env: 2 } })).rejects.toBeInstanceOf(
          KnowledgeSequenceItemPropertiesError,
        );
      });
    });

    describe('item body links', () => {
      const link = (toPageId: string | null, ref: string, count = 1) => ({ ref, toPageId, count });
      const sources = async (
        sequences: KnowledgeSequencesStorage,
        input: { refs?: string[]; toPageIds?: string[]; sequenceIds?: string[] },
      ) => (await sequences.listItemLinkSources(input)).map(source => [source.sequenceId, source.itemId]).sort();

      async function linked() {
        const base = await setup();
        const { store, scope } = base;
        const target = await store.createPage({ parentId: scope.id, name: 'Runbook', provenance: host });
        const rota = await store.createPage({ parentId: scope.id, name: 'Rota', provenance: host });
        return { ...base, target, rota };
      }

      it('writes body links with the item, keeps them when left out, clears them with an empty list', async () => {
        const { sequences, page, item, target, rota } = await linked();
        const first = await item('m1', 1, {
          body: 'see [[Runbook]] and [[Missing]]',
          links: [{ url: 'https://example.com/a', title: 'A' }],
          bodyLinks: [link(target.id, 'runbook'), link(null, 'missing', 2)],
        });
        expect(first.status).toBe('created');
        // The item's own title/url links are stored on their own, untouched by body links.
        expect(first.item.links).toEqual([{ url: 'https://example.com/a', title: 'A' }]);
        expect(await sources(sequences, { toPageIds: [target.id] })).toEqual([[page.id, first.item.id]]);
        expect(await sources(sequences, { refs: ['missing'] })).toEqual([[page.id, first.item.id]]);
        expect(await sources(sequences, { refs: ['runbook'] })).toEqual([[page.id, first.item.id]]);

        // Body changed with no body links given: the rows stay.
        const edited = await item('m1', 1, { body: 'edited, still [[Runbook]]', editedAt: at(2) });
        expect(edited.status).toBe('updated');
        expect(await sources(sequences, { toPageIds: [target.id] })).toEqual([[page.id, first.item.id]]);

        // A new list replaces every row.
        await item('m1', 1, { body: 'now [[Rota]]', editedAt: at(3), bodyLinks: [link(rota.id, 'rota')] });
        expect(await sources(sequences, { toPageIds: [target.id] })).toEqual([]);
        expect(await sources(sequences, { refs: ['missing'] })).toEqual([]);
        expect(await sources(sequences, { toPageIds: [rota.id] })).toEqual([[page.id, first.item.id]]);

        await item('m1', 1, { body: 'no links', editedAt: at(4), bodyLinks: [] });
        expect(await sources(sequences, { toPageIds: [rota.id] })).toEqual([]);
      });

      it('pages the items that link a target in (sequenceId, itemId) order after a cursor', async () => {
        const { sequences, item, target, rota } = await linked();
        for (let i = 0; i < 5; i++)
          await item(`m${i}`, i, { body: `[[Runbook]] ${i}`, bodyLinks: [link(target.id, 'runbook')] });
        await item('other', 9, { body: '[[Rota]]', bodyLinks: [link(rota.id, 'rota')] });
        const all = await sequences.listItemLinkSources({ toPageIds: [target.id] });
        expect(all).toHaveLength(5);
        expect(all.map(s => [s.sequenceId, s.itemId])).toEqual(
          all.map(s => [s.sequenceId, s.itemId]).sort((a, b) => (a.join('\u0000') < b.join('\u0000') ? -1 : 1)),
        );
        const first = await sequences.listItemLinkSources({ toPageIds: [target.id], limit: 2 });
        expect(first).toEqual(all.slice(0, 2));
        const second = await sequences.listItemLinkSources({ toPageIds: [target.id], after: first[1]!, limit: 2 });
        expect(second).toEqual(all.slice(2, 4));
        const last = await sequences.listItemLinkSources({ toPageIds: [target.id], after: second[1]!, limit: 2 });
        expect(last).toEqual(all.slice(4));
        expect(await sequences.listItemLinkSources({ toPageIds: [target.id], after: all[4]! })).toEqual([]);
      });

      it('leaves removed items out of the items that link a target, so they take no repair slot', async () => {
        const { sequences, page, item, target } = await linked();
        // Created first, so its id sorts first and would take the only slot of a limit of 1.
        await item('gone', 1, { body: '[[Runbook]]', bodyLinks: [link(target.id, 'runbook')] });
        const kept = await item('kept', 2, { body: '[[Runbook]]', bodyLinks: [link(target.id, 'runbook')] });
        await sequences.removeItem({ sequenceId: page.id, externalId: 'gone', writtenBy: importer });
        const live = [[page.id, kept.item.id]];
        expect(await sources(sequences, { toPageIds: [target.id] })).toEqual(live);
        expect(await sources(sequences, { refs: ['runbook'] })).toEqual(live);
        expect(await sources(sequences, { sequenceIds: [page.id] })).toEqual(live);
        expect(await sequences.listItemLinkSources({ toPageIds: [target.id], limit: 1 })).toEqual([
          { sequenceId: page.id, itemId: kept.item.id },
        ]);
      });

      it('lists the items of a sequence that hold body links, skipping items without any, with bounded continuation', async () => {
        const { sequences, page, item, target, rota } = await linked();
        const first = await item('a', 1, { body: '[[Runbook]]', bodyLinks: [link(target.id, 'runbook')] });
        await item('plain', 2, { body: 'no links' });
        const second = await item('b', 3, { body: '[[Missing]]', bodyLinks: [link(null, 'missing')] });
        const expected = [first.item.id, second.item.id].sort();
        const one = await sequences.listItemLinkSources({ sequenceIds: [page.id], limit: 1 });
        expect(one).toEqual([{ sequenceId: page.id, itemId: expected[0] }]);
        const two = await sequences.listItemLinkSources({ sequenceIds: [page.id], after: one[0]!, limit: 1 });
        expect(two).toEqual([{ sequenceId: page.id, itemId: expected[1] }]);
        expect(await sequences.listItemLinkSources({ sequenceIds: [page.id], after: two[0]! })).toEqual([]);
        expect(await sequences.listItemLinkSources({ sequenceIds: [rota.id] })).toEqual([]);
      });

      it('discovers unresolved composite refs by literal page prefix with bounded continuation', async () => {
        const { sequences, item } = await linked();
        const prefix = 'future_%@archive';
        const firstItem = await item('first', 1, { bodyLinks: [link(null, `${prefix}@I1`)] });
        const secondItem = await item('second', 2, { bodyLinks: [link(null, `${prefix}@I2`)] });
        await item('other', 3, { bodyLinks: [link(null, 'future-xx@archive@I3')] });
        const expected = [firstItem.item.id, secondItem.item.id].sort();
        const first = await sequences.listItemLinkSources({ refs: [prefix], limit: 1 });
        expect(first.map(source => source.itemId)).toEqual(expected.slice(0, 1));
        const second = await sequences.listItemLinkSources({ refs: [prefix], after: first[0]!, limit: 1 });
        expect(second.map(source => source.itemId)).toEqual(expected.slice(1));
        expect(await sequences.listItemLinkSources({ refs: [prefix], after: second[0]!, limit: 1 })).toEqual([]);
      });

      it('finds resolved name refs as bounded repair sources without including unrelated path refs', async () => {
        const { sequences, item, target, rota } = await linked();
        const named = await item('name', 1, { bodyLinks: [link(target.id, 'runbook')] });
        const unresolved = await item('missing', 2, { bodyLinks: [link(null, 'runbook')] });
        await item('path', 3, { bodyLinks: [link(target.id, 'org:acme#runbook')] });
        await item('other', 4, { bodyLinks: [link(rota.id, 'rota')] });
        const expected = [named.item.id, unresolved.item.id].sort();
        const first = await sequences.listItemLinkSources({ refs: ['runbook'], limit: 1 });
        expect(first.map(source => source.itemId)).toEqual(expected.slice(0, 1));
        const second = await sequences.listItemLinkSources({ refs: ['runbook'], after: first[0]!, limit: 1 });
        expect(second.map(source => source.itemId)).toEqual(expected.slice(1));
        expect(await sequences.listItemLinkSources({ refs: ['runbook'], after: second[0]!, limit: 1 })).toEqual([]);
      });

      it('writes no body links for an unchanged, ignored or refused item', async () => {
        const { sequences, page, item, target, rota } = await linked();
        const first = await item('m1', 1, { body: 'b', editedAt: at(5), bodyLinks: [link(target.id, 'runbook')] });

        const replay = await item('m1', 1, { body: 'b', editedAt: at(5), bodyLinks: [link(rota.id, 'rota')] });
        expect(replay.status).toBe('unchanged');
        const stale = await item('m1', 1, { body: 'older', editedAt: at(4), bodyLinks: [link(rota.id, 'rota')] });
        expect(stale).toMatchObject({ status: 'ignored', reason: 'stale' });
        const results = await sequences.upsertItems({
          sequenceId: page.id,
          refusals: 'report',
          items: [
            // No occurredAt on a timeline sequence: refused.
            {
              externalId: 'bad',
              body: 'x',
              writtenBy: importer,
              resolvedSchema: null,
              bodyLinks: [link(rota.id, 'rota')],
            },
          ],
        });
        expect(results[0]!.status).toBe('refused');

        expect(await sources(sequences, { toPageIds: [rota.id] })).toEqual([]);
        expect(await sources(sequences, { toPageIds: [target.id] })).toEqual([[page.id, first.item.id]]);
      });

      it('writes the body links of the last input that wrote an item in one call', async () => {
        const { sequences, page, target, rota } = await linked();
        const put = (body: string, minute: number, bodyLinks?: ReturnType<typeof link>[]) => ({
          externalId: 'm1',
          occurredAt: at(1),
          editedAt: at(minute),
          body,
          writtenBy: importer,
          resolvedSchema: null,
          ...(bodyLinks ? { bodyLinks } : {}),
        });
        const results = await sequences.upsertItems({
          sequenceId: page.id,
          items: [put('one', 1, [link(target.id, 'runbook')]), put('two', 2, [link(rota.id, 'rota')]), put('three', 3)],
        });
        expect(results.map(result => result.status)).toEqual(['created', 'updated', 'updated']);
        expect(await sources(sequences, { toPageIds: [target.id] })).toEqual([]);
        expect(await sources(sequences, { toPageIds: [rota.id] })).toEqual([[page.id, results[0]!.item.id]]);
      });

      it('does not overwrite current links with a repair from an older item version', async () => {
        const { sequences, page, item, target, rota } = await linked();
        const first = await item('m1', 1, { bodyLinks: [link(target.id, 'runbook')] });
        const edited = await item('m1', 2, { body: '[[Rota]]', bodyLinks: [link(rota.id, 'rota')] });
        expect(edited.item.version).toBeGreaterThan(first.item.version);
        await sequences.replaceItemLinks({
          sequenceId: page.id,
          itemId: first.item.id,
          expectedVersion: first.item.version,
          bodyLinks: [link(target.id, 'runbook')],
        });
        expect(await sources(sequences, { toPageIds: [target.id] })).toEqual([]);
        expect(await sources(sequences, { toPageIds: [rota.id] })).toEqual([[page.id, first.item.id]]);
      });

      it('replaces one item’s rows without a version bump', async () => {
        const { sequences, page, item, target, rota } = await linked();
        const first = await item('m1', 1, { bodyLinks: [link(null, 'runbook')] });
        await sequences.replaceItemLinks({
          sequenceId: page.id,
          itemId: first.item.id,
          bodyLinks: [link(target.id, 'runbook')],
        });
        expect(await sources(sequences, { refs: ['runbook'] })).toEqual([[page.id, first.item.id]]);
        expect(await sources(sequences, { toPageIds: [target.id] })).toEqual([[page.id, first.item.id]]);
        const stored = await sequences.getItem({ sequenceId: page.id, id: first.item.id, read: 'all' });
        expect(stored?.version).toBe(1);
        await sequences.replaceItemLinks({ sequenceId: page.id, itemId: first.item.id, bodyLinks: [] });
        expect(await sources(sequences, { toPageIds: [target.id, rota.id] })).toEqual([]);
      });

      it('refuses a link write whose link revision another link write moved on', async () => {
        const { sequences, page, item, target, rota } = await linked();
        const first = await item('m1', 1, { bodyLinks: [link(null, 'runbook')] });
        const revisionOf = async () =>
          (await sequences.getItemLinkRevisions({ sequenceId: page.id, itemIds: [first.item.id, 'missing'] })).get(
            first.item.id,
          );
        const read = await revisionOf();
        expect(read).toBe(0);
        expect(
          await sequences.replaceItemLinks({
            sequenceId: page.id,
            itemId: first.item.id,
            expectedLinkRevision: read,
            bodyLinks: [link(rota.id, 'rota')],
          }),
        ).toBe(true);
        expect(await revisionOf()).toBe(1);
        // A second writer that read the same revision lost the race.
        expect(
          await sequences.replaceItemLinks({
            sequenceId: page.id,
            itemId: first.item.id,
            expectedVersion: first.item.version,
            expectedLinkRevision: read,
            bodyLinks: [link(target.id, 'runbook')],
          }),
        ).toBe(false);
        expect(await sources(sequences, { toPageIds: [target.id] })).toEqual([]);
        expect(await sources(sequences, { toPageIds: [rota.id] })).toEqual([[page.id, first.item.id]]);
        // An upsert that rewrites a stored item's links moves the revision on too; one that leaves them out doesn't.
        await item('m1', 2, { body: '[[Runbook]]', bodyLinks: [link(target.id, 'runbook')] });
        expect(await revisionOf()).toBe(2);
        await item('m1', 3, { body: 'no links' });
        expect(await revisionOf()).toBe(2);
        const stored = await sequences.getItem({ sequenceId: page.id, id: first.item.id, read: 'all' });
        expect(
          await sequences.replaceItemLinks({
            sequenceId: page.id,
            itemId: first.item.id,
            expectedVersion: stored!.version,
            expectedLinkRevision: 2,
            bodyLinks: [],
          }),
        ).toBe(true);
        expect(await sources(sequences, { toPageIds: [target.id, rota.id] })).toEqual([]);
      });

      it('counts item links as body edges from the sequence page, summed with its own body links', async () => {
        const { store, sequences, page, item, target } = await linked();
        const edge = async (read: typeof acme | 'all' = acme) =>
          (await store.listPageLinks({ pageIds: [target.id], read, direction: 'in' })).map(found => [
            found.fromPageId,
            found.kind,
            found.count,
          ]);
        await store.replacePageBodyLinks({ pageId: page.id, links: [link(target.id, 'runbook', 2)] });
        for (const [externalId, minute] of [
          ['a', 1],
          ['b', 2],
          ['c', 3],
        ] as const) {
          await item(externalId, minute, { bodyLinks: [link(target.id, 'runbook')] });
        }
        // One edge per (from, to, kind): the page body's 2 plus one per linking item.
        expect(await edge()).toEqual([[page.id, 'body', 5]]);
        expect(await store.countPageLinks({ pageIds: [page.id, target.id], read: acme })).toEqual({
          [page.id]: { in: 0, out: 1 },
          [target.id]: { in: 1, out: 0 },
        });

        // Removed items stop counting.
        await sequences.removeItems({
          sequenceId: page.id,
          items: ['a', 'b', 'c'].map(externalId => ({ externalId, writtenBy: importer })),
        });
        expect(await edge()).toEqual([[page.id, 'body', 2]]);

        // Without the page-body ref, only the items count.
        await item('d', 4, { bodyLinks: [link(target.id, 'runbook')] });
        await store.replacePageBodyLinks({ pageId: page.id, links: [] });
        expect(await edge()).toEqual([[page.id, 'body', 1]]);
        expect(
          await store.listPageLinks({ pageIds: [page.id], read: acme, direction: 'out', kinds: ['note'] }),
        ).toEqual([]);

        // Unresolved item links and self-links are no edges; a hidden sequence hides its item edges.
        await item('e', 5, { bodyLinks: [link(null, 'nothing'), link(page.id, '#general')] });
        expect(await store.listPageLinks({ pageIds: [page.id], read: acme, direction: 'out' })).toEqual([
          { fromPageId: page.id, toPageId: target.id, kind: 'body', count: 1 },
        ]);
        expect(await edge({ addresses: ['org:other'], prefixes: [], children: [] })).toEqual([]);
        const live = await store.getPage({ id: page.id, read: 'all' });
        await store.deletePage({ id: page.id, expectedVersion: live!.version, deletedBy: 'host' });
        expect(await edge('all')).toEqual([]);
      });

      it("counts a stamped item's links only for readers who can read one of its stamp scopes", async () => {
        const { store, sequences, page, item, target } = await linked();
        const { scope: eng } = await store.materializeScope({
          address: 'team:eng',
          declaration: 'team:$teamId',
          name: 'Eng',
          provenance: host,
        });
        const engReader = { addresses: ['org:acme', 'team:eng'], prefixes: [], children: [] };
        await item('open', 1, { bodyLinks: [link(target.id, 'runbook')] });
        await item('eng', 2, { stampScopeIds: [eng.id], bodyLinks: [link(target.id, 'runbook')] });
        const edge = async (read: typeof acme) =>
          (await store.listPageLinks({ pageIds: [target.id], read, direction: 'in' })).map(found => found.count);

        expect(await edge(acme)).toEqual([1]);
        expect(await edge(engReader)).toEqual([2]);

        // With only the stamped item left, a reader without its stamp sees no edge and no count.
        await sequences.removeItems({ sequenceId: page.id, items: [{ externalId: 'open', writtenBy: importer }] });
        expect(await edge(acme)).toEqual([]);
        expect(await store.countPageLinks({ pageIds: [target.id], read: acme })).toEqual({
          [target.id]: { in: 0, out: 0 },
        });
        expect(await edge(engReader)).toEqual([1]);
      });

      it('lists links in and out of each item in a fair bounded window, both ends live and readable', async () => {
        const { store, sequences, page, item, scope, other, target, rota } = await linked();
        const { scope: eng } = await store.materializeScope({
          address: 'team:eng',
          declaration: 'team:$teamId',
          name: 'Eng',
          provenance: host,
        });
        const engReader = { addresses: ['org:acme', 'team:eng'], prefixes: [], children: [] };
        const decision = (await item('decision', 1)).item;
        const secret = (await item('secret', 2, { stampScopeIds: [eng.id] })).item;
        const toItem = (itemId: string, count = 1) => ({
          ref: `#general@${itemId}`,
          toPageId: page.id,
          toItemId: itemId,
          count,
        });
        // A page body links the decision twice and the stamped item once; a plain timeline link has no item.
        await store.replacePageBodyLinks({
          pageId: target.id,
          links: [toItem(decision.id, 2), toItem(secret.id), link(page.id, '#general')],
        });
        // Items link the decision too: one on the same timeline, one stamped.
        const reply = (await item('reply', 3, { bodyLinks: [toItem(decision.id)] })).item;
        const engReply = (await item('eng-reply', 4, { stampScopeIds: [eng.id], bodyLinks: [toItem(decision.id)] }))
          .item;
        // The decision links out: to a page, to the reply, to the stamped item and to a missing page.
        await item('decision', 1, {
          body: 'decision with links',
          bodyLinks: [link(rota.id, 'rota'), toItem(reply.id), toItem(secret.id), link(null, 'missing')],
        });
        // A page another scope holds links the decision; readers of acme alone never see it.
        const outside = await store.createPage({ parentId: other.id, name: 'Outside', provenance: host });
        await store.replacePageBodyLinks({ pageId: outside.id, links: [toItem(decision.id)] });

        type Read = typeof acme | 'all';
        type After = Parameters<typeof store.listItemLinkWindow>[0]['after'];
        const window = (read: Read, itemIds: string[], limit?: number, after?: After) =>
          store.listItemLinkWindow({
            pageId: page.id,
            itemIds,
            read,
            ...(limit ? { limit } : {}),
            ...(after ? { after } : {}),
          });
        const ends = (
          edges: {
            from: { pageId: string; itemId: string | null };
            to: { pageId: string; itemId: string | null };
            count: number;
          }[],
          side: 'from' | 'to',
        ) => edges.map(edge => [edge[side].pageId, edge[side].itemId, edge.count]);
        const byEnd = (rows: unknown[][]) =>
          [...rows].sort((a, b) =>
            String(a[0]) < String(b[0])
              ? -1
              : String(a[0]) > String(b[0])
                ? 1
                : a[1] === null
                  ? -1
                  : b[1] === null
                    ? 1
                    : String(a[1]) < String(b[1])
                      ? -1
                      : 1,
          );

        // Acme can't read the stamped items: they are left out as items and as ends.
        const [own, ...rest] = await window(acme, [decision.id, secret.id, 'unknown']);
        expect(rest).toEqual([]);
        expect(own!.itemId).toBe(decision.id);
        expect(ends(own!.in.edges, 'from')).toEqual(
          byEnd([
            [target.id, null, 2],
            [page.id, reply.id, 1],
          ]),
        );
        expect(own!.in.edges.every(edge => edge.to.pageId === page.id && edge.to.itemId === decision.id)).toBe(true);
        expect(ends(own!.out.edges, 'to')).toEqual(
          byEnd([
            [rota.id, null, 1],
            [page.id, reply.id, 1],
          ]),
        );
        expect(own!.in.more || own!.out.more).toBe(false);

        // Eng sees the stamped ends too; 'all' sees the outside page.
        const [engOwn, engSecret] = await window(engReader, [decision.id, secret.id]);
        expect(ends(engOwn!.in.edges, 'from')).toEqual(
          byEnd([
            [target.id, null, 2],
            [page.id, reply.id, 1],
            [page.id, engReply.id, 1],
          ]),
        );
        expect(ends(engOwn!.out.edges, 'to')).toEqual(
          byEnd([
            [rota.id, null, 1],
            [page.id, reply.id, 1],
            [page.id, secret.id, 1],
          ]),
        );
        expect(ends(engSecret!.in.edges, 'from')).toEqual(
          byEnd([
            [target.id, null, 1],
            [page.id, decision.id, 1],
          ]),
        );
        expect(ends((await window('all', [decision.id]))[0]!.in.edges, 'from').map(row => row[0])).toContain(
          outside.id,
        );

        // Each item gets its own share: the busy decision can't push the reply's link out.
        const [busy, quiet] = await window(engReader, [decision.id, reply.id], 2);
        expect(busy!.in.edges).toHaveLength(1);
        expect(busy!.in.more).toBe(true);
        expect(ends(quiet!.in.edges, 'from')).toEqual([[page.id, decision.id, 1]]);
        expect(quiet!.in.more).toBe(false);

        // Walking one edge at a time from each last end reads every edge once, in order.
        const walked: unknown[][] = [];
        let after: After;
        for (let step = 0; step < 10; step++) {
          const [found] = await window(engReader, [decision.id], 1, after);
          walked.push(...ends(found!.in.edges, 'from'));
          if (!found!.in.more) break;
          after = { [decision.id]: { in: found!.in.edges.at(-1)!.from } };
        }
        expect(walked).toEqual(ends(engOwn!.in.edges, 'from'));

        // Removed items drop out at both ends; links to them never fall back to their page.
        await sequences.removeItems({
          sequenceId: page.id,
          items: ['reply', 'eng-reply'].map(externalId => ({ externalId, writtenBy: importer })),
        });
        const [after1] = await window(engReader, [decision.id, reply.id]);
        expect(after1!.itemId).toBe(decision.id);
        expect(ends(after1!.in.edges, 'from')).toEqual([[target.id, null, 2]]);
        expect(ends(after1!.out.edges, 'to')).toEqual(
          byEnd([
            [rota.id, null, 1],
            [page.id, secret.id, 1],
          ]),
        );

        // A deleted linking page drops out; a page that isn't a timeline has no items.
        const live = await store.getPage({ id: target.id, read: 'all' });
        await store.deletePage({ id: target.id, expectedVersion: live!.version, deletedBy: 'host' });
        expect((await window(engReader, [decision.id]))[0]!.in.edges).toEqual([]);
        expect(await store.listItemLinkWindow({ pageId: scope.id, itemIds: [decision.id], read: 'all' })).toEqual([]);

        // Out-of-range reads are refused.
        await expect(window('all', [])).rejects.toThrow(RangeError);
        await expect(
          window(
            'all',
            Array.from({ length: 21 }, (_, i) => `i${i}`),
          ),
        ).rejects.toThrow(RangeError);
        await expect(window('all', [decision.id], 101)).rejects.toThrow(RangeError);
      });

      it('lists the items that link a page, paged, each item live and readable', async () => {
        const { store, sequences, page, item, scope, target, rota } = await linked();
        const { scope: eng } = await store.materializeScope({
          address: 'team:eng',
          declaration: 'team:$teamId',
          name: 'Eng',
          provenance: host,
        });
        const engReader = { addresses: ['org:acme', 'team:eng'], prefixes: [], children: [] };
        const ops = await store.createPage({ parentId: scope.id, key: 'ops', name: '#ops', provenance: host });
        await sequences.markSequence({ pageId: ops.id });
        const decision = (await item('decision', 1)).item;
        const twice = (await item('twice', 2, { bodyLinks: [link(target.id, 'runbook', 2)] })).item;
        const secret = (await item('secret', 3, { stampScopeIds: [eng.id], bodyLinks: [link(target.id, 'runbook')] }))
          .item;
        // Links to the rota, to an item on the target's own page, and from a page body: none link the page itself.
        await item('elsewhere', 4, {
          bodyLinks: [
            link(rota.id, 'rota'),
            { ref: `#general@${decision.id}`, toPageId: page.id, toItemId: decision.id, count: 1 },
          ],
        });
        await store.replacePageBodyLinks({ pageId: rota.id, links: [link(target.id, 'runbook')] });
        const fromOps = (
          await sequences.upsertItem({
            resolvedSchema: null,
            sequenceId: ops.id,
            externalId: 'ops-1',
            occurredAt: at(5),
            body: 'see runbook',
            bodyLinks: [link(target.id, 'runbook')],
            writtenBy: importer,
          })
        ).item;

        type Read = typeof acme | 'all';
        const linksTo = (
          read: Read,
          pageId: string,
          limit?: number,
          after?: { pageId: string; itemId: string | null },
        ) => store.listItemLinksTo({ pageId, read, ...(limit ? { limit } : {}), ...(after ? { after } : {}) });
        const froms = (found: Awaited<ReturnType<typeof linksTo>>) =>
          found.edges.map(edge => [edge.from.pageId, edge.from.itemId, edge.count]);
        const sorted = (rows: unknown[][]) =>
          [...rows].sort((a, b) =>
            String(a[0]) === String(b[0])
              ? String(a[1]) < String(b[1])
                ? -1
                : 1
              : String(a[0]) < String(b[0])
                ? -1
                : 1,
          );

        const forAcme = await linksTo(acme, target.id);
        expect(froms(forAcme)).toEqual(
          sorted([
            [page.id, twice.id, 2],
            [ops.id, fromOps.id, 1],
          ]),
        );
        expect(forAcme.more).toBe(false);
        expect(forAcme.edges.every(edge => edge.to.pageId === target.id && edge.to.itemId === null)).toBe(true);
        const forEng = await linksTo(engReader, target.id);
        expect(froms(forEng)).toEqual(
          sorted([
            [page.id, twice.id, 2],
            [page.id, secret.id, 1],
            [ops.id, fromOps.id, 1],
          ]),
        );

        // Walking one edge at a time from each last end reads every edge once, in order.
        const walked: unknown[][] = [];
        let after: { pageId: string; itemId: string | null } | undefined;
        for (let step = 0; step < 10; step++) {
          const found = await linksTo(engReader, target.id, 1, after);
          walked.push(...froms(found));
          if (!found.more) break;
          after = found.edges.at(-1)!.from;
        }
        expect(walked).toEqual(froms(forEng));

        // A source linking both a page and one of its items counts toward the page only by the page link.
        const both = (
          await sequences.upsertItem({
            resolvedSchema: null,
            sequenceId: ops.id,
            externalId: 'ops-both',
            occurredAt: at(6),
            body: 'see general and its decision',
            bodyLinks: [
              link(page.id, '#general', 2),
              { ref: `#general@${decision.id}`, toPageId: page.id, toItemId: decision.id, count: 3 },
            ],
            writtenBy: importer,
          })
        ).item;
        expect(froms(await linksTo('all', page.id)).filter(([pageId]) => pageId === ops.id)).toEqual([
          [ops.id, both.id, 2],
        ]);

        // Removed items, deleted timelines and an unreadable or deleted target drop out.
        await sequences.removeItems({ sequenceId: page.id, items: [{ externalId: 'twice', writtenBy: importer }] });
        const live = await store.getPage({ id: ops.id, read: 'all' });
        await store.deletePage({ id: ops.id, expectedVersion: live!.version, deletedBy: 'host' });
        expect(froms(await linksTo(engReader, target.id))).toEqual([[page.id, secret.id, 1]]);
        expect((await linksTo({ addresses: ['org:other'], prefixes: [], children: [] }, target.id)).edges).toEqual([]);
        const gone = await store.getPage({ id: target.id, read: 'all' });
        await store.deletePage({ id: target.id, expectedVersion: gone!.version, deletedBy: 'host' });
        expect(await linksTo('all', target.id)).toEqual({ edges: [], more: false });

        await expect(linksTo('all', rota.id, 101)).rejects.toThrow(RangeError);
        await expect(store.listItemLinksTo({ pageId: rota.id, read: 'all', limit: 0 })).rejects.toThrow(RangeError);
      });

      it('counts a link to an item in page edges and totals only while the item is live and readable', async () => {
        const { store, sequences, page, item, scope, target, rota } = await linked();
        const { scope: eng } = await store.materializeScope({
          address: 'team:eng',
          declaration: 'team:$teamId',
          name: 'Eng',
          provenance: host,
        });
        const engReader = { addresses: ['org:acme', 'team:eng'], prefixes: [], children: [] };
        const decision = (await item('decision', 1)).item;
        const secret = (await item('secret', 2, { stampScopeIds: [eng.id] })).item;
        const toItem = (itemId: string, count = 1) => ({
          ref: `#general@${itemId}`,
          toPageId: page.id,
          toItemId: itemId,
          count,
        });
        // A page body links the open item twice; another page links only the stamped item.
        await store.replacePageBodyLinks({ pageId: target.id, links: [toItem(decision.id, 2)] });
        await store.replacePageBodyLinks({ pageId: rota.id, links: [toItem(secret.id)] });
        // An item on a second timeline links the stamped item.
        const log = await store.createPage({ parentId: scope.id, name: 'Log', provenance: host });
        await sequences.markSequence({ pageId: log.id });
        await sequences.upsertItem({
          resolvedSchema: null,
          sequenceId: log.id,
          externalId: 'note',
          occurredAt: at(3),
          body: 'see secret',
          writtenBy: importer,
          bodyLinks: [toItem(secret.id)],
        });

        const edges = async (read: typeof acme) =>
          (await store.listPageLinks({ pageIds: [page.id], read, direction: 'in' })).map(found => [
            found.fromPageId,
            found.count,
          ]);
        const totals = async (read: typeof acme) => (await store.countPageLinks({ pageIds: [page.id], read }))[page.id];
        const byId = (rows: unknown[][]) => rows.sort((a, b) => String(a[0]).localeCompare(String(b[0])));

        // A reader who can't see the stamped item sees no link to it, in edges or totals.
        expect(await edges(acme)).toEqual([[target.id, 2]]);
        expect(await totals(acme)).toEqual({ in: 1, out: 0 });
        expect(byId(await edges(engReader))).toEqual(
          byId([
            [target.id, 2],
            [rota.id, 1],
            [log.id, 1],
          ]),
        );
        expect(await totals(engReader)).toEqual({ in: 3, out: 0 });
        expect(
          (await store.listPageLinks({ pageIds: [rota.id, log.id], read: acme, direction: 'out' })).map(
            found => found.toPageId,
          ),
        ).toEqual([]);

        // A removed item stops counting and never falls back to its page.
        await sequences.removeItems({
          sequenceId: page.id,
          items: ['decision', 'secret'].map(externalId => ({ externalId, writtenBy: importer })),
        });
        expect(await edges(engReader)).toEqual([]);
        expect(await totals(engReader)).toEqual({ in: 0, out: 0 });
        expect(await store.countPageLinks({ pageIds: [target.id, rota.id, log.id], read: engReader })).toEqual({
          [target.id]: { in: 0, out: 0 },
          [rota.id]: { in: 0, out: 0 },
          [log.id]: { in: 0, out: 0 },
        });
      });

      it('purging a deleted sequence clears its item link rows', async () => {
        const { store, sequences, page, item, target } = await linked();
        await item('a', 1, { bodyLinks: [link(target.id, 'runbook')] });
        await store.deletePage({ id: page.id, expectedVersion: page.version, deletedBy: 'host' });
        expect(await sources(sequences, { toPageIds: [target.id] })).toHaveLength(1);
        await sequences.purgeItems({ sequenceId: page.id, deletedBefore: new Date(Date.now() + 60_000), limit: 10 });
        expect(await sources(sequences, { toPageIds: [target.id] })).toEqual([]);
      });
    });

    describe('item stamps', () => {
      async function stamped() {
        const base = await setup();
        const { scope: eng } = await base.store.materializeScope({
          address: 'team:eng',
          declaration: 'team:$teamId',
          name: 'Eng',
          provenance: host,
        });
        return { ...base, eng };
      }
      const engReader = { addresses: ['org:acme', 'team:eng'], prefixes: [], children: [] };
      const otherReader = { addresses: ['org:acme', 'org:other'], prefixes: [], children: [] };
      const ids = (items: { externalId: string }[]) => items.map(item => item.externalId);

      it('counts only readable items in sequence summaries', async () => {
        const { store, scope, sequences, page, eng, item } = await stamped();
        await store.materializeScope({
          address: 'team:eng',
          declaration: 'team:$teamId',
          name: 'Eng',
          parentId: scope.id,
          provenance: host,
        });
        await item('plain', 1);
        await item('private', 2, { stampScopeIds: [eng.id] });
        const count = async (read: KnowledgeReadScope) =>
          (await sequences.listSequenceSummaries({ pageIds: [page.id], read }))[0]?.itemCount;
        expect(await count(acme)).toBe(1);
        expect(await count(engReader)).toBe(2);
        expect(
          await count({ addresses: [], prefixes: [{ declaration: 'team:$teamId', prefix: 'team:' }], children: [] }),
        ).toBeUndefined();
        expect(
          await count({
            addresses: ['org:acme'],
            prefixes: [{ declaration: 'team:$teamId', prefix: 'team:' }],
            children: [],
          }),
        ).toBe(2);
        expect(await count('all')).toBe(2);
        expect(await count({ addresses: [], prefixes: [], children: [] })).toBeUndefined();
        expect(
          await count({
            addresses: ['org:acme'],
            prefixes: [],
            children: [{ declaration: 'team:$teamId', parentId: scope.id }],
          }),
        ).toBe(2);
        await store.deletePage({ id: page.id, expectedVersion: page.version, deletedBy: 'host' });
        expect(await count(engReader)).toBeUndefined();
      });

      it('keeps the summary count equal to the readable items through every kind of item write', async () => {
        const { store, sequences, page, eng, item } = await stamped();
        const readers: KnowledgeReadScope[] = [acme, engReader, 'all'];
        const agrees = async (step: string) => {
          for (const read of readers) {
            const summary = (await sequences.listSequenceSummaries({ pageIds: [page.id], read }))[0]?.itemCount;
            const { items } = await sequences.listItems({ sequenceId: page.id, read, limit: 100 });
            expect({ step, read, count: summary }).toEqual({ step, read, count: items.length });
          }
        };
        await agrees('empty');
        await item('a', 1);
        await item('b', 2);
        await agrees('created');
        await item('a', 1, { body: 'edited' });
        await agrees('edited');
        await item('b', 2, { stampScopeIds: [eng.id] });
        await agrees('stamped');
        await sequences.upsertItems({
          sequenceId: page.id,
          items: ['c', 'd', 'e'].map((externalId, minute) => ({
            resolvedSchema: null,
            externalId,
            occurredAt: at(10 + minute),
            body: externalId,
            writtenBy: importer,
            ...(externalId === 'e' ? { stampScopeIds: [eng.id] } : {}),
          })),
        });
        await agrees('bulk created');
        await sequences.removeItem({ sequenceId: page.id, externalId: 'a', writtenBy: importer });
        await sequences.removeItem({ sequenceId: page.id, externalId: 'a', writtenBy: importer });
        await sequences.removeItems({
          sequenceId: page.id,
          items: [
            { externalId: 'b', writtenBy: importer },
            { externalId: 'c', writtenBy: importer },
          ],
        });
        await agrees('removed');
        expect((await item('a', 1)).status).toBe('ignored');
        await item('b', 2, { restore: true });
        await agrees('restored stamped');
        await item('b', 2, { stampScopeIds: null });
        await agrees('unstamped');
        const child = await store.createPage({ parentId: page.id, name: 'Child', provenance: host });
        await agrees('child page');
        await store.deletePage({ id: child.id, expectedVersion: child.version, deletedBy: 'host' });
        await agrees('child page deleted');
        const current = (await store.getPage({ id: page.id, read: 'all' }))!;
        await store.deletePage({ id: page.id, expectedVersion: current.version, deletedBy: 'host' });
        // A host read still summarises a deleted sequence; purging its items takes them off the count.
        const hostCount = async () =>
          (await sequences.listSequenceSummaries({ pageIds: [page.id], read: 'all' }))[0]?.itemCount;
        expect(await hostCount()).toBe(3);
        await sequences.purgeItems({ sequenceId: page.id, deletedBefore: new Date(Date.now() + 60_000), limit: 100 });
        expect((await hostCount()) ?? 0).toBe(0);
      });

      it('hides a stamped item from readers who hold none of its stamp scopes, on every read', async () => {
        const { page, sequences, item, eng, other } = await stamped();
        await item('open', 1);
        const written = await item('eng', 2, { stampScopeIds: [eng.id] });
        expect(written.status).toBe('created');
        expect(written.item.stampScopeIds).toEqual([eng.id]);
        await item('either', 3, { stampScopeIds: [other.id, eng.id] });

        const list = async (read: unknown) =>
          ids((await sequences.listItems({ sequenceId: page.id, read: read as never, limit: 10 })).items);
        expect(await list(acme)).toEqual(['open']);
        expect(await list(engReader)).toEqual(['either', 'eng', 'open']);
        expect(await list(otherReader)).toEqual(['either', 'open']);
        expect(await list('all')).toEqual(['either', 'eng', 'open']);

        const engItem = written.item;
        expect(await sequences.getItem({ sequenceId: page.id, id: engItem.id, read: acme })).toBeNull();
        expect(await sequences.getItem({ sequenceId: page.id, id: engItem.id, read: engReader })).toMatchObject({
          externalId: 'eng',
        });
        expect(
          ids(await sequences.searchItems({ sequenceIds: [page.id], query: 'message', read: acme, limit: 10 })),
        ).toEqual(['open']);
        expect(
          ids(
            await sequences.searchItems({ sequenceIds: [page.id], query: 'message', read: engReader, limit: 10 }),
          ).sort(),
        ).toEqual(['either', 'eng', 'open']);
      });

      it('never widens past the sequence page: a stamp the reader holds does not reveal an unreadable sequence', async () => {
        const { page, sequences, item, eng } = await stamped();
        await item('eng', 1, { stampScopeIds: [eng.id] });
        const engOnly = { addresses: ['team:eng'], prefixes: [], children: [] };
        expect((await sequences.listItems({ sequenceId: page.id, read: engOnly, limit: 10 })).items).toEqual([]);
      });

      it('pages past hidden items with cursors that only ever return visible ones', async () => {
        const { page, sequences, item, eng } = await stamped();
        for (let minute = 1; minute <= 6; minute++) {
          await item(`m${minute}`, minute, minute % 3 === 0 ? {} : { stampScopeIds: [eng.id] });
        }
        const seen: string[] = [];
        let cursor: string | undefined;
        for (let i = 0; i < 5; i++) {
          const result = await sequences.listItems({
            sequenceId: page.id,
            read: acme,
            limit: 1,
            ...(cursor ? { cursor } : {}),
          });
          seen.push(...ids(result.items));
          if (!result.nextCursor) break;
          cursor = result.nextCursor;
        }
        expect(seen).toEqual(['m6', 'm3']);
      });

      it('refuses stamps that are empty, too many, not scope pages, unknown, or on a page item', async () => {
        const { store, page, sequences, item, eng } = await stamped();
        await expect(item('a', 1, { stampScopeIds: [] })).rejects.toBeInstanceOf(TypeError);
        const many = Array.from({ length: MAX_KNOWLEDGE_SEQUENCE_ITEM_STAMPS + 1 }, () => eng.id);
        // Duplicates collapse, so nine copies of one id are one stamp.
        expect((await item('dup', 1, { stampScopeIds: many })).item.stampScopeIds).toEqual([eng.id]);
        const scopes = [];
        for (let i = 0; i <= MAX_KNOWLEDGE_SEQUENCE_ITEM_STAMPS; i++) {
          scopes.push(
            (
              await store.materializeScope({
                address: `team:t${i}`,
                declaration: 'team:$teamId',
                name: `T${i}`,
                provenance: host,
              })
            ).scope.id,
          );
        }
        await expect(item('b', 2, { stampScopeIds: scopes })).rejects.toBeInstanceOf(TypeError);
        await expect(item('c', 3, { stampScopeIds: [page.id] })).rejects.toBeInstanceOf(TypeError);
        await expect(item('d', 4, { stampScopeIds: ['no-such-scope'] })).rejects.toBeInstanceOf(TypeError);
        const child = await store.createPage({ parentId: page.id, name: 'Child', provenance: host });
        await expect(
          sequences.upsertItem({
            resolvedSchema: null,
            sequenceId: page.id,
            externalId: `page:${child.id}`,
            occurredAt: at(5),
            title: 'Child',
            writtenBy: importer,
            stampScopeIds: [eng.id],
          }),
        ).rejects.toThrow();
      });

      it("checks stamps in a batch: a stamps-only change is an edit, and a dead stamp is refused in its own slot with refusals: 'report'", async () => {
        const { page, sequences, item, eng } = await stamped();
        await item('x', 1);
        const row = (externalId: string, minute: number, extra: Record<string, unknown> = {}) => ({
          resolvedSchema: null,
          externalId,
          occurredAt: at(minute),
          body: `message ${externalId}`,
          writtenBy: importer,
          ...extra,
        });
        const results = await sequences.upsertItems({
          sequenceId: page.id,
          refusals: 'report',
          items: [
            row('x', 1, { stampScopeIds: [eng.id] }),
            row('dead', 2, { stampScopeIds: ['no-such-scope'] }),
            row('y', 3),
          ],
        });
        expect(results.map(result => result.status)).toEqual(['updated', 'refused', 'created']);
        expect(results[0]).toMatchObject({ item: { version: 2, stampScopeIds: [eng.id] } });
        expect(results[1]?.status === 'refused' ? results[1].error : null).toBeInstanceOf(TypeError);
        const again = await sequences.upsertItems({ sequenceId: page.id, items: [row('x', 1)] });
        expect(again.map(result => result.status)).toEqual(['unchanged']);
        await expect(
          sequences.upsertItems({ sequenceId: page.id, items: [row('z', 4, { stampScopeIds: ['no-such-scope'] })] }),
        ).rejects.toBeInstanceOf(TypeError);
        expect(
          ids((await sequences.listItems({ sequenceId: page.id, read: 'all', limit: 10, order: 'asc' })).items),
        ).toEqual(['x', 'y']);
      });

      it('counts a stamps-only change as an edit, and keeps stamps through a delete and a restore', async () => {
        const { page, sequences, item, eng } = await stamped();
        await item('x', 1);
        const restamped = await item('x', 1, { stampScopeIds: [eng.id] });
        expect(restamped).toMatchObject({ status: 'updated', item: { version: 2, stampScopeIds: [eng.id] } });
        expect((await item('x', 1, { stampScopeIds: [eng.id] })).status).toBe('unchanged');

        await sequences.removeItem({ sequenceId: page.id, externalId: 'x', writtenBy: importer });
        const deleted = async (read: unknown) =>
          ids(
            (await sequences.listItems({ sequenceId: page.id, read: read as never, limit: 10, includeDeleted: true }))
              .items,
          );
        expect(await deleted(acme)).toEqual([]);
        expect(await deleted(engReader)).toEqual(['x']);

        const back = await item('x', 1, { stampScopeIds: [eng.id], restore: true });
        expect(back.item).toMatchObject({ deletedAt: null, stampScopeIds: [eng.id] });
        const cleared = await item('x', 1, { stampScopeIds: null });
        expect(cleared).toMatchObject({ status: 'updated', item: { stampScopeIds: null } });
        expect(await deleted(acme)).toEqual(['x']);
      });

      it('keeps stored stamps when an upsert leaves them out, so a replay never widens an item', async () => {
        const { page, sequences, item, eng } = await stamped();
        await item('x', 1, { stampScopeIds: [eng.id] });
        expect((await item('x', 1)).status).toBe('unchanged');
        const edited = await item('x', 1, { body: 'edited' });
        expect(edited).toMatchObject({ status: 'updated', item: { stampScopeIds: [eng.id] } });
        expect((await sequences.listItems({ sequenceId: page.id, read: acme, limit: 10 })).items).toEqual([]);
      });

      it('matches stamps through prefix and children grants', async () => {
        const { store, scope, page, sequences, item } = await stamped();
        const { scope: squad } = await store.materializeScope({
          address: 'team:acme:squad',
          declaration: 'team:$orgId:$teamId',
          name: 'Squad',
          provenance: host,
        });
        const { scope: inner } = await store.materializeScope({
          address: 'org:acme/internal',
          declaration: 'org:$orgId/internal',
          name: 'internal',
          parentId: scope.id,
          provenance: host,
        });
        await item('squad', 1, { stampScopeIds: [squad.id] });
        await item('inner', 2, { stampScopeIds: [inner.id] });
        const list = async (read: unknown) =>
          ids((await sequences.listItems({ sequenceId: page.id, read: read as never, limit: 10 })).items);
        const byPrefix = {
          addresses: ['org:acme'],
          prefixes: [{ declaration: 'team:$orgId:$teamId', prefix: 'team:acme:' }],
          children: [],
        };
        const wrongPrefix = {
          addresses: ['org:acme'],
          prefixes: [{ declaration: 'team:$orgId:$teamId', prefix: 'team:acmecorp:' }],
          children: [],
        };
        const byChildren = {
          addresses: ['org:acme'],
          prefixes: [],
          children: [{ declaration: 'org:$orgId/internal', parentId: scope.id }],
        };
        expect(await list(acme)).toEqual([]);
        expect(await list(byPrefix)).toEqual(['squad']);
        expect(await list(wrongPrefix)).toEqual([]);
        expect(await list(byChildren)).toEqual(['inner']);
      });

      it("filters before the limit, so hidden matches never take a visible item's slot", async () => {
        const { page, sequences, item, eng } = await stamped();
        for (let minute = 1; minute <= 3; minute++) await item(`h${minute}`, 10 + minute, { stampScopeIds: [eng.id] });
        await item('v1', 1);
        await item('v2', 2);
        const found = await sequences.searchItems({ sequenceIds: [page.id], query: 'message', read: acme, limit: 2 });
        expect(ids(found).sort()).toEqual(['v1', 'v2']);
        expect(ids((await sequences.listItems({ sequenceId: page.id, read: acme, limit: 2 })).items)).toEqual([
          'v2',
          'v1',
        ]);
      });
    });

    describe('hidden item types (scope itemTypeAccess)', () => {
      const ids = (items: { externalId: string }[]) => items.map(item => item.externalId).sort();
      const hiding = (entry: Record<string, unknown>) => ({ ...acme, hiddenItemTypes: [entry] as never });
      async function typed() {
        const base = await setup();
        await base.item('note', 1, { type: 'note' });
        await base.item('plain', 2);
        await base.item('refund', 3, { type: 'refund' });
        await base.item('salary', 4, { type: 'salary' });
        return base;
      }

      it('hides the listed types in the matching home scopes on every read, before the limit, and never untyped items', async () => {
        const { page, sequences } = await typed();
        const read = hiding({ declaration: 'org:$orgId', types: ['refund', 'salary'] });
        expect(ids((await sequences.listItems({ sequenceId: page.id, read, limit: 100 })).items)).toEqual([
          'note',
          'plain',
        ]);
        const first = await sequences.listItems({ sequenceId: page.id, read, limit: 1, order: 'desc' });
        expect(ids(first.items)).toEqual(['plain']);
        const second = await sequences.listItems({
          sequenceId: page.id,
          read,
          limit: 1,
          order: 'desc',
          cursor: first.nextCursor!,
        });
        expect(ids(second.items)).toEqual(['note']);
        expect(second.nextCursor).toBeNull();
        const refund = (await sequences.listItems({ sequenceId: page.id, read: 'all', limit: 100 })).items.find(
          item => item.externalId === 'refund',
        )!;
        expect(await sequences.getItem({ sequenceId: page.id, id: refund.id, read })).toBeNull();
        expect(await sequences.getItem({ sequenceId: page.id, id: refund.id, read: acme })).toMatchObject({
          externalId: 'refund',
        });
        expect(ids(await sequences.searchItems({ sequenceIds: [page.id], query: 'message', read, limit: 2 }))).toEqual([
          'note',
          'plain',
        ]);
        expect(
          ids(await sequences.searchItems({ sequenceIds: [page.id], query: 'message', read: 'all', limit: 10 })),
        ).toEqual(['note', 'plain', 'refund', 'salary']);
      });

      it('matches entries the way knowledgeItemTypeHidden does: declaration, only, and except by address, prefix and parent', async () => {
        const { page, sequences, scope } = await typed();
        const cases: Array<[Record<string, unknown>, string[]]> = [
          [{ declaration: 'team:$teamId', types: ['refund'] }, ['note', 'plain', 'refund', 'salary']],
          [
            { declaration: 'org:$orgId', types: ['refund'], only: ['org:other'] },
            ['note', 'plain', 'refund', 'salary'],
          ],
          [{ declaration: 'org:$orgId', types: ['refund'], only: ['org:acme'] }, ['note', 'plain', 'salary']],
          [
            {
              declaration: 'org:$orgId',
              types: ['refund'],
              except: { addresses: ['org:acme'], prefixes: [], parentIds: [] },
            },
            ['note', 'plain', 'refund', 'salary'],
          ],
          [
            {
              declaration: 'org:$orgId',
              types: ['refund'],
              except: { addresses: [], prefixes: ['org:ac'], parentIds: [] },
            },
            ['note', 'plain', 'refund', 'salary'],
          ],
          [
            {
              declaration: 'org:$orgId',
              types: ['refund'],
              except: { addresses: [], prefixes: ['org:AC', 'org:acme_'], parentIds: [] },
            },
            ['note', 'plain', 'salary'],
          ],
          [
            {
              declaration: 'org:$orgId',
              types: ['refund'],
              except: { addresses: ['org:ACME'], prefixes: [], parentIds: ['nope'] },
            },
            ['note', 'plain', 'salary'],
          ],
        ];
        for (const [entry, visible] of cases) {
          const read = hiding(entry);
          expect({
            entry,
            visible: ids((await sequences.listItems({ sequenceId: page.id, read, limit: 100 })).items),
          }).toEqual({
            entry,
            visible,
          });
          expect(knowledgeItemTypeHidden(scope, 'refund', read)).toBe(!visible.includes('refund'));
        }
      });

      it('drops links to and from a hidden-type item at both ends: edges, totals and item links', async () => {
        const { store, sequences, page, item, scope } = await setup();
        const target = await store.createPage({ parentId: scope.id, name: 'Runbook', provenance: host });
        const memo = await store.createPage({ parentId: scope.id, name: 'Memo', provenance: host });
        const note = (await item('note', 1, { type: 'note' })).item;
        const refund = (
          await item('refund', 2, { type: 'refund', bodyLinks: [{ ref: 'runbook', toPageId: target.id, count: 1 }] })
        ).item;
        const toItem = (itemId: string) => ({
          ref: `#general@${itemId}`,
          toPageId: page.id,
          toItemId: itemId,
          count: 1,
        });
        // A page body links both items; the refund item links a page from its own body.
        await store.replacePageBodyLinks({ pageId: memo.id, links: [toItem(note.id), toItem(refund.id)] });
        const read = hiding({ declaration: 'org:$orgId', types: ['refund'] });

        const itemLinks = async (r: typeof acme) =>
          (await store.listItemLinkWindow({ pageId: page.id, itemIds: [note.id, refund.id], read: r }))
            .filter(window => window.in.edges.length > 0)
            .map(window => window.itemId)
            .sort();
        const itemsLinking = async (r: typeof acme) =>
          (await store.listItemLinksTo({ pageId: target.id, read: r })).edges.map(edge => edge.from.itemId);
        const pageOut = async (r: typeof acme) =>
          (await store.listPageLinks({ pageIds: [page.id], read: r, direction: 'out' })).map(found => found.toPageId);
        const totals = async (r: typeof acme) =>
          store.countPageLinks({ pageIds: [page.id, target.id, memo.id], read: r });

        // Without hiding, both ends count.
        expect(await itemLinks(acme)).toEqual([note.id, refund.id].sort());
        expect(await itemsLinking(acme)).toEqual([refund.id]);
        expect(await pageOut(acme)).toEqual([target.id]);
        expect(await totals(acme)).toEqual({
          [page.id]: { in: 1, out: 1 },
          [target.id]: { in: 1, out: 0 },
          [memo.id]: { in: 0, out: 1 },
        });
        // Hiding refund: no link to it (target end), and none from its body (source end).
        expect(await itemLinks(read)).toEqual([note.id]);
        expect(await itemsLinking(read)).toEqual([]);
        expect(await pageOut(read)).toEqual([]);
        expect(await totals(read)).toEqual({
          [page.id]: { in: 1, out: 0 },
          [target.id]: { in: 0, out: 0 },
          [memo.id]: { in: 0, out: 1 },
        });
      });

      it('counts only the items a full list returns, stamped or not', async () => {
        const { store, page, sequences, item } = await typed();
        const { scope: eng } = await store.materializeScope({
          address: 'team:eng',
          declaration: 'team:$teamId',
          name: 'Eng',
          provenance: host,
        });
        await item('stamped-refund', 5, { type: 'refund', stampScopeIds: [eng.id] });
        await item('stamped-note', 6, { type: 'note', stampScopeIds: [eng.id] });
        await sequences.removeItem({ sequenceId: page.id, externalId: 'salary', writtenBy: importer });
        const engReader = { addresses: ['org:acme', 'team:eng'], prefixes: [], children: [] };
        const counts: number[] = [];
        for (const read of [
          acme,
          engReader,
          { ...engReader, hiddenItemTypes: [{ declaration: 'org:$orgId', types: ['refund', 'salary'] }] },
          hiding({ declaration: 'org:$orgId', types: ['refund', 'salary', 'note'] }),
        ]) {
          const [summary] = await sequences.listSequenceSummaries({ pageIds: [page.id], read: read as never });
          const all = await sequences.listItems({ sequenceId: page.id, read: read as never, limit: 100 });
          expect({ read, count: summary!.itemCount }).toEqual({ read, count: all.items.length });
          counts.push(summary!.itemCount);
        }
        // Hiding drops stamped and unstamped items from the count.
        expect(counts[2]).toBeLessThan(counts[1]!);
        expect(counts[3]).toBeLessThan(counts[0]!);
      });
    });
  });
}
