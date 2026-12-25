import { describe, expect, it, vi } from 'vitest';
import { InMemoryStore } from '../../storage';
import { Knowledge } from '../index';
import { KnowledgeSemanticIndex } from '../semantic';
import { conceptEmbedder, MemoryVector } from './semantic-fixtures';

function setup() {
  const storage = new InMemoryStore();
  const vector = new MemoryVector();
  const model = { calls: 0, fail: false };
  const restart = () =>
    new Knowledge({ storage, scopes: { 'docs:$orgId': {} }, vector, embedder: conceptEmbedder(model) });
  return { knowledge: restart(), restart, vector, model };
}
const page = { scope: 'docs:acme', path: 'refund', name: 'Refund', body: 'refund' };

describe('embedding cleanup', () => {
  it.each(['verified', 'partial', 'crash', 'race', 'serial', 'unverified'])(
    'retires only verified group replacements: %s',
    async mode => {
      const { knowledge, vector, model } = setup();
      const manifest = await new KnowledgeSemanticIndex(vector, conceptEmbedder(model), () =>
        knowledge.getStorage(),
      ).manifest();
      const publish = (digest: string) =>
        manifest.publishTogether(
          ['a', 'b', 'c'].map(id => ({
            revision: { source: { kind: 'page' as const, id }, digest },
            embeddings: [[1, 0, 0, 0]],
            offset: 0,
          })),
          async revisions => revisions.map(() => true),
        );
      await publish('before');
      const old = vector.ids();
      expect(old).toHaveLength(3);
      const remove = vector.deleteVectors.bind(vector);
      const deletes = vi.spyOn(vector, 'deleteVectors').mockImplementation(async input => {
        if (mode === 'race' && input.ids!.length > 1) {
          // Another publisher's reconciliation consumes one record before we retire the group.
          const [first] = await manifest.list('debt:', 1);
          await manifest.clean(first!);
        }
        if (mode === 'serial' && input.ids!.length > 1) throw new Error('one at a time');
        if (mode === 'partial' && input.ids!.includes(old[0]!)) return;
        await remove(input);
      });
      if (mode === 'unverified')
        Object.defineProperty(vector, 'hasKnowledgeVectors', { value: undefined, configurable: true });
      const commit = manifest.commit.bind(manifest);
      const writes = vi.spyOn(manifest, 'commit').mockImplementation(async changes => {
        if (mode === 'crash' && changes.some(c => c.key.startsWith('debt:') && !c.value))
          throw new Error('stopped after deletion');
        return commit(changes);
      });
      await publish('after');
      expect(deletes.mock.calls[0]![0].ids).toHaveLength(mode === 'unverified' ? 1 : 3);
      if (mode === 'verified') expect(deletes).toHaveBeenCalledTimes(1);
      expect(await manifest.list('debt:', 10)).toHaveLength(mode === 'crash' ? 3 : mode === 'partial' ? 1 : 0);
      expect(await manifest.list('unverified:', 10)).toHaveLength(mode === 'unverified' ? 3 : 0);
      expect(vector.ids().filter(id => old.includes(id))).toEqual(mode === 'partial' ? [old[0]] : []);
      writes.mockRestore();
      deletes.mockRestore();
      for (const record of await manifest.list('debt:', 10)) await manifest.clean(record);
      expect(vector.ids()).toHaveLength(3);
      expect(await manifest.list('debt:', 10)).toEqual([]);
    },
  );

  it('keeps the winning prefix when several sources append a chunk', async () => {
    const { knowledge, vector, model } = setup();
    const manifest = await new KnowledgeSemanticIndex(vector, conceptEmbedder(model), () =>
      knowledge.getStorage(),
    ).manifest();
    const publish = (offset: number) =>
      manifest.publishTogether(
        ['a', 'b'].map(id => ({
          revision: { source: { kind: 'page' as const, id }, digest: id },
          embeddings: [[1, 0, 0, 0]],
          offset,
        })),
        async revisions => revisions.map(() => true),
      );
    await publish(0);
    const before = vector.ids();
    await publish(1);
    expect(vector.ids()).toHaveLength(4);
    expect(vector.ids()).toEqual(expect.arrayContaining(before));
  });
  it('recovers a tombstone committed before retirement even when no one embeds again', async () => {
    const { knowledge, restart, vector, model } = setup();
    const { page: saved } = await knowledge.upsertPage(page);
    expect(vector.ids()).toHaveLength(1);
    // The writer exits between the store commit and its best-effort cleanup callback.
    const store = await knowledge.getStorage();
    await store.deletePage({ id: saved.id, expectedVersion: saved.version, deletedBy: 'host' });
    expect(await restart().searchPages({ read: 'all', query: 'reimbursement' })).toEqual([]);
    const calls = model.calls;
    model.fail = true;
    expect(await restart().cleanupEmbeddings()).toMatchObject({ remaining: 0, nextCursor: null });
    expect(model.calls).toBe(calls);
    expect(vector.ids()).toEqual([]);
  });

  it('retains debt through partial deletion, a false success and a restart', async () => {
    const { knowledge, restart, vector } = setup();
    await knowledge.upsertPage({ ...page, body: 'refund '.repeat(9000) });
    const ids = vector.ids();
    expect(ids.length).toBeGreaterThan(1);
    const partial = vi.spyOn(vector, 'deleteVectors').mockImplementation(async ({ indexName }) => {
      await vector.deleteVector({ indexName, id: ids[0]! });
      throw new Error('worker stopped after one vector');
    });
    await knowledge.removePage(page);
    expect(vector.ids()).toHaveLength(ids.length - 1);
    partial.mockResolvedValue(undefined);
    expect((await restart().cleanupEmbeddings()).remaining).toBe(ids.length);
    expect(await restart().searchPages({ read: 'all', query: 'reimbursement' })).toEqual([]);
    partial.mockRestore();
    expect((await restart().cleanupEmbeddings()).remaining).toBe(0);
    expect(vector.ids()).toEqual([]);
  });

  it('retries a false deletion acknowledgement after a reservation disappears without a watch', async () => {
    const { knowledge, restart, vector, model } = setup();
    const manifest = await new KnowledgeSemanticIndex(vector, conceptEmbedder(model), () =>
      knowledge.getStorage(),
    ).manifest();
    const upsert = vector.upsert.bind(vector);
    const remove = vi.spyOn(vector, 'deleteVectors').mockResolvedValue(undefined);
    let orphan: string[] = [];
    vi.spyOn(vector, 'upsert').mockImplementationOnce(async options => {
      const [pending] = await manifest.list('pending:', 1);
      await manifest.commit([{ key: pending!.key, expected: pending!.version, value: null }]);
      orphan = await upsert(options);
      return orphan;
    });
    await knowledge.upsertPage(page);
    expect(vector.ids()).toHaveLength(2);
    expect((await restart().cleanupEmbeddings()).remaining).toBe(1);
    remove.mockRestore();
    expect((await restart().cleanupEmbeddings()).remaining).toBe(0);
    expect(vector.ids()).toHaveLength(1);
    expect(vector.ids()).not.toContain(orphan[0]);
  });

  it('recovers an upsert that finishes after cleanup reclaimed its reservation', async () => {
    const { knowledge, restart, vector } = setup();
    let expired: string[] = [];
    const upsert = vector.upsert.bind(vector);
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now');
    const remove = vi.spyOn(vector, 'deleteVectors');
    vi.spyOn(vector, 'upsert').mockImplementationOnce(async options => {
      clock.mockReturnValue(now + 600_000);
      await restart().cleanupEmbeddings();
      remove.mockResolvedValue(undefined);
      expired = await upsert(options);
      return expired;
    });
    try {
      await knowledge.upsertPage(page);
      // The normal retry publishes fresh IDs. Only the late batch is garbage.
      expect(expired).toHaveLength(1);
      expect(vector.ids()).toHaveLength(2);
      const live = vector.ids().filter(id => !expired.includes(id));
      expect((await restart().cleanupEmbeddings()).remaining).toBe(1);
      remove.mockRestore();
      expect((await restart().cleanupEmbeddings()).remaining).toBe(0);
      expect(vector.ids()).toEqual(live);
    } finally {
      clock.mockRestore();
    }
  });

  it('never deletes a newer batch while retrying an earlier revision', async () => {
    const { knowledge, restart, vector } = setup();
    await knowledge.upsertPage(page);
    const old = vector.ids();
    vector.failDeletes = true;
    await knowledge.upsertPage({ ...page, body: 'shipping' });
    const live = vector.ids().filter(id => !old.includes(id));
    expect(live).toHaveLength(1);
    expect((await restart().cleanupEmbeddings()).remaining).toBe(old.length);
    vector.failDeletes = false;
    expect((await restart().cleanupEmbeddings()).remaining).toBe(0);
    expect(vector.ids()).toEqual(live);
  });

  it('continues past failed deletes and rejects invalid and foreign cursors', async () => {
    const { knowledge, vector } = setup();
    for (const path of ['one', 'two', 'three']) await knowledge.upsertPage({ ...page, path });
    vector.failDeletes = true;
    for (const path of ['one', 'two', 'three']) await knowledge.removePage({ scope: page.scope, path });
    const start = await knowledge.cleanupEmbeddings({ limit: 1 });
    expect(start).toMatchObject({ remaining: 1, complete: false });
    await expect(knowledge.cleanupEmbeddings({ cursor: 'bad' })).rejects.toThrow(/cursor/);
    await expect(setup().knowledge.cleanupEmbeddings({ cursor: start.nextCursor! })).rejects.toThrow(/cursor/);
    vector.failDeletes = false;
    expect(await knowledge.cleanupEmbeddings({ cursor: start.nextCursor! })).toMatchObject({
      remaining: 0,
      complete: true,
    });
    expect(vector.ids()).toHaveLength(1);
    await knowledge.cleanupEmbeddings();
    expect(vector.ids()).toEqual([]);
  });

  it('keeps a watch when a writer dies after its delayed upsert', async () => {
    const { knowledge, vector, restart } = setup();
    const upsert = vector.upsert.bind(vector);
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now');
    vi.spyOn(vector, 'upsert').mockImplementationOnce(async options => {
      clock.mockReturnValue(now + 600000);
      expect((await restart().cleanupEmbeddings()).pending).toBe(1);
      await upsert(options);
      throw new Error('lost acknowledgement');
    });
    try {
      await knowledge.upsertPage(page);
      expect(vector.ids()).toHaveLength(2);
      expect((await restart().cleanupEmbeddings()).pending).toBe(1);
      expect(vector.ids()).toHaveLength(1);
      expect((await restart().cleanupEmbeddings()).pending).toBe(1);
    } finally {
      clock.mockRestore();
    }
  });

  it('never reports an unverified deletion as confirmed', async () => {
    const { knowledge, vector } = setup();
    await knowledge.upsertPage(page);
    Object.defineProperty(vector, 'hasKnowledgeVectors', { value: undefined, configurable: true });
    await knowledge.removePage(page);
    expect(await knowledge.cleanupEmbeddings()).toMatchObject({ unverified: 1 });
    Reflect.deleteProperty(vector, 'hasKnowledgeVectors');
    expect(await knowledge.cleanupEmbeddings()).toMatchObject({ unverified: 0 });
  });

  it('retains the restoration signal until the live note has a matching publication', async () => {
    const { knowledge, restart } = setup();
    await knowledge.upsertPage(page);
    const note = await knowledge.addNote({ scope: page.scope, path: page.path, text: 'money back' });
    await knowledge.removeNote({ id: note.id });
    await (await knowledge.getStorage()).restoreNote({ id: note.id, provenance: { author: 'host' } });
    expect((await restart().cleanupEmbeddings()).restores).toBe(1);
    await knowledge.reembed();
    expect((await restart().cleanupEmbeddings()).restores).toBe(0);
  });

  it.each(['pending', 'watch'])('fences a retired generation with a crashed %s writer', async kind => {
    const { knowledge, vector, model } = setup();
    await knowledge.upsertPage(page);
    const manifest = await new KnowledgeSemanticIndex(vector, conceptEmbedder(model), () =>
      knowledge.getStorage(),
    ).manifest();
    const old = (await manifest.state())!.state;
    const key = `${kind}:${old.indexName}:crashed`;
    const value = JSON.stringify({ indexName: old.indexName, ids: ['late'], started: 0 });
    await manifest.commit([{ key, value, expected: null }]);
    const next = await manifest.open(old.dimension, true);
    await manifest.activate(next.indexName);
    expect((await manifest.state())!.state.previous).toEqual([]);
    expect(await manifest.read([key])).toEqual([]);
    await expect(vector.upsert({ indexName: old.indexName, ids: ['late'], vectors: [[1]] })).rejects.toThrow();
    expect(await vector.listIndexes()).toEqual([next.indexName]);
  });

  it('keeps an unfenced retired index intact while a write could recreate it', async () => {
    const { knowledge, vector, model } = setup();
    await knowledge.upsertPage(page);
    Object.defineProperty(vector, 'disposeKnowledgeIndex', { value: undefined });
    const manifest = await new KnowledgeSemanticIndex(vector, conceptEmbedder(model), () =>
      knowledge.getStorage(),
    ).manifest();
    const old = (await manifest.state())!.state;
    await manifest.commit([
      { key: `watch:${old.indexName}:late`, value: JSON.stringify({ ids: ['late'], started: 0 }), expected: null },
    ]);
    const next = await manifest.open(old.dimension, true);
    await manifest.activate(next.indexName);
    expect(await vector.listIndexes()).toContain(old.indexName);
    expect((await knowledge.cleanupEmbeddings()).generationWork).toBe(true);
  });

  it('records unverified retirement on manifest stores without a transaction guard', async () => {
    const { knowledge, vector } = setup();
    await knowledge.upsertPage(page);
    const store = await knowledge.getStorage();
    Object.defineProperty(store, 'lockEmbeddingSource', { value: undefined });
    await knowledge.removePage(page);
    expect(await knowledge.cleanupEmbeddings()).toMatchObject({ unverified: 1, unresolved: 0 });
    expect(vector.ids()).toEqual([]);
    expect(await knowledge.cleanupEmbeddings()).toMatchObject({ unverified: 1 });
  });
});
