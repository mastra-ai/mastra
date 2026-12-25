import {
  Knowledge,
  KnowledgeImporterHostConflictError,
  KnowledgeImporter,
  createKnowledgeImporterHost,
  importerHostConformance,
  knowledgeImportKey,
  knowledgeImporterFlushDigest,
} from '@mastra/core/knowledge';
import type {
  KnowledgeChangeEvent,
  KnowledgeConfig,
  KnowledgeImporterContext,
  KnowledgeImporterFlushReceipt,
  KnowledgeImporterHost,
  KnowledgeImportItem,
  KnowledgeImportSequenceItem,
  KnowledgeImporterOp,
  KnowledgeImporterPageOp,
} from '@mastra/core/knowledge';
import { KnowledgeUnsupportedCapabilityError, MAX_KNOWLEDGE_PAGE_DEPTH } from '@mastra/core/storage';
import type { KnowledgeImporterRefusalRecord, KnowledgeStorage, MastraCompositeStore } from '@mastra/core/storage';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

export interface KnowledgeImporterHostFixture {
  /** A store whose Knowledge domain is provisioned (pages and importer tables) and empty. */
  storage: MastraCompositeStore;
  cleanup(): Promise<void>;
}

/**
 * The local importer host (r347 O3) end to end through `knowledge.importers`: placement, ownership
 * refusals, stubs, replay and finish rules. Each test gets a fresh, provisioned store.
 */
export function createKnowledgeImporterHostTests(createFixture: () => Promise<KnowledgeImporterHostFixture>): void {
  let fixture: KnowledgeImporterHostFixture;
  beforeEach(async () => {
    fixture = await createFixture();
  });
  afterEach(async () => {
    await fixture.cleanup();
  });

  function setup(
    bindings: { id: string; target: string }[] = [{ id: 'b1', target: 'docs:acme#notion' }],
    propertySchemas?: KnowledgeConfig['propertySchemas'],
  ) {
    type Pass =
      | KnowledgeImporterPageOp[]
      | ((ctx: KnowledgeImporterContext<Record<string, never>, never>) => Promise<void>);
    let ops: Pass = [];
    class Notes extends KnowledgeImporter({
      id: 'notes',
      label: 'Notes',
      ...(propertySchemas ? { propertySchemas } : {}),
    }) {
      async import(ctx: KnowledgeImporterContext<Record<string, never>, never>) {
        if (typeof ops === 'function') return ops(ctx);
        for (const op of ops) {
          if (op.op === 'upsert') await ctx.items.upsert(op.item);
          else if (op.op === 'declare') await ctx.items.declare(op.item);
          else await ctx.items.remove(op.sourceId);
        }
      }
    }
    const knowledge = new Knowledge({
      scopes: { 'docs:$orgId': {} },
      storage: fixture.storage,
      importers: bindings.map(b => new Notes(b)),
    });
    const run = async (next: Pass, bindingId = 'b1') => {
      ops = next;
      return knowledge.importers!.run(bindingId);
    };
    const page = async (path: string) => {
      const storage = await knowledge.getStorage();
      const [scope] = await storage.getScopesByAddress(['docs:acme']);
      return scope ? storage.getPageByPath({ scopeId: scope.id, path: path.split('/'), read: 'all' }) : null;
    };
    return { knowledge, run, page };
  }

  const upsert = (item: Partial<KnowledgeImportItem> & { sourceId: string }): KnowledgeImporterPageOp => ({
    op: 'upsert',
    item: { title: item.sourceId.toUpperCase(), body: `body of ${item.sourceId}`, ...item },
  });

  async function flushOnce(
    host: KnowledgeImporterHost,
    runId: string,
    generation: number,
    seq: number,
    ops: KnowledgeImporterOp[],
  ) {
    const digest = await knowledgeImporterFlushDigest({ ops });
    return host.flush({ runId, generation, seq, digest, ops });
  }

  describe('local importer host', () => {
    it('creates the anchor, places children under parents that arrive later in the flush, and links them', async () => {
      const { run, page } = setup();
      const receipt = await run([
        upsert({ sourceId: 'c1', parent: 'p1', links: [{ sourceId: 'p1', rel: 'up' }] }),
        upsert({ sourceId: 'p1' }),
      ]);
      expect(receipt).toMatchObject({ outcome: 'succeeded', counts: { created: 2, refused: 0 } });
      expect((await page('notion'))?.name).toBe('notion');
      const child = await page('notion/p1/c1');
      expect(child?.name).toBe('C1');
      expect(child?.body).toBe('body of c1\n\nLinks:\n- up: [[docs:acme#notion/p1]]');
    });

    it('cuts a description over the page bound to fit, ending it with an ellipsis, and saves the item', async () => {
      const { run, page } = setup();
      const long = 'word '.repeat(400).trim();
      // 100 tokens by the stores' estimate: exactly at the bound, so it must not be cut. One more word
      // would make 101.
      const atLimit = 'wwww' + ' word'.repeat(99);
      await run([upsert({ sourceId: 'kept', description: 'short', parent: null })]);

      const receipt = await run([
        upsert({ sourceId: 'long', description: long, parent: null }),
        upsert({ sourceId: 'kept', description: long, body: 'edited body', parent: null }),
        upsert({ sourceId: 'exact', description: atLimit, parent: null }),
        upsert({ sourceId: 'astral', description: '😀'.repeat(400), parent: null }),
      ]);
      expect(receipt).toMatchObject({ outcome: 'succeeded', counts: { created: 3, updated: 1, refused: 0 } });

      for (const key of ['notion/long', 'notion/kept']) {
        const description = (await page(key))!.description!;
        expect(description.endsWith('…')).toBe(true);
        expect(long.startsWith(description.slice(0, -1).trimEnd())).toBe(true);
        // Cut near the bound, not far short of it; the store itself refuses anything over it.
        expect(description.length).toBeGreaterThan(300);
      }
      expect(await page('notion/kept')).toMatchObject({ body: expect.stringContaining('edited body') });
      expect(await page('notion/exact')).toMatchObject({ description: atLimit });
      // Cut on a code point, never inside a surrogate pair.
      const astral = (await page('notion/astral'))!.description!;
      expect(astral.endsWith('…')).toBe(true);
      expect(/^(😀)+…$/u.test(astral)).toBe(true);

      // Sending the same long description again changes nothing.
      expect(await run([upsert({ sourceId: 'long', description: long, parent: null })])).toMatchObject({
        outcome: 'succeeded',
        counts: { created: 0, updated: 0, refused: 0 },
      });
    });

    it('tells change listeners about each page an import created, moved, updated or removed', async () => {
      const { knowledge, run, page } = setup();
      const events: KnowledgeChangeEvent[] = [];
      knowledge.onChange(event => events.push(event));
      const pages = () => events.flatMap(event => (event.kind === 'page' ? [`${event.op} ${event.pageId}`] : []));

      // The child arrives before its parent, so it waits under the target until the parent lands.
      await run([upsert({ sourceId: 'c1', parent: 'p1' })]);
      const anchor = (await page('notion'))!;
      const child = (await page('notion/c1'))!;
      expect(pages()).toEqual([`create ${anchor.id}`, `create ${child.id}`]);
      expect(events.filter(event => event.kind === 'page').every(event => event.scopeId === anchor.scopeId)).toBe(true);

      events.length = 0;
      await run([upsert({ sourceId: 'p1' })]);
      const parent = (await page('notion/p1'))!;
      expect(pages()).toEqual([`create ${parent.id}`, `move ${child.id}`]);

      // A refused op reports nothing; only the write that landed beside it does.
      events.length = 0;
      const mixed = await run([upsert({ sourceId: 'p1', parent: 'p1' }), upsert({ sourceId: 'p2' })]);
      expect(mixed).toMatchObject({ counts: { created: 1, refused: 1 } });
      expect(pages()).toEqual([`create ${(await page('notion/p2'))!.id}`]);

      events.length = 0;
      await run([upsert({ sourceId: 'p1', body: 'changed' })]);
      expect(pages()).toEqual([`update ${parent.id}`]);

      events.length = 0;
      await run([{ op: 'remove', sourceId: 'c1' }]);
      expect(pages()).toEqual([`delete ${child.id}`]);
    });

    it('settles pages whose parent and link targets arrive in a later run, a bounded slice at a time', async () => {
      const { run, page } = setup();
      const children = Array.from({ length: 60 }, (_, i) =>
        upsert({ sourceId: `c${String(i).padStart(2, '0')}`, parent: 'p', links: [{ sourceId: 'p', rel: 'up' }] }),
      );
      expect(await run(children)).toMatchObject({ outcome: 'succeeded', chain: false, counts: { created: 60 } });
      expect((await page('notion/c00'))?.body).toBe('body of c00');

      // The parent's flush settles 50 and leaves the rest pending; the runner drains it with an empty flush.
      expect(await run([upsert({ sourceId: 'p' })])).toMatchObject({
        outcome: 'succeeded',
        chain: false,
        counts: { created: 1, moved: 60 },
      });
      expect(await page('notion/c00')).toBeNull();
      expect((await page('notion/p/c59'))?.body).toBe('body of c59\n\nLinks:\n- up: [[docs:acme#notion/p]]');
      expect(await run([upsert({ sourceId: 'p' })])).toMatchObject({ counts: { unchanged: 1, moved: 0, updated: 0 } });
    });

    it('a later run that imports nothing still finishes settle work an earlier run left', async () => {
      const { knowledge, run, page } = setup();
      const host = knowledge.importers!.host;
      const first = await host.startRun('b1');
      if (first.status !== 'started') throw new Error('not started');
      const children = Array.from({ length: 60 }, (_, i) =>
        upsert({ sourceId: `c${String(i).padStart(2, '0')}`, parent: 'p', links: [{ sourceId: 'p', rel: 'up' }] }),
      );
      await flushOnce(host, first.runId, first.generation, 1, children);
      // The parent arrives and settles 50; the run ends there, with 10 left.
      expect(await flushOnce(host, first.runId, first.generation, 2, [upsert({ sourceId: 'p' })])).toMatchObject({
        moved: 50,
        pending: true,
      });
      await host.finishRun({
        runId: first.runId,
        generation: first.generation,
        outcome: 'succeeded',
        backlog: false,
        lastSeq: 2,
      });
      const left = (await (await knowledge.getStorage()).importers!.listNodes('b1', { unsettled: true })).items;
      expect(left).toHaveLength(10);

      // An incremental importer with nothing new: no items, no state.
      expect(await run([])).toMatchObject({ outcome: 'succeeded', chain: false, counts: { moved: 10 } });
      expect(await page('notion/c59')).toBeNull();
      expect((await page('notion/p/c59'))?.body).toBe('body of c59\n\nLinks:\n- up: [[docs:acme#notion/p]]');
      expect((await (await knowledge.getStorage()).importers!.listNodes('b1', { unsettled: true })).items).toEqual([]);
    });

    it('rewrites resolved links to a page and its subtree when settling moves it under a late parent', async () => {
      const { knowledge, run, page } = setup();
      await run([
        upsert({
          sourceId: 'a',
          links: [
            { sourceId: 'b', rel: 'see' },
            { sourceId: 'c', rel: 'deep' },
          ],
        }),
        upsert({ sourceId: 'b', parent: 'p' }),
        upsert({ sourceId: 'c', parent: 'b' }),
      ]);
      expect((await page('notion/a'))?.body).toBe(
        'body of a\n\nLinks:\n- deep: [[docs:acme#notion/b/c]]\n- see: [[docs:acme#notion/b]]',
      );

      // a isn't sent again; settling b under p moves c with it.
      expect(await run([upsert({ sourceId: 'p' })])).toMatchObject({ outcome: 'succeeded', counts: { moved: 1 } });
      const linker = await page('notion/a');
      expect(linker?.body).toBe(
        'body of a\n\nLinks:\n- deep: [[docs:acme#notion/p/b/c]]\n- see: [[docs:acme#notion/p/b]]',
      );
      const storage = await knowledge.getStorage();
      const moved = [(await page('notion/p/b'))!.id, (await page('notion/p/b/c'))!.id];
      for (const id of moved) expect(await storage.listPageBodyLinkSources({ toPageIds: [id] })).toContain(linker!.id);
      expect(await run([upsert({ sourceId: 'p' })])).toMatchObject({ counts: { unchanged: 1, moved: 0, updated: 0 } });
    });

    it('repairs linking pages that sort before the settle cursor when settling moves their target past the cap', async () => {
      const { knowledge, run, page } = setup();
      const linkers = Array.from({ length: 105 }, (_, i) =>
        upsert({ sourceId: `a${String(i).padStart(3, '0')}`, links: [{ sourceId: 'b' }] }),
      );
      await run([...linkers, upsert({ sourceId: 'b', parent: 'p' }), upsert({ sourceId: 'orphan', parent: 'never' })]);

      // Settling b under p happens after the cursor has passed a000–a104; the same run goes back for
      // them once, and still finishes with the orphan whose parent never arrives left waiting.
      expect(await run([upsert({ sourceId: 'p' })])).toMatchObject({ outcome: 'succeeded', chain: false });
      for (const { item } of linkers as Extract<KnowledgeImporterPageOp, { op: 'upsert' }>[]) {
        expect((await page(`notion/${item.sourceId}`))?.body).toBe(
          `body of ${item.sourceId}\n\nLinks:\n- [[docs:acme#notion/p/b]]`,
        );
      }
      const storage = await knowledge.getStorage();
      expect((await storage.importers!.listNodes('b1', { unsettled: true })).items.map(n => n.sourceId)).toEqual([
        'orphan',
      ]);
      expect(await run([])).toMatchObject({ outcome: 'succeeded', chain: false, counts: { moved: 0, updated: 0 } });
    });

    it('goes back for deferred linkers when the settle slice that moved their target ends at its move cap', async () => {
      const { knowledge, run, page } = setup();
      const linkers = Array.from({ length: 105 }, (_, i) =>
        upsert({ sourceId: `a${String(i).padStart(3, '0')}`, links: [{ sourceId: 'b' }] }),
      );
      // b and z000–z049 wait for p: 51 moves, so the slice that moves b stops at the 50-move cap with
      // z049 still ahead of its cursor.
      const waiting = Array.from({ length: 50 }, (_, i) =>
        upsert({ sourceId: `z${String(i).padStart(3, '0')}`, parent: 'p' }),
      );
      await run([...linkers, upsert({ sourceId: 'b', parent: 'p' }), ...waiting]);

      expect(await run([upsert({ sourceId: 'p' })])).toMatchObject({ outcome: 'succeeded' });
      for (const { item } of linkers as Extract<KnowledgeImporterPageOp, { op: 'upsert' }>[]) {
        expect((await page(`notion/${item.sourceId}`))?.body).toBe(
          `body of ${item.sourceId}\n\nLinks:\n- [[docs:acme#notion/p/b]]`,
        );
      }
      expect(await page('notion/p/z049')).toBeTruthy();
      const storage = await knowledge.getStorage();
      expect((await storage.importers!.listNodes('b1', { unsettled: true })).items).toEqual([]);
    }, 30_000);

    it('counts a page that links into its own subtree when deciding whether a move left linkers behind', async () => {
      const { knowledge, run, page } = setup();
      // The linking list's first 101 are a000–a099 and b itself; c000 is the 101st other linker.
      const linkers = [...Array.from({ length: 100 }, (_, i) => `a${String(i).padStart(3, '0')}`), 'c000'].map(
        sourceId => upsert({ sourceId, links: [{ sourceId: 'b' }] }),
      );
      await run([...linkers, upsert({ sourceId: 'b', parent: 'p', links: [{ sourceId: 'b' }] })]);

      expect(await run([upsert({ sourceId: 'p' })])).toMatchObject({ outcome: 'succeeded' });
      for (const { item } of linkers as Extract<KnowledgeImporterPageOp, { op: 'upsert' }>[]) {
        expect((await page(`notion/${item.sourceId}`))?.body).toBe(
          `body of ${item.sourceId}\n\nLinks:\n- [[docs:acme#notion/p/b]]`,
        );
      }
      const storage = await knowledge.getStorage();
      expect((await storage.importers!.listNodes('b1', { unsettled: true })).items).toEqual([]);
    }, 30_000);

    it('rewrites resolved links to a page the source moved to another parent', async () => {
      const { run, page } = setup();
      await run([
        upsert({ sourceId: 'p1' }),
        upsert({ sourceId: 'p2' }),
        upsert({ sourceId: 'b', parent: 'p1' }),
        upsert({ sourceId: 'a', links: [{ sourceId: 'b' }] }),
      ]);
      expect((await page('notion/a'))?.body).toBe('body of a\n\nLinks:\n- [[docs:acme#notion/p1/b]]');

      expect(await run([upsert({ sourceId: 'b', parent: 'p2' })])).toMatchObject({
        outcome: 'succeeded',
        counts: { moved: 1, updated: 1 },
      });
      expect((await page('notion/a'))?.body).toBe('body of a\n\nLinks:\n- [[docs:acme#notion/p2/b]]');
      expect(await run([upsert({ sourceId: 'b', parent: 'p2' })])).toMatchObject({
        counts: { unchanged: 1, moved: 0, updated: 0 },
      });
    });

    it('renders a link to a page an earlier op in the same flush moved, at its new path', async () => {
      const { run, page } = setup();
      await run([upsert({ sourceId: 'p1' }), upsert({ sourceId: 'p2' }), upsert({ sourceId: 'b', parent: 'p1' })]);
      expect(
        await run([upsert({ sourceId: 'b', parent: 'p2' }), upsert({ sourceId: 'a', links: [{ sourceId: 'b' }] })]),
      ).toMatchObject({ outcome: 'succeeded', counts: { created: 1, moved: 1 } });
      expect((await page('notion/a'))?.body).toBe('body of a\n\nLinks:\n- [[docs:acme#notion/p2/b]]');
    });

    it('leaves a link unresolved when an earlier op in the same flush removed its target', async () => {
      const { run, page } = setup();
      await run([upsert({ sourceId: 'p1' }), upsert({ sourceId: 'b', parent: 'p1' })]);
      await run([{ op: 'remove', sourceId: 'b' }, upsert({ sourceId: 'a', links: [{ sourceId: 'b' }] })]);
      expect(await page('notion/p1/b')).toBeNull();
      expect((await page('notion/a'))?.body).toBe('body of a');
    });

    it("keeps a source's own Links: text byte for byte when links are rewritten or resolved", async () => {
      const { run, page } = setup();
      const own = 'Links:\n- [[docs:acme#notion/p1/b]]\n\nImportant paragraph';
      await run([
        upsert({ sourceId: 'p1' }),
        upsert({ sourceId: 'p2' }),
        upsert({ sourceId: 'b', parent: 'p1' }),
        // Its own text names b's path, but it declares no links: the importer never rewrites it.
        upsert({ sourceId: 'a', body: own }),
        upsert({ sourceId: 'z', body: own, links: [{ sourceId: 'b' }] }),
        upsert({ sourceId: 'w', body: own, links: [{ sourceId: 'q' }] }),
      ]);
      expect((await page('notion/a'))?.body).toBe(own);
      expect((await page('notion/z'))?.body).toBe(`${own}\n\nLinks:\n- [[docs:acme#notion/p1/b]]`);
      expect((await page('notion/w'))?.body).toBe(own);

      // b moves and q arrives: z's links section follows b and w gains one, and neither touches the source's text.
      await run([upsert({ sourceId: 'b', parent: 'p2' }), upsert({ sourceId: 'q' })]);
      expect((await page('notion/a'))?.body).toBe(own);
      expect((await page('notion/z'))?.body).toBe(`${own}\n\nLinks:\n- [[docs:acme#notion/p2/b]]`);
      expect((await page('notion/w'))?.body).toBe(`${own}\n\nLinks:\n- [[docs:acme#notion/q]]`);
    });

    it('repairs the linking page a binding owns however many other pages link to the moved page', async () => {
      const { knowledge, run, page } = setup();
      await run([upsert({ sourceId: 'p1' }), upsert({ sourceId: 'p2' }), upsert({ sourceId: 'b', parent: 'p1' })]);
      // 101 human pages link to b, and every one of their IDs sorts before any page the importer creates.
      const storage = await knowledge.getStorage();
      const [scope] = await storage.getScopesByAddress(['docs:acme']);
      for (let i = 0; i <= 100; i++) {
        await storage.createPage({
          id: `00000000-0000-0000-0000-${String(i).padStart(12, '0')}`,
          parentId: scope!.id,
          key: `human-${i}`,
          name: `Human ${i}`,
          body: 'See [[docs:acme#notion/p1/b]]',
          provenance: { author: 'human' },
        });
      }
      await knowledge.reindexLinks();
      await run([upsert({ sourceId: 'a', links: [{ sourceId: 'b' }] })]);

      expect(await run([upsert({ sourceId: 'b', parent: 'p2' })])).toMatchObject({
        outcome: 'succeeded',
        counts: { moved: 1, updated: 1 },
      });
      expect((await page('notion/a'))?.body).toBe('body of a\n\nLinks:\n- [[docs:acme#notion/p2/b]]');
      expect((await page('human-0'))?.body).toBe('See [[docs:acme#notion/p1/b]]');
    });

    it('repairs linking pages past the per-move cap in the settle work that follows', async () => {
      const { knowledge, run, page } = setup();
      const linkers = Array.from({ length: 105 }, (_, i) =>
        upsert({ sourceId: `l${String(i).padStart(3, '0')}`, links: [{ sourceId: 'b' }] }),
      );
      await run([
        upsert({ sourceId: 'p1' }),
        upsert({ sourceId: 'p2' }),
        upsert({ sourceId: 'b', parent: 'p1' }),
        ...linkers,
      ]);
      expect((await page('notion/l104'))?.body).toBe('body of l104\n\nLinks:\n- [[docs:acme#notion/p1/b]]');

      expect(await run([upsert({ sourceId: 'b', parent: 'p2' })])).toMatchObject({
        outcome: 'succeeded',
        counts: { moved: 1, updated: 105 },
      });
      for (const { item } of linkers as Extract<KnowledgeImporterPageOp, { op: 'upsert' }>[]) {
        expect((await page(`notion/${item.sourceId}`))?.body).toBe(
          `body of ${item.sourceId}\n\nLinks:\n- [[docs:acme#notion/p2/b]]`,
        );
      }
      const storage = await knowledge.getStorage();
      expect((await storage.importers!.listNodes('b1', { unsettled: true })).items).toEqual([]);
      expect(await run([upsert({ sourceId: 'b', parent: 'p2' })])).toMatchObject({
        counts: { unchanged: 1, moved: 0, updated: 0 },
      });
    });

    it('a declare of a linker whose repair a move deferred still repairs it', async () => {
      const { knowledge, run, page } = setup();
      const linkers = Array.from({ length: 105 }, (_, i) =>
        upsert({ sourceId: `l${String(i).padStart(3, '0')}`, links: [{ sourceId: 'b' }] }),
      );
      await run([
        upsert({ sourceId: 'p1' }),
        upsert({ sourceId: 'p2' }),
        upsert({ sourceId: 'b', parent: 'p1' }),
        ...linkers,
      ]);
      // The move rewrites l000–l099 and defers the rest; l104 is declared, unchanged, before settle reaches it.
      expect(
        await run([
          upsert({ sourceId: 'b', parent: 'p2' }),
          { op: 'declare', item: { sourceId: 'l104', title: 'L104' } },
        ]),
      ).toMatchObject({ outcome: 'succeeded' });
      await run([]);
      expect((await page('notion/l104'))?.body).toBe('body of l104\n\nLinks:\n- [[docs:acme#notion/p2/b]]');
      const storage = await knowledge.getStorage();
      expect((await storage.importers!.listNodes('b1', { unsettled: true })).items).toEqual([]);
    });

    it('reports nothing pending, and does not chain, when its own settle slice clears the last waiting node', async () => {
      const { knowledge } = setup();
      const host = knowledge.importers!.host;
      const flushAndFinish = async (ops: KnowledgeImporterPageOp[]) => {
        const started = await host.startRun('b1');
        if (started.status !== 'started') throw new Error('not started');
        const receipt = await flushOnce(host, started.runId, started.generation, 1, ops);
        const finished = await host.finishRun({
          runId: started.runId,
          generation: started.generation,
          outcome: 'succeeded',
          backlog: false,
          lastSeq: 1,
        });
        return { receipt, finished };
      };
      const linkers = Array.from({ length: 105 }, (_, i) =>
        upsert({ sourceId: `a${String(i).padStart(3, '0')}`, links: [{ sourceId: 'b' }] }),
      );
      await flushAndFinish([...linkers, upsert({ sourceId: 'b' }), upsert({ sourceId: 'q' })]);
      // Moving b rewrites 100 of its linkers and leaves 5 for the flush's settle slice, which repairs them.
      const { receipt, finished } = await flushAndFinish([upsert({ sourceId: 'b', parent: 'q' })]);
      expect(receipt).toMatchObject({ moved: 1, refused: [], pending: false });
      expect(finished).toMatchObject({ outcome: 'succeeded', chain: false });
      const storage = await knowledge.getStorage();
      expect((await storage.importers!.listNodes('b1', { unsettled: true })).items).toEqual([]);
    });

    it('a run that imports nothing does not chain on a parent that never arrives', async () => {
      const { run, page } = setup();
      await run([upsert({ sourceId: 'orphan', parent: 'never' })]);
      expect(await run([])).toMatchObject({ outcome: 'succeeded', chain: false, counts: { moved: 0 } });
      expect(await page('notion/orphan')).toBeTruthy();
    });

    it('escapes source IDs into keys and writes nothing on an unchanged rerun', async () => {
      const { run, page } = setup();
      await run([upsert({ sourceId: 'a/b:c' })]);
      const first = await page('notion/a~2Fb~3Ac');
      expect(first).toBeTruthy();
      const again = await run([upsert({ sourceId: 'a/b:c' })]);
      expect(again).toMatchObject({ counts: { created: 0, updated: 0, unchanged: 1 } });
      expect((await page('notion/a~2Fb~3Ac'))?.version).toBe(first!.version);
    });

    it('takes over a page someone wrote at the target as its folder, keeping its body and children', async () => {
      const { knowledge, run, page } = setup();
      await knowledge.upsertPage({ scope: 'docs:acme', path: 'notion', name: 'Mine', body: 'human' });
      await knowledge.upsertPage({ scope: 'docs:acme', path: 'notion/notes', name: 'Notes', body: 'kept' });
      const folder = await page('notion');
      const receipt = await run([upsert({ sourceId: 'p1' })]);
      expect(receipt).toMatchObject({ outcome: 'succeeded', counts: { created: 1, refused: 0 } });
      expect(await page('notion')).toMatchObject({ id: folder!.id, name: 'Mine', body: 'human' });
      expect((await page('notion/notes'))?.body).toBe('kept');
      expect((await page('notion/p1'))?.body).toBe('body of p1');
      const again = await run([upsert({ sourceId: 'p2' })]);
      expect(again).toMatchObject({ counts: { created: 1, refused: 0 } });
    });

    it("uses another binding's item page at its target as its folder, which stays that binding's item", async () => {
      const { knowledge, run, page } = setup([
        { id: 'b1', target: 'docs:acme#notion' },
        { id: 'b2', target: 'docs:acme#linear' },
      ]);
      await run([upsert({ sourceId: 'notion' })], 'b2');
      // A human moves b2's imported page to where b1's target goes.
      await knowledge.movePage({ scope: 'docs:acme', path: 'linear/notion', parent: '' });
      const moved = await page('notion');
      const receipt = await run([upsert({ sourceId: 'p1' })]);
      expect(receipt).toMatchObject({ outcome: 'succeeded', counts: { created: 1, refused: 0 } });
      expect(await page('notion')).toMatchObject({ id: moved!.id, body: 'body of notion' });
      expect((await page('notion/p1'))?.body).toBe('body of p1');
      // b2 still tracks it, and keeps updating it where the person put it.
      const again = await run([upsert({ sourceId: 'notion', body: 'b2 again' })], 'b2');
      expect(again).toMatchObject({ counts: { created: 0, updated: 1, refused: 0 } });
      expect(await page('notion')).toMatchObject({ id: moved!.id, body: 'b2 again' });
      expect(await page('linear/notion')).toBeNull();
      expect(await page('notion/p1')).toBeTruthy();
    });

    it("shares another binding's folder at its target, and both keep writing under it", async () => {
      const { knowledge, run, page } = setup([
        { id: 'b1', target: 'docs:acme#notion' },
        { id: 'b2', target: 'docs:acme#linear/notion' },
      ]);
      await run([upsert({ sourceId: 'l1' })], 'b2');
      // A human moves b2's folder to where b1's target goes.
      await knowledge.movePage({ scope: 'docs:acme', path: 'linear/notion', parent: '' });
      const folder = await page('notion');
      const receipt = await run([upsert({ sourceId: 'p1' })]);
      expect(receipt).toMatchObject({ outcome: 'succeeded', counts: { created: 1, refused: 0 } });
      expect((await page('notion'))?.id).toBe(folder!.id);
      expect(await page('notion/p1')).toBeTruthy();
      // b2's folder is pinned by id, so b2 keeps writing under it where the person moved it.
      const b2 = await run([upsert({ sourceId: 'l2' })], 'b2');
      expect(b2).toMatchObject({ counts: { created: 1, refused: 0 } });
      expect(await page('notion/l2')).toBeTruthy();
      expect(await page('linear/notion')).toBeNull();
    });

    it("takes over a page someone else wrote at an item's path, keeping its id, and lands the rest of the flush", async () => {
      const { knowledge, run, page } = setup();
      await run([upsert({ sourceId: 'p1' })]);
      await knowledge.upsertPage({ scope: 'docs:acme', path: 'notion/p2', name: 'Human', body: 'mine' });
      const human = await page('notion/p2');
      const receipt = await run([upsert({ sourceId: 'p2' }), upsert({ sourceId: 'p3' })]);
      expect(receipt).toMatchObject({ counts: { created: 1, updated: 1, refused: 0 } });
      const taken = await page('notion/p2');
      expect(taken).toMatchObject({ id: human!.id, name: 'P2', body: 'body of p2' });
      expect(await page('notion/p3')).toBeTruthy();

      // It is owned now: the next run updates it like any page the binding created.
      const again = await run([upsert({ sourceId: 'p2', body: 'newer' })]);
      expect(again).toMatchObject({ counts: { updated: 1, refused: 0 } });
      expect((await page('notion/p2'))?.body).toBe('newer');
    });

    it('never deletes a page it took over: removed from the source, it is kept as a stub', async () => {
      const { knowledge, run, page } = setup();
      await run([upsert({ sourceId: 'p1' })]);
      await knowledge.upsertPage({ scope: 'docs:acme', path: 'notion/p2', name: 'Human', body: 'mine' });
      const human = await page('notion/p2');
      await run([upsert({ sourceId: 'p2' })]);

      const removed = await run([
        { op: 'remove', sourceId: 'p2' },
        { op: 'remove', sourceId: 'p1' },
      ]);
      expect(removed).toMatchObject({ counts: { stubbed: 1, removed: 1, refused: 0 } });
      expect(await page('notion/p1')).toBeNull();
      // Its hand-written body comes back.
      expect(await page('notion/p2')).toMatchObject({ id: human!.id, body: 'mine' });

      // A stub it took over comes back to life when the source sends the item again.
      const back = await run([upsert({ sourceId: 'p2', body: 'back' })]);
      expect(back).toMatchObject({ counts: { updated: 1, refused: 0 } });
      expect(await page('notion/p2')).toMatchObject({ id: human!.id, body: 'back' });
    });

    it('keeps the body it took over in a note, and leaves a page that had no body as a stub', async () => {
      const { knowledge, run, page } = setup();
      await knowledge.upsertPage({
        scope: 'docs:acme',
        path: 'notion/p1',
        name: 'Human',
        body: 'mine\n\nwith [[docs:acme#notion]]',
      });
      await knowledge.upsertPage({ scope: 'docs:acme', path: 'notion/p2', name: 'Empty', body: '' });
      expect(await run([upsert({ sourceId: 'p1' }), upsert({ sourceId: 'p2' })])).toMatchObject({
        counts: { updated: 2, refused: 0 },
      });
      const storage = await knowledge.getStorage();
      const taken = await page('notion/p1');
      const { notes } = await storage.listNotes({ pageId: taken!.id, read: 'all' });
      expect(notes.map(n => n.text)).toEqual([
        'The body this page had before an importer took it over:\n\nmine\n\nwith [[docs:acme#notion]]',
      ]);
      expect(notes[0]!.mentions).toEqual([]);
      const empty = await page('notion/p2');
      expect((await storage.listNotes({ pageId: empty!.id, read: 'all' })).notes).toEqual([]);

      // A later resend still replaces the body, and keeps the one note.
      await run([upsert({ sourceId: 'p1', body: 'newer' })]);
      expect((await storage.listNotes({ pageId: taken!.id, read: 'all' })).notes).toHaveLength(1);

      expect(
        await run([
          { op: 'remove', sourceId: 'p1' },
          { op: 'remove', sourceId: 'p2' },
        ]),
      ).toMatchObject({
        counts: { stubbed: 2, removed: 0, refused: 0 },
      });
      expect((await page('notion/p1'))?.body).toBe('mine\n\nwith [[docs:acme#notion]]');
      expect((await page('notion/p2'))?.body).toBe(
        'Removed from the source. Kept because the page was here before the import.',
      );
    });

    it('keeps the hand-written body when a declare takes the page over and a later upsert writes it', async () => {
      const { knowledge, run, page } = setup();
      await run([upsert({ sourceId: 'p0' })]);
      await knowledge.upsertPage({ scope: 'docs:acme', path: 'notion/p1', name: 'Human', body: 'mine' });
      const human = await page('notion/p1');
      const storage = await knowledge.getStorage();

      expect(await run([{ op: 'declare', item: { sourceId: 'p1', title: 'P1' } }])).toMatchObject({
        counts: { updated: 1, refused: 0 },
      });
      // Saved at the takeover itself, before any op sends a body.
      expect((await storage.listNotes({ pageId: human!.id, read: 'all' })).notes.map(n => n.text)).toEqual([
        'The body this page had before an importer took it over:\n\nmine',
      ]);

      await run([upsert({ sourceId: 'p1', body: 'imported' })]);
      expect((await page('notion/p1'))?.body).toBe('imported');

      expect(await run([{ op: 'remove', sourceId: 'p1' }])).toMatchObject({ counts: { stubbed: 1, refused: 0 } });
      expect(await page('notion/p1')).toMatchObject({ id: human!.id, body: 'mine' });
    });

    it('keeps the hand-written body when the takeover sends that same body', async () => {
      const { knowledge, run, page } = setup();
      await run([upsert({ sourceId: 'p0' })]);
      await knowledge.upsertPage({ scope: 'docs:acme', path: 'notion/p1', name: 'Human', body: 'mine' });
      const human = await page('notion/p1');

      await run([upsert({ sourceId: 'p1', body: 'mine' })]);
      await run([upsert({ sourceId: 'p1', body: 'imported' })]);

      expect(await run([{ op: 'remove', sourceId: 'p1' }])).toMatchObject({ counts: { stubbed: 1, refused: 0 } });
      expect(await page('notion/p1')).toMatchObject({ id: human!.id, body: 'mine' });
    });

    it('takes over a hand-written page while its item waits for its parent, and keeps its body through the move', async () => {
      const { knowledge, run, page } = setup();
      await run([upsert({ sourceId: 'p0' })]);
      await knowledge.upsertPage({ scope: 'docs:acme', path: 'notion/c1', name: 'Human', body: 'mine' });
      await knowledge.upsertPage({ scope: 'docs:acme', path: 'notion/c1/h', name: 'Human child', body: 'kid' });
      const human = await page('notion/c1');

      // c1's parent hasn't arrived, so it waits at the target's root, where the hand-written page is.
      expect(await run([upsert({ sourceId: 'c1', parent: 'p1' })])).toMatchObject({
        counts: { updated: 1, refused: 0 },
      });
      expect(await page('notion/c1')).toMatchObject({ id: human!.id, body: 'body of c1' });

      // The parent arrives: the taken-over page moves under it with its human child.
      expect(await run([upsert({ sourceId: 'p1' })])).toMatchObject({ counts: { created: 1, refused: 0 } });
      expect(await page('notion/p1/c1')).toMatchObject({ id: human!.id, body: 'body of c1' });
      expect((await page('notion/p1/c1/h'))?.body).toBe('kid');

      // Removed from the source, it keeps its place and its hand-written body comes back.
      expect(await run([{ op: 'remove', sourceId: 'c1' }])).toMatchObject({ counts: { stubbed: 1, refused: 0 } });
      expect(await page('notion/p1/c1')).toMatchObject({ id: human!.id, body: 'mine' });
      expect((await page('notion/p1/c1/h'))?.body).toBe('kid');
    });

    it('writes an item again after someone deleted its page by hand, and lets its removal through', async () => {
      const { knowledge, run, page } = setup();
      await run([upsert({ sourceId: 'p1' }), upsert({ sourceId: 'c1', parent: 'p1' }), upsert({ sourceId: 'p2' })]);
      const old = await page('notion/p1/c1');
      await knowledge.removePage({ scope: 'docs:acme', path: 'notion/p1/c1' });
      await knowledge.removePage({ scope: 'docs:acme', path: 'notion/p1' });
      await knowledge.removePage({ scope: 'docs:acme', path: 'notion/p2' });

      // The child arrives alone first: its parent's page is gone too, so it waits under the target.
      const child = await run([upsert({ sourceId: 'c1', parent: 'p1', body: 'back' })]);
      expect(child).toMatchObject({ counts: { created: 1, refused: 0 } });
      expect((await page('notion/c1'))?.body).toBe('back');
      expect((await page('notion/c1'))?.id).not.toBe(old!.id);

      // The parent comes back and the child settles under it.
      const parent = await run([upsert({ sourceId: 'p1' })]);
      expect(parent).toMatchObject({ counts: { created: 1, refused: 0 } });
      expect((await page('notion/p1/c1'))?.body).toBe('back');

      // A hand-deleted page whose item the source removes: nothing to do, and nothing refused.
      const removed = await run([{ op: 'remove', sourceId: 'p2' }]);
      expect(removed).toMatchObject({ counts: { removed: 0, refused: 0 } });
      const resent = await run([upsert({ sourceId: 'p2' })]);
      expect(resent).toMatchObject({ counts: { created: 1, refused: 0 } });
    });

    it("takes over an item path that holds another binding's page, and that binding stops tracking it", async () => {
      const { knowledge, run, page } = setup([
        { id: 'b1', target: 'docs:acme#notion' },
        { id: 'b2', target: 'docs:acme#linear' },
      ]);
      await run([upsert({ sourceId: 'p1' })]);
      await run([upsert({ sourceId: 'p2' })], 'b2');
      await knowledge.movePage({ scope: 'docs:acme', path: 'linear/p2', parent: 'notion' });
      const moved = (await page('notion/p2'))!;
      // A human moves b2's page to where b1's item p2 goes; b1 writes there.
      const receipt = await run([upsert({ sourceId: 'p2', body: 'from b1' })]);
      expect(receipt).toMatchObject({ counts: { created: 0, updated: 1, refused: 0 } });
      expect(await page('notion/p2')).toMatchObject({ id: moved.id, body: 'from b1' });
      const storage = await knowledge.getStorage();
      expect(await storage.importers!.getNode('b2', 'p2')).toBeNull();
      // b2 no longer tracks it, so its next p2 is a new page at its own path.
      expect(await run([upsert({ sourceId: 'p2', body: 'from b2' })], 'b2')).toMatchObject({
        counts: { created: 1, refused: 0 },
      });
      expect((await page('linear/p2'))?.body).toBe('from b2');
      expect((await page('notion/p2'))?.body).toBe('from b1');
      // b1 took it over, so removing p2 keeps the page (as a stub of its original body).
      expect(await run([{ op: 'remove', sourceId: 'p2' }])).toMatchObject({ counts: { stubbed: 1, removed: 0 } });
      expect((await page('notion/p2'))?.id).toBe(moved.id);
    });

    it('repairs links to a hand-deleted page that is written again under another parent', async () => {
      const { knowledge, run, page } = setup();
      await run([
        upsert({ sourceId: 'P' }),
        upsert({ sourceId: 'p1', parent: 'P' }),
        upsert({ sourceId: 'p2', links: [{ sourceId: 'p1' }] }),
      ]);
      expect((await page('notion/p2'))?.body).toBe('body of p2\n\nLinks:\n- [[docs:acme#notion/P/p1]]');
      await knowledge.removePage({ scope: 'docs:acme', path: 'notion/P/p1' });
      await knowledge.removePage({ scope: 'docs:acme', path: 'notion/P' });

      // p1 comes back while its parent is still gone: it waits at the target's root. p2 isn't resent.
      expect(await run([upsert({ sourceId: 'p1', parent: 'P' })])).toMatchObject({ outcome: 'succeeded' });
      const p1 = await page('notion/p1');
      expect((await page('notion/p2'))?.body).toBe('body of p2\n\nLinks:\n- [[docs:acme#notion/p1]]');
      const storage = await knowledge.getStorage();
      expect(await storage.listPageBodyLinkSources({ toPageIds: [p1!.id] })).toContain((await page('notion/p2'))!.id);

      // Its parent returns and it moves under it; p2 follows again.
      await run([upsert({ sourceId: 'P' })]);
      expect((await page('notion/P/p1'))?.id).toBe(p1!.id);
      expect((await page('notion/p2'))?.body).toBe('body of p2\n\nLinks:\n- [[docs:acme#notion/P/p1]]');
    });

    it('leaves links alone when a hand-deleted page is written again at the same path', async () => {
      const { knowledge, run, page } = setup();
      await run([upsert({ sourceId: 'p1' }), upsert({ sourceId: 'p2', links: [{ sourceId: 'p1' }] })]);
      const p2 = await page('notion/p2');
      await knowledge.removePage({ scope: 'docs:acme', path: 'notion/p1' });
      const receipt = await run([upsert({ sourceId: 'p1' })]);
      expect(receipt).toMatchObject({ counts: { created: 1, updated: 0 } });
      expect(await page('notion/p2')).toMatchObject({ id: p2!.id, version: p2!.version, body: p2!.body });
      const storage = await knowledge.getStorage();
      expect(await storage.listPageBodyLinkSources({ toPageIds: [(await page('notion/p1'))!.id] })).toContain(p2!.id);
    });

    it('ends the run when the settings check throws, so the next run is not skipped', async () => {
      let blowUp = true;
      class Strict extends KnowledgeImporter({
        id: 'strict',
        label: 'Strict',
        settings: {
          '~standard': {
            version: 1 as const,
            vendor: 'test',
            jsonSchema: { input: () => ({ type: 'object' }), output: () => ({ type: 'object' }) },
            validate: (value: unknown) => {
              if (blowUp) throw new Error('validator blew up');
              return { value };
            },
          },
        },
      }) {
        async import(ctx: KnowledgeImporterContext<unknown, never>) {
          await ctx.items.upsert({ sourceId: 'p1', title: 'P1', body: 'body of p1' });
        }
      }
      const knowledge = new Knowledge({
        scopes: { 'docs:$orgId': {} },
        storage: fixture.storage,
        importers: [new Strict({ id: 's1', target: 'docs:acme#strict' })],
      });
      await expect(knowledge.importers!.run('s1')).rejects.toThrow('validator blew up');
      blowUp = false;
      expect(await knowledge.importers!.run('s1')).toMatchObject({ outcome: 'succeeded', counts: { created: 1 } });
    });

    it('keeps updating an imported page a person moved out of the target, where they put it', async () => {
      const { knowledge, run, page } = setup();
      await run([
        upsert({ sourceId: 'p1' }),
        upsert({ sourceId: 'c1', parent: 'p1' }),
        upsert({ sourceId: 'a', links: [{ sourceId: 'p1' }] }),
      ]);
      const before = await page('notion/p1');
      await knowledge.upsertPage({ scope: 'docs:acme', path: 'archive', name: 'Archive' });
      await knowledge.movePage({ scope: 'docs:acme', path: 'notion/p1', parent: 'archive' });

      const receipt = await run([
        upsert({ sourceId: 'p1', body: 'new' }),
        upsert({ sourceId: 'c2', parent: 'p1' }),
        upsert({ sourceId: 'a', body: 'a again', links: [{ sourceId: 'p1' }] }),
      ]);
      expect(receipt).toMatchObject({ outcome: 'succeeded', counts: { created: 1, updated: 2, moved: 0, refused: 0 } });
      expect(await page('archive/p1')).toMatchObject({ id: before!.id, body: 'new' });
      expect(await page('notion/p1')).toBeNull();
      // Children follow their parent where it is; links render from the page's real path.
      expect((await page('archive/p1/c2'))?.body).toBe('body of c2');
      expect((await page('notion/a'))?.body).toBe('a again\n\nLinks:\n- [[docs:acme#archive/p1]]');
      // Nothing left to settle: the page stays where the person put it.
      expect(await run([upsert({ sourceId: 'p1', body: 'new' })])).toMatchObject({
        chain: false,
        counts: { unchanged: 1, moved: 0, refused: 0 },
      });

      // Removed from the source with children under it, it is kept as a stub, not deleted.
      const removed = await run([{ op: 'remove', sourceId: 'p1' }]);
      expect(removed).toMatchObject({ counts: { stubbed: 1, removed: 0, refused: 0 } });
      expect((await page('archive/p1'))?.id).toBe(before!.id);
    });

    it("keeps updating an imported page a person moved into another binding's folder, where they put it", async () => {
      const { knowledge, run, page } = setup([
        { id: 'b1', target: 'docs:acme#notion' },
        { id: 'b2', target: 'docs:acme#linear' },
      ]);
      await run([upsert({ sourceId: 'p1' })]);
      await run([upsert({ sourceId: 'l1' })], 'b2');
      const before = await page('notion/p1');
      await knowledge.movePage({ scope: 'docs:acme', path: 'notion/p1', parent: 'linear/l1' });
      const receipt = await run([upsert({ sourceId: 'p1', body: 'new' })]);
      expect(receipt).toMatchObject({ counts: { updated: 1, refused: 0 } });
      expect(await page('linear/l1/p1')).toMatchObject({ id: before!.id, body: 'new' });
      // Its anchor directly, too.
      await knowledge.movePage({ scope: 'docs:acme', path: 'linear/l1/p1', parent: 'linear' });
      expect(await run([upsert({ sourceId: 'p1', body: 'newer' })])).toMatchObject({ counts: { updated: 1 } });
      expect(await page('linear/p1')).toMatchObject({ id: before!.id, body: 'newer' });
    });

    it("updates an imported page a person moved under another binding's page inside this target, and puts it back", async () => {
      const { knowledge, run, page } = setup([
        { id: 'b1', target: 'docs:acme#notion' },
        { id: 'b2', target: 'docs:acme#linear' },
      ]);
      await run([upsert({ sourceId: 'p1' })]);
      await run([upsert({ sourceId: 'l1' })], 'b2');
      // b2's page lands inside b1's target, then b1's own page goes under it.
      await knowledge.movePage({ scope: 'docs:acme', path: 'linear/l1', parent: 'notion' });
      await knowledge.movePage({ scope: 'docs:acme', path: 'notion/p1', parent: 'notion/l1' });
      const before = await page('notion/l1/p1');
      // Inside its target, b1 places it back under its parent, the anchor.
      expect(await run([upsert({ sourceId: 'p1', body: 'new' })])).toMatchObject({
        counts: { updated: 1, moved: 1, refused: 0 },
      });
      expect(await page('notion/l1/p1')).toBeNull();
      expect(await page('notion/p1')).toMatchObject({ id: before!.id, body: 'new' });
    });

    it("anchors through another binding's anchor and on another binding's item page", async () => {
      const { knowledge, run, page } = setup([
        { id: 'b1', target: 'docs:acme#hub/linear/notion' },
        { id: 'b2', target: 'docs:acme#linear' },
        { id: 'b3', target: 'docs:acme#l1' },
      ]);
      await run([upsert({ sourceId: 'l1' })], 'b2');
      // b2's anchor moves under a human page onto b1's path; b2's item page moves to the top onto b3's target.
      await knowledge.upsertPage({ scope: 'docs:acme', path: 'hub', name: 'Hub' });
      await knowledge.movePage({ scope: 'docs:acme', path: 'linear', parent: 'hub' });
      await knowledge.movePage({ scope: 'docs:acme', path: 'hub/linear/l1' });
      const l1 = await page('l1');
      expect(await run([upsert({ sourceId: 'p1' })], 'b1')).toMatchObject({ counts: { created: 1, refused: 0 } });
      expect(await page('hub/linear/notion/p1')).toBeTruthy();
      // b3 anchors on b2's item page, which stays b2's item: folders are shared.
      expect(await run([upsert({ sourceId: 'p1' })], 'b3')).toMatchObject({ counts: { created: 1, refused: 0 } });
      expect(await page('l1/p1')).toBeTruthy();
      const storage = await knowledge.getStorage();
      expect(await storage.importers!.getBinding('b3')).toMatchObject({ anchorPageId: l1!.id });
      expect(await storage.importers!.getNode('b2', 'l1')).toMatchObject({ pageId: l1!.id });
      expect(await storage.importers!.getBinding('b1')).not.toMatchObject({ anchorPageId: null });
    });

    it("keeps writing once another binding's page has taken the place of an ancestor of the anchor", async () => {
      const { knowledge, run, page } = setup([
        { id: 'b1', target: 'docs:acme#hub/notion' },
        { id: 'b2', target: 'docs:acme#linear' },
      ]);
      await run([upsert({ sourceId: 'p1' })]);
      await run([upsert({ sourceId: 'hub' })], 'b2');
      // Same keys as before, but `hub` is now b2's item page.
      await knowledge.movePage({ scope: 'docs:acme', path: 'hub/notion' });
      await knowledge.removePage({ scope: 'docs:acme', path: 'hub' });
      await knowledge.movePage({ scope: 'docs:acme', path: 'linear/hub' });
      await knowledge.movePage({ scope: 'docs:acme', path: 'notion', parent: 'hub' });
      expect(await run([upsert({ sourceId: 'p1', body: 'new' }), upsert({ sourceId: 'p2' })])).toMatchObject({
        counts: { updated: 1, created: 1, refused: 0 },
      });
      expect((await page('hub/notion/p1'))?.body).toBe('new');
      expect(await page('hub/notion/p2')).toBeTruthy();
    });

    it('anchors on one of its own pages a rebind left at the target, and stops tracking it as an item', async () => {
      const { knowledge, run, page } = setup([{ id: 'b1', target: 'docs:acme#p1' }]);
      await run([upsert({ sourceId: 'p1' })]);
      // The anchor moves away and its item `p1` takes the target path; the app then rebinds.
      await knowledge.upsertPage({ scope: 'docs:acme', path: 'old', name: 'Old' });
      const anchor = await page('p1');
      await knowledge.movePage({ scope: 'docs:acme', path: 'p1', parent: 'old' });
      await knowledge.movePage({ scope: 'docs:acme', path: 'old/p1/p1' });
      const item = await page('p1');
      const storage = await knowledge.getStorage();
      await storage.transaction(tx =>
        tx.importers!.setBindingAnchor({ bindingId: 'b1', expected: anchor!.id, pageId: null }),
      );
      expect(await run([upsert({ sourceId: 'p2' })])).toMatchObject({ counts: { created: 1, refused: 0 } });
      expect(await page('p1/p2')).toBeTruthy();
      expect(await storage.importers!.getBinding('b1')).toMatchObject({ anchorPageId: item!.id });
      expect(await storage.importers!.getNode('b1', 'p1')).toBeNull();
    });

    it('writes an item again at its configured path when a person moved its page into another scope', async () => {
      const { knowledge, run, page } = setup();
      await run([upsert({ sourceId: 'p1' })]);
      const before = await page('notion/p1');
      await knowledge.movePage({ scope: 'docs:acme', path: 'notion/p1', toScope: 'docs:other' });
      const receipt = await run([upsert({ sourceId: 'p1', body: 'new' })]);
      expect(receipt).toMatchObject({ counts: { created: 1, refused: 0 } });
      expect((await page('notion/p1'))?.body).toBe('new');
      const storage = await knowledge.getStorage();
      const [other] = await storage.getScopesByAddress(['docs:other']);
      // The moved page is an ordinary page now: left as it was, and not removed with the item.
      expect(await storage.getPageByPath({ scopeId: other!.id, path: ['p1'], read: 'all' })).toMatchObject({
        id: before!.id,
        body: 'body of p1',
      });
      expect(await run([{ op: 'remove', sourceId: 'p1' }])).toMatchObject({ counts: { removed: 1, refused: 0 } });
      expect(await storage.getPageByPath({ scopeId: other!.id, path: ['p1'], read: 'all' })).toBeTruthy();
    });

    it('keeps writing under its anchor after a person moved the anchor away from its configured path', async () => {
      const { knowledge, run, page } = setup();
      await run([upsert({ sourceId: 'p1' })]);
      await knowledge.upsertPage({ scope: 'docs:acme', path: 'archive', name: 'Archive' });
      await knowledge.movePage({ scope: 'docs:acme', path: 'notion', parent: 'archive' });
      const receipt = await run([upsert({ sourceId: 'p2' })]);
      expect(receipt).toMatchObject({ counts: { created: 1, refused: 0 } });
      expect(await page('archive/notion/p2')).toBeTruthy();
    });

    it('anchors again at its configured path after a person deleted the anchor', async () => {
      const { knowledge, run, page } = setup();
      await run([upsert({ sourceId: 'p1' })]);
      await knowledge.removePage({ scope: 'docs:acme', path: 'notion/p1' });
      await knowledge.removePage({ scope: 'docs:acme', path: 'notion' });
      expect(await run([upsert({ sourceId: 'p2' })])).toMatchObject({ counts: { created: 1, refused: 0 } });
      expect(await page('notion/p2')).toBeTruthy();
    });

    it('stubs a removed item with children, deletes a leaf, and removes a parent with its children child-first', async () => {
      const { run, page } = setup();
      await run([
        upsert({ sourceId: 'p1' }),
        upsert({ sourceId: 'c1', parent: 'p1' }),
        upsert({ sourceId: 'p2' }),
        upsert({ sourceId: 'c2', parent: 'p2' }),
      ]);
      const stubbed = await run([{ op: 'remove', sourceId: 'p1' }]);
      expect(stubbed).toMatchObject({ counts: { stubbed: 1, removed: 0 } });
      expect((await page('notion/p1'))?.body).toBe(
        'Removed from the source. Kept because pages are still nested under it.',
      );
      const both = await run([
        { op: 'remove', sourceId: 'p2' },
        { op: 'remove', sourceId: 'c2' },
      ]);
      expect(both).toMatchObject({ counts: { removed: 2, stubbed: 0 } });
      expect(await page('notion/p2')).toBeNull();
      const unknown = await run([{ op: 'remove', sourceId: 'never-seen' }]);
      expect(unknown).toMatchObject({ counts: { removed: 0, refused: 0 } });
    });

    it('a declare places an item without blanking the body an upsert wrote', async () => {
      const { run, page } = setup();
      await run([upsert({ sourceId: 'p1' })]);
      await run([{ op: 'declare', item: { sourceId: 'p1', title: 'Renamed' } }]);
      expect(await page('notion/p1')).toMatchObject({ name: 'Renamed', body: 'body of p1' });
    });

    it('replays a committed flush to its stored receipt without applying it again, and refuses other content for that seq', async () => {
      const { knowledge, page } = setup();
      const host = knowledge.importers!.host;
      const started = await host.startRun('b1');
      if (started.status !== 'started') throw new Error('not started');
      const ops = [upsert({ sourceId: 'p1' })];
      const first = await flushOnce(host, started.runId, started.generation, 1, ops);
      const version = (await page('notion/p1'))!.version;
      const replay = await flushOnce(host, started.runId, started.generation, 1, ops);
      expect(replay).toEqual(first);
      expect((await page('notion/p1'))!.version).toBe(version);

      const changed = [upsert({ sourceId: 'p1', body: 'other' })];
      const originalDigest = await knowledgeImporterFlushDigest({ ops });
      await expect(
        host.flush({
          runId: started.runId,
          generation: started.generation,
          seq: 1,
          digest: originalDigest,
          ops: changed,
        }),
      ).rejects.toMatchObject({ code: 'digest_mismatch' });
      await expect(flushOnce(host, started.runId, started.generation, 1, changed)).rejects.toMatchObject({
        code: 'digest_mismatch',
      });
      await expect(flushOnce(host, started.runId, started.generation, 3, ops)).rejects.toMatchObject({
        code: 'seq_mismatch',
      });
    });

    it('replays a receipt stored before the merged count existed with merged: 0, and keeps a stored merged count', async () => {
      const { knowledge } = setup();
      const host = knowledge.importers!.host;
      const storage = await knowledge.getStorage();
      const started = await host.startRun('b1');
      if (started.status !== 'started') throw new Error('not started');
      const { runId, generation } = started;
      const record = async (
        seq: number,
        ops: Parameters<typeof knowledgeImporterFlushDigest>[0]['ops'],
        receipt: Record<string, unknown>,
      ) => {
        const digest = await knowledgeImporterFlushDigest({ ops });
        await storage.transaction(tx =>
          tx.importers!.recordFlush({
            runId,
            generation,
            seq,
            digest,
            receipt: receipt as unknown as KnowledgeImporterFlushReceipt,
            counts: {},
          }),
        );
      };
      // A receipt written by an older host: every count but merged.
      const older = [upsert({ sourceId: 'p1' })];
      const olderReceipt = { seq: 1, created: 1, updated: 0, unchanged: 0, moved: 0, removed: 0, stubbed: 0 };
      await record(1, older, { ...olderReceipt, refused: [], pending: false });
      expect(await flushOnce(host, runId, generation, 1, older)).toEqual({
        ...olderReceipt,
        merged: 0,
        refused: [],
        pending: false,
      });
      // The same replay found only under the run lock: a concurrent identical flush committed after the peek.
      const getFlush = vi
        .spyOn(Object.getPrototypeOf(storage.importers!) as { getFlush: () => Promise<unknown> }, 'getFlush')
        .mockResolvedValueOnce(null);
      expect(await flushOnce(host, runId, generation, 1, older)).toMatchObject({ seq: 1, merged: 0 });
      expect(getFlush).toHaveBeenCalledTimes(2);
      getFlush.mockRestore();

      const newer = [upsert({ sourceId: 'p2' })];
      const newerReceipt = { ...olderReceipt, seq: 2, created: 0, merged: 3, refused: [], pending: false };
      await record(2, newer, newerReceipt);
      expect(await flushOnce(host, runId, generation, 2, newer)).toEqual(newerReceipt);
    });

    it('commits state with its flush, and replays a finish exactly once recorded', async () => {
      const { knowledge } = setup();
      const host = knowledge.importers!.host;
      const started = await host.startRun('b1');
      if (started.status !== 'started') throw new Error('not started');
      const ops = [upsert({ sourceId: 'p1' })];
      const digest = await knowledgeImporterFlushDigest({ ops, state: { cursor: 'c1' } });
      await host.flush({
        runId: started.runId,
        generation: started.generation,
        seq: 1,
        digest,
        ops,
        state: { cursor: 'c1' },
      });
      const request = {
        runId: started.runId,
        generation: started.generation,
        outcome: 'succeeded' as const,
        backlog: false,
        lastSeq: 1,
      };
      const receipt = await host.finishRun(request);
      expect(receipt.counts.created).toBe(1);
      expect(await host.finishRun(request)).toEqual(receipt);
      await expect(host.finishRun({ ...request, backlog: true })).rejects.toBeInstanceOf(
        KnowledgeImporterHostConflictError,
      );
      await expect(flushOnce(host, started.runId, started.generation, 2, ops)).rejects.toMatchObject({
        code: 'run_not_active',
      });
      const next = await host.startRun('b1');
      expect(next).toMatchObject({ status: 'started', state: { cursor: 'c1' }, lastSeq: 0 });
    });

    it("moves and stubs a page whose subtree holds another binding's page, carrying every child", async () => {
      const { knowledge, run, page } = setup([
        { id: 'b1', target: 'docs:acme#notion' },
        { id: 'b2', target: 'docs:acme#linear' },
      ]);
      await run([upsert({ sourceId: 'l1' })], 'b2');
      await run([upsert({ sourceId: 'p1' }), upsert({ sourceId: 'p2' }), upsert({ sourceId: 'p3' })]);
      // A human puts b2's page under b1's p1, and their own page under p3.
      await knowledge.movePage({ scope: 'docs:acme', path: 'linear/l1', parent: 'notion/p1' });
      await knowledge.upsertPage({ scope: 'docs:acme', path: 'notion/p3/mine', name: 'Mine', body: 'human' });

      const move = await run([upsert({ sourceId: 'p1', parent: 'p2' })]);
      expect(move).toMatchObject({ counts: { moved: 1, refused: 0 } });
      expect(await page('notion/p2/p1/l1')).toBeTruthy();

      const remove = await run([{ op: 'remove', sourceId: 'p1' }]);
      expect(remove).toMatchObject({ counts: { stubbed: 1, removed: 0, refused: 0 } });
      expect(await page('notion/p2/p1/l1')).toBeTruthy();

      const human = await run([upsert({ sourceId: 'p3', parent: 'p2' })]);
      expect(human).toMatchObject({ counts: { moved: 1, refused: 0 } });
      expect((await page('notion/p2/p3/mine'))?.body).toBe('human');
    });

    it('reclaims a run past its deadline at the next start, and refuses its runner after that', async () => {
      const { knowledge } = setup();
      const host = knowledge.importers!.host;
      const orphan = await host.startRun('b1', { deadline: Date.now() + 1500 });
      if (orphan.status !== 'started') throw new Error('not started');
      const ops = [upsert({ sourceId: 'p1' })];
      const committed = await flushOnce(host, orphan.runId, orphan.generation, 1, ops);
      await new Promise(resolve => setTimeout(resolve, 1600));

      const next = await host.startRun('b1');
      expect(next.status).toBe('started');
      const storage = await knowledge.getStorage();
      expect(await storage.importers!.getRun(orphan.runId)).toMatchObject({
        status: 'failed',
        finish: { outcome: 'failed', lastSeq: 1, error: { code: 'stopped' } },
      });
      // Its runner is fenced, but can still learn what it committed.
      expect(await flushOnce(host, orphan.runId, orphan.generation, 1, ops)).toEqual(committed);
      await expect(
        flushOnce(host, orphan.runId, orphan.generation, 2, [upsert({ sourceId: 'p2' })]),
      ).rejects.toMatchObject({ status: 409, code: 'run_not_active' });
      await expect(
        host.finishRun({
          runId: orphan.runId,
          generation: orphan.generation,
          outcome: 'succeeded',
          backlog: false,
          lastSeq: 1,
        }),
      ).rejects.toMatchObject({ status: 409 });
    });

    it('reclaims a run whose heartbeat went stale, and never one whose runner is alive', async () => {
      const { knowledge } = setup();
      const host = knowledge.importers!.host;
      const live = await host.startRun('b1');
      if (live.status !== 'started') throw new Error('not started');
      await host.heartbeat(live.runId, live.generation);
      expect((await host.startRun('b1')).status).toBe('skipped');
      const storage = await knowledge.getStorage();
      expect((await storage.importers!.getRun(live.runId))?.status).toBe('running');

      // Six minutes on, with no heartbeat since: past the 5-minute default.
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 6 * 60_000 });
      try {
        const next = await host.startRun('b1');
        expect(next.status).toBe('started');
        expect(await storage.importers!.getRun(live.runId)).toMatchObject({
          status: 'failed',
          finish: { error: { code: 'stopped' } },
        });
        expect(await host.heartbeat(live.runId, live.generation)).toEqual({ cancel: true });
      } finally {
        vi.useRealTimers();
      }
    });

    it('rolls the whole flush back, receipt included, when the sink fails unexpectedly', async () => {
      const { knowledge, page } = setup();
      const host = knowledge.importers!.host;
      const started = await host.startRun('b1');
      if (started.status !== 'started') throw new Error('not started');
      const ops = [upsert({ sourceId: 'p1' }), upsert({ sourceId: 'p2' })];

      // Every transaction view shares the store's prototype, so this reaches the flush's writes.
      const proto = Object.getPrototypeOf(await knowledge.getStorage()) as {
        replacePageBodyLinks: (...args: unknown[]) => Promise<void>;
        applyPageWrites?: (input: { writes: Array<{ op: string }> }) => Promise<void>;
      };
      // Op by op, the second page's link write fails; batched, the one write of every page's links.
      const original = proto.replacePageBodyLinks;
      let calls = 0;
      const spy = vi.spyOn(proto, 'replacePageBodyLinks').mockImplementation(function (this: unknown, ...args) {
        if (++calls === 2) return Promise.reject(new Error('link index is down'));
        return original.apply(this, args);
      });
      const originalWrites = proto.applyPageWrites;
      let linkBatches = 0;
      const batch = originalWrites
        ? vi
            .spyOn(proto as Required<typeof proto>, 'applyPageWrites')
            .mockImplementation(function (this: unknown, input) {
              if (input.writes.every(write => write.op === 'replace-links') && ++linkBatches === 1) {
                return Promise.reject(new Error('link index is down'));
              }
              return originalWrites.call(this, input);
            })
        : null;
      try {
        await expect(flushOnce(host, started.runId, started.generation, 1, ops)).rejects.toThrow();
      } finally {
        spy.mockRestore();
        batch?.mockRestore();
      }
      expect(calls === 2 || linkBatches === 1).toBe(true);
      expect(await page('notion')).toBeNull();
      expect(await page('notion/p1')).toBeNull();

      // Nothing was recorded for seq 1, so the resend applies it rather than replaying a receipt.
      const resent = await flushOnce(host, started.runId, started.generation, 1, ops);
      expect(resent).toMatchObject({ seq: 1, created: 2 });
      expect(await page('notion/p2')).toBeTruthy();
    });

    it('runs two bindings at the same target: whichever runs last takes the page over', async () => {
      const { run, page } = setup([
        { id: 'b1', target: 'docs:acme#notion' },
        { id: 'b2', target: 'docs:acme#notion' },
      ]);
      expect(await run([upsert({ sourceId: 'p1', body: 'from b1' })])).toMatchObject({
        counts: { created: 1, refused: 0 },
      });
      const first = await page('notion/p1');
      expect(await run([upsert({ sourceId: 'p1', body: 'from b2' })], 'b2')).toMatchObject({
        counts: { created: 0, updated: 1, refused: 0 },
      });
      expect(await page('notion/p1')).toMatchObject({ id: first!.id, body: 'from b2' });
      // b1 no longer tracks it, so its next run takes it back rather than making a second page.
      expect(await run([upsert({ sourceId: 'p1', body: 'from b1' })])).toMatchObject({
        counts: { created: 0, updated: 1, refused: 0 },
      });
      expect(await page('notion/p1')).toMatchObject({ id: first!.id, body: 'from b1' });
      expect(await page('notion')).toBeTruthy();
    });

    for (const [name, order] of [
      ['the first binding', ['b1', 'b2', 'b1']],
      ['the second binding', ['b2', 'b1', 'b2']],
    ] as const) {
      it(`removes its own items with a removal-only flush after another binding wrote to the same target last (${name} removes)`, async () => {
        const { run, page } = setup([
          { id: 'b1', target: 'docs:acme#notion' },
          { id: 'b2', target: 'docs:acme#notion' },
        ]);
        const [first, second, remover] = order;
        expect(
          await run([upsert({ sourceId: `${first}-a` }), upsert({ sourceId: `${first}-b` })], first),
        ).toMatchObject({
          counts: { created: 2, refused: 0 },
        });
        expect(await run([upsert({ sourceId: `${second}-q` })], second)).toMatchObject({ counts: { created: 1 } });
        if (remover === first) {
          expect(await run([{ op: 'remove', sourceId: `${first}-b` }], first)).toMatchObject({
            counts: { removed: 1, refused: 0 },
          });
          expect(await page(`notion/${first}-b`)).toBeNull();
        } else {
          await run([upsert({ sourceId: `${first}-c` })], first);
          expect(await run([{ op: 'remove', sourceId: `${second}-q` }], second)).toMatchObject({
            counts: { removed: 1, refused: 0 },
          });
          expect(await page(`notion/${second}-q`)).toBeNull();
        }
        expect(await page(`notion/${first}-a`)).toBeTruthy();
      });
    }

    it("queues another binding's linking pages when a move carries its pages, and its next empty run repairs them", async () => {
      const { run, page } = setup([
        { id: 'b1', target: 'docs:acme#notion' },
        { id: 'b2', target: 'docs:acme#notion/a1/linear' },
      ]);
      await run([upsert({ sourceId: 'a0' }), upsert({ sourceId: 'a1' })]);
      await run([upsert({ sourceId: 'q1' }), upsert({ sourceId: 'q2', links: [{ sourceId: 'q1' }] })], 'b2');
      expect((await page('notion/a1/linear/q2'))?.body).toContain('[[docs:acme#notion/a1/linear/q1]]');
      // b1 moves a1, and b2's folder with it.
      expect(await run([upsert({ sourceId: 'a1', parent: 'a0' })])).toMatchObject({ counts: { moved: 1, refused: 0 } });
      expect(await page('notion/a0/a1/linear/q1')).toBeTruthy();
      // b2 has nothing new, and its run still rewrites q2's link to where q1 is now.
      expect(await run([], 'b2')).toMatchObject({ outcome: 'succeeded', counts: { refused: 0 } });
      const q2 = await page('notion/a0/a1/linear/q2');
      expect(q2?.body).toContain('[[docs:acme#notion/a0/a1/linear/q1]]');
      expect(q2?.body).not.toContain('[[docs:acme#notion/a1/linear/q1]]');
    });

    it('stops settling when more nodes than one slice examines can never settle, and still repairs a link queued behind its cursor', async () => {
      const { knowledge, run, page } = setup([
        { id: 'b1', target: 'docs:acme#notion' },
        { id: 'b2', target: 'docs:acme#notion/a1/linear' },
      ]);
      await run([upsert({ sourceId: 'a0' }), upsert({ sourceId: 'a1' })]);
      const host = knowledge.importers!.host;
      const orphans = Array.from({ length: 250 }, (_, i) =>
        upsert({ sourceId: `c${String(i).padStart(3, '0')}`, parent: 'never' }),
      );
      const first = await host.startRun('b2');
      if (first.status !== 'started') throw new Error('not started');
      expect(
        await flushOnce(host, first.runId, first.generation, 1, [
          upsert({ sourceId: 'q1' }),
          upsert({ sourceId: 'a-link', links: [{ sourceId: 'q1' }] }),
          ...orphans,
        ]),
      ).toMatchObject({ created: 252 });
      // Empty flushes, as the runner sends while settle work is pending: they must stop saying
      // pending once a whole pass has gone by without settling anything.
      let seq = 1;
      let pending = true;
      while (pending && seq < 10) {
        seq++;
        pending = (await flushOnce(host, first.runId, first.generation, seq, [])).pending === true;
      }
      expect(pending).toBe(false);
      await host.finishRun({
        runId: first.runId,
        generation: first.generation,
        outcome: 'succeeded',
        backlog: false,
        lastSeq: seq,
      });
      // b1 moves b2's folder; a-link sorts before every orphan.
      expect(await run([upsert({ sourceId: 'a1', parent: 'a0' })])).toMatchObject({ counts: { moved: 1 } });
      expect(await run([], 'b2')).toMatchObject({ outcome: 'succeeded' });
      expect((await page('notion/a0/a1/linear/a-link'))?.body).toContain('[[docs:acme#notion/a0/a1/linear/q1]]');
      // Nothing settles from here on, and runs end on their own.
      expect(await run([], 'b2')).toMatchObject({ outcome: 'succeeded', chain: false, counts: { moved: 0 } });
    }, 60_000);

    it.each(['move', 'takeover'] as const)(
      "repairs another binding's linking pages behind its saved settle cursor in its next run, even after a pass already started over (%s)",
      async how => {
        const { knowledge, run, page } = setup([
          { id: 'b1', target: 'docs:acme#notion' },
          { id: 'b2', target: 'docs:acme#notion/a1/linear' },
        ]);
        await run([upsert({ sourceId: 'a0' }), upsert({ sourceId: 'a1' })]);
        const host = knowledge.importers!.host;
        // Just over one 200-node slice: the first pass ends after two flushes, and a third stops
        // partway through the next pass with the cursor saved.
        const orphans = Array.from({ length: 210 }, (_, i) =>
          upsert({ sourceId: `c${String(i).padStart(3, '0')}`, parent: 'never' }),
        );
        const first = await host.startRun('b2');
        if (first.status !== 'started') throw new Error('not started');
        await flushOnce(host, first.runId, first.generation, 1, [
          upsert({ sourceId: 'q1' }),
          upsert({ sourceId: 'a-link', links: [{ sourceId: 'q1' }] }),
          ...orphans,
        ]);
        // Empty flushes walk the orphans a slice at a time, reach the end and start the pass again;
        // the run then ends mid-pass (on its budget, lease or a cancel) with the cursor saved.
        for (const seq of [2, 3]) await flushOnce(host, first.runId, first.generation, seq, []);
        await host.finishRun({
          runId: first.runId,
          generation: first.generation,
          outcome: 'succeeded',
          backlog: false,
          lastSeq: 3,
        });
        const storage = await knowledge.getStorage();
        expect((await storage.importers!.getState('b2'))['mastra:settle:cursor']).toBeTruthy();
        if (how === 'move') {
          // b1 moves a1, and b2's folder with it; a-link sorts before b2's saved cursor.
          expect(await run([upsert({ sourceId: 'a1', parent: 'a0' })])).toMatchObject({ counts: { moved: 1 } });
        } else {
          // A person moves b2's q1 to where b1's q1 goes, and b1 takes it over.
          await knowledge.movePage({ scope: 'docs:acme', path: 'notion/a1/linear/q1', parent: 'notion' });
          expect(await run([upsert({ sourceId: 'q1', body: 'from b1' })])).toMatchObject({ counts: { updated: 1 } });
        }
        expect((await storage.importers!.getNode('b2', 'a-link'))?.unsettled).toBe(true);
        // b2's next run, which sends nothing, repairs it, and ends on its own: the orphans still
        // never settle, and the restart is taken once.
        expect(await run([], 'b2')).toMatchObject({ outcome: 'succeeded', chain: false });
        const linker = how === 'move' ? 'notion/a0/a1/linear/a-link' : 'notion/a1/linear/a-link';
        if (how === 'move') {
          expect((await page(linker))?.body).toContain('[[docs:acme#notion/a0/a1/linear/q1]]');
          expect((await storage.importers!.getNode('b2', 'a-link'))?.unsettled).toBe(false);
        } else {
          // Its target is b1's now; it waits for b2 to send q1 again.
          expect((await page(linker))?.body).not.toContain('q1]]');
        }
      },
      30_000,
    );

    describe("another binding's restart request", () => {
      const RESTART = 'mastra:settle:restart';
      const SEEN = 'mastra:settle:seen';

      it('starts the next flush over when it arrives after a flush that starts over read the state', async () => {
        const { knowledge, run } = setup([{ id: 'b2', target: 'docs:acme#linear' }]);
        await run([upsert({ sourceId: 'q1' })], 'b2');
        const storage = await knowledge.getStorage();
        await storage.importers!.setState('b2', { [RESTART]: 'r1' });
        const host = knowledge.importers!.host;
        const started = await host.startRun('b2');
        if (started.status !== 'started') throw new Error('not started');
        // Another binding's request lands after this flush read the state, before it writes `seen`.
        const proto = Object.getPrototypeOf(storage.importers!);
        const getState = proto.getState;
        proto.getState = async function (this: typeof storage.importers, bindingId: string) {
          const state = await getState.call(this, bindingId);
          proto.getState = getState;
          await this!.setState(bindingId, { [RESTART]: 'r2' });
          return state;
        };
        try {
          await flushOnce(host, started.runId, started.generation, 1, []);
        } finally {
          proto.getState = getState;
        }
        expect(await storage.importers!.getState('b2')).toMatchObject({ [RESTART]: 'r2', [SEEN]: 'r1' });
        await flushOnce(host, started.runId, started.generation, 2, []);
        expect(await storage.importers!.getState('b2')).toMatchObject({ [RESTART]: 'r2', [SEEN]: 'r2' });
      });

      it('stays unseen while the run has stopped settling after its timeouts', async () => {
        const { knowledge, run } = setup([{ id: 'b2', target: 'docs:acme#linear' }]);
        await run([upsert({ sourceId: 'q1' })], 'b2');
        const storage = await knowledge.getStorage();
        const host = knowledge.importers!.host;
        const started = await host.startRun('b2');
        if (started.status !== 'started') throw new Error('not started');
        await storage.importers!.setState('b2', { [RESTART]: 'r1', 'mastra:settle:timeouts': `${started.runId}:3` });
        await flushOnce(host, started.runId, started.generation, 1, [upsert({ sourceId: 'q2' })]);
        expect((await storage.importers!.getState('b2'))[SEEN] ?? '').toBe('');
        await host.finishRun({
          runId: started.runId,
          generation: started.generation,
          outcome: 'succeeded',
          backlog: false,
          lastSeq: 1,
        });
        // The next run settles again, from the start.
        await run([], 'b2');
        expect((await storage.importers!.getState('b2'))[SEEN]).toBe('r1');
      });

      it('stays unseen while the binding has no folder to settle under', async () => {
        const { knowledge, run } = setup([{ id: 'b2', target: 'docs:acme#linear' }]);
        await run([upsert({ sourceId: 'q1' }), upsert({ sourceId: 'q2' })], 'b2');
        await knowledge.upsertPage({ scope: 'docs:acme', path: 'kept', name: 'Kept' });
        await knowledge.movePage({ scope: 'docs:acme', path: 'linear/q1', parent: 'kept' });
        await knowledge.movePage({ scope: 'docs:acme', path: 'linear/q2', parent: 'kept' });
        await knowledge.removePage({ scope: 'docs:acme', path: 'linear' });
        const storage = await knowledge.getStorage();
        await storage.importers!.setState('b2', { [RESTART]: 'r1' });
        expect(await run([{ op: 'remove', sourceId: 'q2' }], 'b2')).toMatchObject({ counts: { removed: 1 } });
        expect((await storage.importers!.getState('b2'))[SEEN] ?? '').toBe('');
        // The write that makes the folder again settles from the start.
        await run([upsert({ sourceId: 'q3' })], 'b2');
        expect((await storage.importers!.getState('b2'))[SEEN]).toBe('r1');
      });
    });

    it("repairs another binding's linking pages behind its saved settle cursor when its item is taken over", async () => {
      const { knowledge, run, page } = setup([
        { id: 'b1', target: 'docs:acme#notion' },
        { id: 'b2', target: 'docs:acme#linear' },
      ]);
      await run([upsert({ sourceId: 'p0' })]);
      const host = knowledge.importers!.host;
      const first = await host.startRun('b2');
      if (first.status !== 'started') throw new Error('not started');
      const children = Array.from({ length: 60 }, (_, i) =>
        upsert({ sourceId: `c${String(i).padStart(2, '0')}`, parent: 'p' }),
      );
      await flushOnce(host, first.runId, first.generation, 1, [
        upsert({ sourceId: 'q1' }),
        upsert({ sourceId: 'a-link', links: [{ sourceId: 'q1' }] }),
        ...children,
      ]);
      // The parent arrives and settles 50; the run ends with its settle cursor saved at c49.
      expect(await flushOnce(host, first.runId, first.generation, 2, [upsert({ sourceId: 'p' })])).toMatchObject({
        pending: true,
      });
      await host.finishRun({
        runId: first.runId,
        generation: first.generation,
        outcome: 'succeeded',
        backlog: false,
        lastSeq: 2,
      });
      expect((await page('linear/a-link'))?.body).toContain('[[docs:acme#linear/q1]]');
      // A person moves b2's q1 to where b1's q1 goes, and b1 takes it over; a-link sorts before b2's cursor.
      await knowledge.movePage({ scope: 'docs:acme', path: 'linear/q1', parent: 'notion' });
      expect(await run([upsert({ sourceId: 'q1', body: 'from b1' })])).toMatchObject({ counts: { updated: 1 } });
      const storage = await knowledge.getStorage();
      expect((await storage.importers!.getNode('b2', 'a-link'))?.unsettled).toBe(true);
      // b2's next empty run reaches a-link: it no longer links to the page b1 took over.
      expect(await run([], 'b2')).toMatchObject({ outcome: 'succeeded' });
      expect((await page('linear/a-link'))?.body).not.toContain('q1]]');
      // Once b2 sends q1 again, a-link links to b2's new page.
      expect(await run([upsert({ sourceId: 'q1' })], 'b2')).toMatchObject({ counts: { created: 1 } });
      expect((await page('linear/a-link'))?.body).toContain('[[docs:acme#linear/q1]]');
    });

    it("repairs another binding's linking pages that sort before its saved settle cursor", async () => {
      const { knowledge, run, page } = setup([
        { id: 'b1', target: 'docs:acme#notion' },
        { id: 'b2', target: 'docs:acme#notion/a1/linear' },
      ]);
      await run([upsert({ sourceId: 'a0' }), upsert({ sourceId: 'a1' })]);
      const host = knowledge.importers!.host;
      const first = await host.startRun('b2');
      if (first.status !== 'started') throw new Error('not started');
      const children = Array.from({ length: 60 }, (_, i) =>
        upsert({ sourceId: `c${String(i).padStart(2, '0')}`, parent: 'p' }),
      );
      await flushOnce(host, first.runId, first.generation, 1, [
        upsert({ sourceId: 'q1' }),
        upsert({ sourceId: 'a-link', links: [{ sourceId: 'q1' }] }),
        ...children,
      ]);
      // The parent arrives and settles 50; the run ends with its settle cursor saved at c49.
      expect(await flushOnce(host, first.runId, first.generation, 2, [upsert({ sourceId: 'p' })])).toMatchObject({
        pending: true,
      });
      await host.finishRun({
        runId: first.runId,
        generation: first.generation,
        outcome: 'succeeded',
        backlog: false,
        lastSeq: 2,
      });
      // b1 moves a1, and b2's folder with it; a-link sorts before b2's saved cursor.
      expect(await run([upsert({ sourceId: 'a1', parent: 'a0' })])).toMatchObject({ counts: { moved: 1 } });
      expect(await run([], 'b2')).toMatchObject({ outcome: 'succeeded', chain: false });
      expect((await page('notion/a0/a1/linear/a-link'))?.body).toContain('[[docs:acme#notion/a0/a1/linear/q1]]');
      expect((await page('notion/a0/a1/linear/p/c59'))?.parentId).toBe((await page('notion/a0/a1/linear/p'))!.id);
      const storage = await knowledge.getStorage();
      expect((await storage.importers!.listNodes('b2', { unsettled: true })).items).toEqual([]);
      // Nothing left: the next run settles nothing.
      expect(await run([], 'b2')).toMatchObject({
        outcome: 'succeeded',
        chain: false,
        counts: { moved: 0, updated: 0 },
      });
    });

    it('gives back a kept body whose note was written with the earlier heading', async () => {
      const { knowledge, run, page } = setup();
      // Taken over with no body, so the takeover keeps no note; the note an earlier version kept is added after.
      await knowledge.upsertPage({ scope: 'docs:acme', path: 'notion/p1', name: 'P1', body: '' });
      const p1 = await page('notion/p1');
      await run([{ op: 'declare', item: { sourceId: 'p1', title: 'P1' } }]);
      const storage = await knowledge.getStorage();
      await storage.addNote({
        id: `knowledge-import-original:${p1!.id}`,
        pageId: p1!.id,
        text: 'Written by hand before an importer took over this page:\n\nmine',
        stampScopeIds: [p1!.scopeId],
        mentions: [],
        provenance: { author: 'host' },
      });
      await run([upsert({ sourceId: 'p1' })]);
      expect((await page('notion/p1'))?.body).toBe('body of p1');
      await run([{ op: 'remove', sourceId: 'p1' }]);
      expect((await page('notion/p1'))?.body).toBe('mine');
    });

    for (const again of ['another binding', 'the same binding id'] as const) {
      it(`a second takeover by ${again} after retirement keeps the body the page has then, not the first one`, async () => {
        const first = setup();
        await first.knowledge.upsertPage({ scope: 'docs:acme', path: 'notion/p1', name: 'P1', body: 'Human original' });
        const p1 = await first.page('notion/p1');
        await first.run([upsert({ sourceId: 'p1' })]);
        await first.run([{ op: 'remove', sourceId: 'p1' }]);
        expect((await first.page('notion/p1'))?.body).toBe('Human original');
        await createKnowledgeImporterHost(first.knowledge, {
          bindings: [{ id: 'b1', importer: 'notes', target: 'docs:acme#notion', settings: {}, credentials: {} }],
        }).retireBinding('b1');
        await first.knowledge.upsertPage({ scope: 'docs:acme', path: 'notion/p1', name: 'P1', body: 'Human later' });

        const id = again === 'another binding' ? 'b9' : 'b1';
        const second = setup([{ id, target: 'docs:acme#notion' }]);
        expect(await second.run([upsert({ sourceId: 'p1' })], id)).toMatchObject({
          counts: { updated: 1, refused: 0 },
        });
        await second.run([upsert({ sourceId: 'p1', body: 'imported again' })], id);
        expect(await second.run([{ op: 'remove', sourceId: 'p1' }], id)).toMatchObject({ counts: { stubbed: 1 } });
        expect(await second.page('notion/p1')).toMatchObject({ id: p1!.id, body: 'Human later' });
        // The page keeps one kept-body note: the earlier one is gone.
        const storage = await second.knowledge.getStorage();
        const kept = (await storage.listNotes({ pageId: p1!.id, read: 'all' })).notes.filter(n =>
          n.text.startsWith('The body this page had before an importer took it over:'),
        );
        expect(kept.map(n => n.text)).toEqual([
          'The body this page had before an importer took it over:\n\nHuman later',
        ]);
      });
    }

    it('an item the source sends again after removing it keeps the body the page has then', async () => {
      const { knowledge, run, page } = setup();
      await knowledge.upsertPage({ scope: 'docs:acme', path: 'notion/p1', name: 'P1', body: 'Human original' });
      await run([upsert({ sourceId: 'p1' })]);
      await run([{ op: 'remove', sourceId: 'p1' }]);
      await knowledge.upsertPage({ scope: 'docs:acme', path: 'notion/p1', name: 'P1', body: 'Human later' });
      await run([upsert({ sourceId: 'p1', body: 'back again' })]);
      expect((await page('notion/p1'))?.body).toBe('back again');
      await run([{ op: 'remove', sourceId: 'p1' }]);
      expect((await page('notion/p1'))?.body).toBe('Human later');
    });

    it('an item the source sends again after a person cleared its restored body is stubbed on removal, not given the old body', async () => {
      const { knowledge, run, page } = setup();
      await knowledge.upsertPage({ scope: 'docs:acme', path: 'notion/p1', name: 'P1', body: 'Human original' });
      await run([upsert({ sourceId: 'p1' })]);
      await run([{ op: 'remove', sourceId: 'p1' }]);
      expect((await page('notion/p1'))?.body).toBe('Human original');
      await knowledge.upsertPage({ scope: 'docs:acme', path: 'notion/p1', name: 'P1', body: '' });
      await run([upsert({ sourceId: 'p1', body: 'back again' })]);
      await run([{ op: 'remove', sourceId: 'p1' }]);
      expect((await page('notion/p1'))?.body).toBe(
        'Removed from the source. Kept because the page was here before the import.',
      );
    });

    for (const again of ['another binding', 'the same binding id'] as const) {
      it(`a second takeover by ${again} of a page a person emptied keeps no earlier body`, async () => {
        const first = setup();
        await first.knowledge.upsertPage({ scope: 'docs:acme', path: 'notion/p1', name: 'P1', body: 'Human original' });
        const p1 = await first.page('notion/p1');
        await first.run([upsert({ sourceId: 'p1' })]);
        await first.run([{ op: 'remove', sourceId: 'p1' }]);
        await createKnowledgeImporterHost(first.knowledge, {
          bindings: [{ id: 'b1', importer: 'notes', target: 'docs:acme#notion', settings: {}, credentials: {} }],
        }).retireBinding('b1');
        await first.knowledge.upsertPage({ scope: 'docs:acme', path: 'notion/p1', name: 'P1', body: '' });

        const id = again === 'another binding' ? 'b9' : 'b1';
        const second = setup([{ id, target: 'docs:acme#notion' }]);
        await second.run([upsert({ sourceId: 'p1', body: 'imported again' })], id);
        expect(await second.run([{ op: 'remove', sourceId: 'p1' }], id)).toMatchObject({ counts: { stubbed: 1 } });
        expect(await second.page('notion/p1')).toMatchObject({
          id: p1!.id,
          body: 'Removed from the source. Kept because the page was here before the import.',
        });
        const storage = await second.knowledge.getStorage();
        const kept = (await storage.listNotes({ pageId: p1!.id, read: 'all' })).notes.filter(n =>
          n.text.startsWith('The body this page had before an importer took it over:'),
        );
        expect(kept).toEqual([]);
      });
    }

    it('drops a generated link to an item the source removed on the next empty run', async () => {
      const { run, page } = setup();
      await run([upsert({ sourceId: 'z-target' }), upsert({ sourceId: 'a-link', links: [{ sourceId: 'z-target' }] })]);
      expect((await page('notion/a-link'))?.body).toBe('body of a-link\n\nLinks:\n- [[docs:acme#notion/z-target]]');
      expect(await run([{ op: 'remove', sourceId: 'z-target' }])).toMatchObject({ counts: { removed: 1 } });
      expect(await page('notion/z-target')).toBeNull();
      expect(await run([])).toMatchObject({ outcome: 'succeeded', counts: { refused: 0 } });
      expect((await page('notion/a-link'))?.body).toBe('body of a-link');
    });

    it("keeps its item page as a stub when the source removes it while it is another binding's empty folder", async () => {
      const { knowledge, run, page } = setup([
        { id: 'b1', target: 'docs:acme#notion' },
        { id: 'b2', target: 'docs:acme#notion/x' },
      ]);
      await run([upsert({ sourceId: 'x' })]);
      await run([upsert({ sourceId: 'q1' })], 'b2');
      await run([{ op: 'remove', sourceId: 'q1' }], 'b2');
      const x = await page('notion/x');
      await knowledge.addNote({ scope: 'docs:acme', path: 'notion/x', text: 'Owner: support team' });
      expect(await run([{ op: 'remove', sourceId: 'x' }])).toMatchObject({
        counts: { removed: 0, stubbed: 1, refused: 0 },
      });
      expect(await page('notion/x')).toMatchObject({
        id: x!.id,
        body: 'Removed from the source. Kept because another importer writes under it.',
      });
      const storage = await knowledge.getStorage();
      expect((await storage.listNotes({ pageId: x!.id, read: 'all' })).notes.map(n => n.text)).toContain(
        'Owner: support team',
      );
      expect(await storage.importers!.getBinding('b2')).toMatchObject({ anchorPageId: x!.id });
      // b2 keeps the same folder.
      expect(await run([upsert({ sourceId: 'q2' })], 'b2')).toMatchObject({ counts: { created: 1, refused: 0 } });
      expect((await page('notion/x/q2'))?.parentId).toBe(x!.id);
    });

    it("keeps its item page as an ordinary stub when it is another binding's folder with pages under it", async () => {
      const { run, page } = setup([
        { id: 'b1', target: 'docs:acme#notion' },
        { id: 'b2', target: 'docs:acme#notion/x' },
      ]);
      await run([upsert({ sourceId: 'x' })]);
      await run([upsert({ sourceId: 'q1' })], 'b2');
      const x = await page('notion/x');
      expect(await run([{ op: 'remove', sourceId: 'x' }])).toMatchObject({ counts: { removed: 0, stubbed: 1 } });
      expect(await page('notion/x')).toMatchObject({
        id: x!.id,
        body: 'Removed from the source. Kept because pages are still nested under it.',
      });
      expect(await page('notion/x/q1')).toBeTruthy();
    });

    it('removes its own items with a removal-only flush after its folder was deleted', async () => {
      const { knowledge, run, page } = setup([{ id: 'b1', target: 'docs:acme#notion' }]);
      await run([upsert({ sourceId: 'a' }), upsert({ sourceId: 'b' })]);
      // A person keeps both pages somewhere else, and deletes the folder.
      await knowledge.upsertPage({ scope: 'docs:acme', path: 'kept', name: 'Kept' });
      await knowledge.movePage({ scope: 'docs:acme', path: 'notion/a', parent: 'kept' });
      await knowledge.movePage({ scope: 'docs:acme', path: 'notion/b', parent: 'kept' });
      await knowledge.removePage({ scope: 'docs:acme', path: 'notion' });
      const receipt = await run([
        { op: 'remove', sourceId: 'b' },
        { op: 'remove', sourceId: 'gone' },
      ]);
      expect(receipt).toMatchObject({ outcome: 'succeeded', counts: { removed: 1, refused: 0 } });
      expect(await page('kept/b')).toBeNull();
      expect(await page('kept/a')).toBeTruthy();
      expect(await page('notion')).toBeNull();
      // The folder comes back with the next write.
      expect(await run([upsert({ sourceId: 'c' })])).toMatchObject({ counts: { created: 1, refused: 0 } });
      expect(await page('notion/c')).toBeTruthy();
    });

    for (const [name, upsertAgain] of [
      ['before', false],
      ['after', true],
    ] as const) {
      it(`removes its own items with a removal-only flush when its folder is another binding's item page, ${name} that binding writes it again`, async () => {
        const { knowledge, run, page } = setup([
          { id: 'b1', target: 'docs:acme#notion' },
          { id: 'b2', target: 'docs:acme#notion/x' },
        ]);
        await run([upsert({ sourceId: 'x' })]);
        expect(await run([upsert({ sourceId: 'q1' }), upsert({ sourceId: 'q2' })], 'b2')).toMatchObject({
          counts: { created: 2, refused: 0 },
        });
        if (upsertAgain) {
          expect(await run([upsert({ sourceId: 'x', body: 'x v2' })])).toMatchObject({
            counts: { updated: 1, refused: 0 },
          });
          // b1 still tracks its own page, so no note keeps its imported body as an earlier one.
          const x = await page('notion/x');
          expect(x?.body).toBe('x v2');
          const storage = await knowledge.getStorage();
          expect(await storage.getNote({ id: `knowledge-import-original:${x!.id}`, read: 'all' })).toBeNull();
        }
        expect(await run([{ op: 'remove', sourceId: 'q2' }], 'b2')).toMatchObject({
          counts: { removed: 1, refused: 0 },
        });
        expect(await page('notion/x/q2')).toBeNull();
        expect(await page('notion/x/q1')).toBeTruthy();
      });
    }

    it('runs bindings whose targets nest, each writing where it is configured', async () => {
      const { run, page } = setup([
        { id: 'b1', target: 'docs:acme#notion' },
        { id: 'b2', target: 'docs:acme#notion/inner' },
      ]);
      expect(await run([upsert({ sourceId: 'p1' })])).toMatchObject({ counts: { created: 1, refused: 0 } });
      expect(await run([upsert({ sourceId: 'p1' })], 'b2')).toMatchObject({ counts: { created: 1, refused: 0 } });
      expect(await page('notion/p1')).toBeTruthy();
      expect(await page('notion/inner/p1')).toBeTruthy();
    });

    it('a retired binding leaves its pages as ordinary pages, and a new binding at the same target takes them over', async () => {
      const first = setup();
      await first.run([upsert({ sourceId: 'p1' }), upsert({ sourceId: 'c1', parent: 'p1' })]);
      const p1 = await first.page('notion/p1');
      const host = createKnowledgeImporterHost(first.knowledge, {
        bindings: [{ id: 'b1', importer: 'notes', target: 'docs:acme#notion', settings: {}, credentials: {} }],
      });
      await host.retireBinding('b1');
      const storage = await first.knowledge.getStorage();
      expect(await storage.importers!.getBinding('b1')).toBeNull();
      expect((await storage.importers!.listNodes('b1')).items).toEqual([]);
      expect(await storage.importers!.listRuns('b1')).toEqual([]);
      expect(await first.page('notion/p1/c1')).toBeTruthy();
      // Retiring again, or a binding that was never stored, is a no-op.
      await host.retireBinding('b1');

      const again = setup([{ id: 'b9', target: 'docs:acme#notion' }]);
      expect(await again.run([upsert({ sourceId: 'p1', body: 'again' })], 'b9')).toMatchObject({
        counts: { created: 0, updated: 1, refused: 0 },
      });
      expect(await again.page('notion/p1')).toMatchObject({ id: p1!.id, body: 'again' });
      // It took p1 over, so the source removing it never deletes the page.
      expect(await again.run([{ op: 'remove', sourceId: 'p1' }], 'b9')).toMatchObject({
        counts: { removed: 0, stubbed: 1 },
      });
      expect((await again.page('notion/p1'))?.id).toBe(p1!.id);
    });

    it('a run of a binding retired while it runs is refused at its next flush, and writes nothing', async () => {
      const { knowledge, page } = setup();
      const host = createKnowledgeImporterHost(knowledge, {
        bindings: [{ id: 'b1', importer: 'notes', target: 'docs:acme#notion', settings: {}, credentials: {} }],
      });
      const started = await host.startRun('b1');
      if (started.status !== 'started') throw new Error('not started');
      await host.retireBinding('b1');
      await expect(
        flushOnce(host, started.runId, started.generation, 1, [upsert({ sourceId: 'p1' })]),
      ).rejects.toMatchObject({ status: 409 });
      expect(await page('notion/p1')).toBeNull();
    });
  });

  describe('batched flushes', () => {
    type Proto = Record<string, unknown>;
    /** Runs `work` with the store's batch node writes hidden, so the sink saves op by op. */
    type PageWrites = { writes: Array<{ op: string }> };
    function pageWriteCalls(spy: { mock: { calls: Array<[PageWrites]> } }) {
      return spy.mock.calls.filter(([input]) => input.writes.some(write => write.op !== 'replace-links'));
    }
    async function perOp<T>(knowledge: Knowledge, work: () => Promise<T>): Promise<T> {
      const proto = Object.getPrototypeOf((await knowledge.getStorage()).importers!) as Proto;
      const own = Object.getOwnPropertyDescriptor(proto, 'writeNodes');
      Object.defineProperty(proto, 'writeNodes', { value: undefined, configurable: true, writable: true });
      try {
        return await work();
      } finally {
        if (own) Object.defineProperty(proto, 'writeNodes', own);
        else delete proto.writeNodes;
      }
    }
    /** The folder's tree as the two paths should leave it: keys, fields, nodes and sibling order. */
    async function tree(knowledge: Knowledge, folder: string) {
      const storage = await knowledge.getStorage();
      const [scope] = await storage.getScopesByAddress(['docs:acme']);
      const root = await storage.getPageByPath({ scopeId: scope!.id, path: [folder], read: 'all' });
      const norm = (text: string | null | undefined) => (text ?? '').replaceAll(`docs:acme#${folder}`, 'docs:acme#F');
      const walk = async (parentId: string): Promise<unknown[]> => {
        const { pages } = await storage.listChildPages({ parentId, read: 'all', limit: 100 });
        return Promise.all(
          pages.map(async child => {
            const node = await storage.importers!.getNodeByPage(child.id);
            const notes = await storage.listNotes({ pageId: child.id, read: 'all' });
            return {
              key: child.key,
              position: child.position,
              name: child.name,
              description: child.description,
              body: norm(child.body),
              version: child.version,
              schema: child.schema,
              type: child.type,
              properties: child.properties,
              schemaBinding: child.schemaBinding,
              notes: notes.notes.map(note => note.text),
              node: node && {
                sourceId: node.sourceId,
                kind: node.kind,
                parentSourceId: node.parentSourceId,
                links: node.links,
                unresolvedLinks: node.unresolvedLinks,
                linkSection: norm(node.linkSection),
                stub: node.stub,
                adopted: node.adopted,
                unsettled: node.unsettled,
              },
              children: await walk(child.id),
            };
          }),
        );
      };
      return walk(root!.id);
    }

    /** Runs `work` as on a store with no set-based read of who wrote a page. */
    async function perPageHistory<T>(knowledge: Knowledge, work: () => Promise<T>): Promise<T> {
      const proto = Object.getPrototypeOf(await knowledge.getStorage()) as object;
      const own = Object.getOwnPropertyDescriptor(proto, 'getPagesWrittenOnlyBy');
      if (!own) return work();
      Object.defineProperty(proto, 'getPagesWrittenOnlyBy', { ...own, value: undefined });
      try {
        return await work();
      } finally {
        Object.defineProperty(proto, 'getPagesWrittenOnlyBy', own);
      }
    }

    for (const mode of ['batched', 'batched with a history read per page', 'op by op'] as const) {
      describe(`an item left out and included again, saved ${mode}`, () => {
        const LONG = 'A sentence of the source text. '.repeat(120).trim();
        const start = async (ops: KnowledgeImporterPageOp[]) => {
          const fixture = setup([
            { id: 'b1', target: 'docs:acme#notion' },
            { id: 'b2', target: 'docs:acme#notion' },
          ]);
          // The first flush makes the folder op by op; later ones can save batched.
          await fixture.run([upsert({ sourceId: 'other' })]);
          const run = (next: KnowledgeImporterPageOp[], id?: string) =>
            mode === 'batched'
              ? fixture.run(next, id)
              : (mode === 'op by op' ? perOp : perPageHistory)(fixture.knowledge, () => fixture.run(next, id));
          await run(ops);
          const storage = await fixture.knowledge.getStorage();
          /** Stops tracking the items without touching their pages, as an importer does for a source left out. */
          const leaveOut = async (sourceIds: string[], id = 'b1') => {
            for (const sourceId of sourceIds) await storage.importers!.deleteNode(id, sourceId);
          };
          const notes = async (path: string) => {
            const page = await fixture.page(path);
            return (await storage.listNotes({ pageId: page!.id, read: 'all' })).notes.map(note => note.text);
          };
          const edit = (body: string, author = 'user:ana') =>
            fixture.knowledge.upsertPage({ scope: 'docs:acme', path: 'notion/p1', name: 'P1', body, author });
          return { ...fixture, storage, run, leaveOut, notes, edit };
        };

        for (const [length, old] of [
          ['short', 'old text'],
          ['long', LONG],
        ] as const) {
          it(`takes back its own ${length} pages, so a later update and removal work on them`, async () => {
            const { run, page, leaveOut, notes } = await start([
              upsert({ sourceId: 'p1', body: old }),
              upsert({ sourceId: 'c1', parent: 'p1', body: old }),
            ]);
            const before = await page('notion/p1');
            await leaveOut(['p1', 'c1']);
            const included = await run([
              upsert({ sourceId: 'p1', body: 'new text' }),
              upsert({ sourceId: 'c1', parent: 'p1', body: 'new text' }),
              upsert({ sourceId: 'other', body: 'other changed' }),
            ]);
            expect(included).toMatchObject({ outcome: 'succeeded', counts: { created: 0, updated: 3, refused: 0 } });
            expect(await page('notion/p1')).toMatchObject({ id: before!.id, body: 'new text' });
            expect(await page('notion/p1/c1')).toMatchObject({ body: 'new text' });
            expect([...(await notes('notion/p1')), ...(await notes('notion/p1/c1'))]).toEqual([]);

            await run([upsert({ sourceId: 'c1', parent: 'p1', body: 'newer text' })]);
            expect(await page('notion/p1/c1')).toMatchObject({ body: 'newer text' });
            expect(
              await run([
                { op: 'remove', sourceId: 'p1' },
                { op: 'remove', sourceId: 'c1' },
              ]),
            ).toMatchObject({ counts: { removed: 2, stubbed: 0 } });
            expect(await page('notion/p1')).toBeNull();
          });
        }

        for (const [who, author] of [
          ['a person', 'user:ana'],
          ['a curator', 'curator:tidy'],
        ] as const) {
          it(`keeps what ${who} wrote while it was left out, and gives it back on removal`, async () => {
            const { run, page, leaveOut, notes, edit } = await start([upsert({ sourceId: 'p1' })]);
            await leaveOut(['p1']);
            await edit('their text', author);
            await run([upsert({ sourceId: 'p1', body: 'new text' })]);
            expect(await notes('notion/p1')).toEqual([expect.stringContaining('their text')]);
            await run([{ op: 'remove', sourceId: 'p1' }]);
            expect(await page('notion/p1')).toMatchObject({ body: 'their text' });
          });

          it(`refuses only the item when what ${who} wrote is too long to keep`, async () => {
            const { storage, run, page, leaveOut, notes, edit } = await start([upsert({ sourceId: 'p1' })]);
            await leaveOut(['p1']);
            await edit(LONG, author);
            const before = await page('notion/p1');
            for (const body of ['other changed', 'other changed again']) {
              expect(
                await run([upsert({ sourceId: 'p1', body: 'new text' }), upsert({ sourceId: 'other', body })]),
              ).toMatchObject({
                outcome: 'succeeded',
                refused: [{ sourceId: 'p1', reason: 'occupied' }],
                counts: { updated: 1, refused: 1 },
              });
              expect(await page('notion/other')).toMatchObject({ body });
            }
            expect(await page('notion/p1')).toEqual(before);
            expect(await notes('notion/p1')).toEqual([]);
            // The saved record says which field to change.
            expect((await storage.importers!.listRefusals!('b1', {})).items).toMatchObject([
              { sourceId: 'p1', reason: 'occupied', field: 'body' },
            ]);

            await edit('short now', author);
            expect(await run([upsert({ sourceId: 'p1', body: 'new text' })])).toMatchObject({
              counts: { updated: 1, refused: 0 },
            });
          });
        }

        it('keeps what a person wrote before it was left out, though the importer renamed the page since', async () => {
          const { run, page, leaveOut, notes, edit } = await start([upsert({ sourceId: 'p1' })]);
          await edit('their text');
          await run([{ op: 'declare', item: { sourceId: 'p1', title: 'Renamed' } }]);
          expect(await page('notion/p1')).toMatchObject({ name: 'Renamed', body: 'their text' });
          await leaveOut(['p1']);
          await run([upsert({ sourceId: 'p1', body: 'new text' })]);
          expect(await notes('notion/p1')).toEqual([expect.stringContaining('their text')]);
        });

        it("keeps a person's text that its own page holds in a note, and gives it back on removal", async () => {
          const { knowledge, run, page, leaveOut, notes } = await start([
            upsert({ sourceId: 'p1', path: ['old', 'p1'] }),
            upsert({ sourceId: 'kid', path: ['folder', 'kid'] }),
          ]);
          await knowledge.upsertPage({
            scope: 'docs:acme',
            path: 'notion/folder',
            name: 'Folder',
            body: 'their text',
            author: 'user:ana',
          });
          await run([upsert({ sourceId: 'p1', path: ['folder'] })]);
          expect(await notes('notion/folder')).toEqual([expect.stringContaining('their text')]);
          await leaveOut(['p1']);
          await run([upsert({ sourceId: 'p1', path: ['folder'], body: 'new text' })]);
          expect(await page('notion/folder')).toMatchObject({ body: 'new text' });
          expect(await notes('notion/folder')).toEqual([expect.stringContaining('their text')]);
          await run([{ op: 'remove', sourceId: 'kid' }]);
          await run([{ op: 'remove', sourceId: 'p1' }]);
          expect(await page('notion/folder')).toMatchObject({ body: 'their text' });
        });

        for (const [length, imported] of [
          ['short', 'imported text'],
          ['long', LONG],
        ] as const) {
          it(`keeps the note holding a person's text when their page had ${length} imported text`, async () => {
            const { run, page, leaveOut, notes, edit } = await start([]);
            await edit('their text');
            await run([upsert({ sourceId: 'p1', body: imported })]);
            await leaveOut(['p1']);
            expect(
              await run([upsert({ sourceId: 'p1', body: 'new text' }), upsert({ sourceId: 'other', body: 'changed' })]),
            ).toMatchObject({ outcome: 'succeeded', counts: { updated: 2, refused: 0 } });
            expect(await page('notion/p1')).toMatchObject({ body: 'new text' });
            expect(await notes('notion/p1')).toEqual([expect.stringContaining('their text')]);

            // A later edit is newer than the note, so it is what the next takeover keeps.
            await leaveOut(['p1']);
            await edit('their newer text');
            await run([upsert({ sourceId: 'p1', body: 'newest text' })]);
            expect(await notes('notion/p1')).toEqual([expect.stringContaining('their newer text')]);
            await run([{ op: 'remove', sourceId: 'p1' }]);
            expect(await page('notion/p1')).toMatchObject({ body: 'their newer text' });
          });
        }

        it("keeps a person's text it gave back to the page, after someone deletes the note", async () => {
          const { knowledge, storage, run, page, leaveOut, notes } = await start([
            upsert({ sourceId: 'p1', path: ['old', 'p1'] }),
            upsert({ sourceId: 'kid', path: ['folder', 'kid'] }),
          ]);
          const author = 'user:ana';
          await knowledge.upsertPage({
            scope: 'docs:acme',
            path: 'notion/folder',
            name: 'Folder',
            body: 'their text',
            author,
          });
          await run([upsert({ sourceId: 'p1', path: ['folder'] })]);
          await run([{ op: 'remove', sourceId: 'kid' }]);
          await run([{ op: 'remove', sourceId: 'p1' }]);
          const back = (await page('notion/folder'))!;
          expect(back.body).toBe('their text');
          const kept = (await storage.listNotes({ pageId: back.id, read: 'all' })).notes;
          expect(kept).toHaveLength(1);
          await storage.removeNote({ id: kept[0]!.id, deletedBy: author, provenance: { author } });
          await leaveOut(['p1']);
          await run([upsert({ sourceId: 'p1', path: ['folder'], body: 'new text' })]);
          expect(await page('notion/folder')).toMatchObject({ body: 'new text' });
          expect(await notes('notion/folder')).toEqual([expect.stringContaining('their text')]);
          await run([{ op: 'remove', sourceId: 'p1' }]);
          expect(await page('notion/folder')).toMatchObject({ body: 'their text' });
        });

        it('takes back its own long page after someone deletes another note on it', async () => {
          const { storage, run, page, leaveOut, notes } = await start([
            upsert({ sourceId: 'p1', body: 'imported words '.repeat(400) }),
          ]);
          const own = (await page('notion/p1'))!;
          const provenance = { author: 'user:ana' };
          const note = await storage.addNote({
            pageId: own.id,
            text: 'a remark',
            mentions: [],
            stampScopeIds: [own.scopeId],
            provenance,
          });
          await storage.removeNote({ id: note.id, deletedBy: provenance.author, provenance });
          await leaveOut(['p1']);
          expect(await run([upsert({ sourceId: 'p1', body: 'new text' })])).toMatchObject({
            counts: { updated: 1, refused: 0 },
          });
          expect(await page('notion/p1')).toMatchObject({ id: own.id, body: 'new text' });
          expect(await notes('notion/p1')).toEqual([]);
        });

        it("keeps the page's text when its history is missing", async () => {
          const { knowledge, storage, run, page, leaveOut, notes, edit } = await start([upsert({ sourceId: 'p1' })]);
          await edit('their text');
          await run([{ op: 'declare', item: { sourceId: 'p1', title: 'Renamed' } }]);
          await leaveOut(['p1']);
          const history = vi
            .spyOn(Object.getPrototypeOf(storage) as typeof storage, 'listPageActivity')
            .mockResolvedValue({ events: [] });
          try {
            await perPageHistory(knowledge, () => run([upsert({ sourceId: 'p1', body: 'new text' })]));
          } finally {
            history.mockRestore();
          }
          expect(await page('notion/p1')).toMatchObject({ body: 'new text' });
          expect(await notes('notion/p1')).toEqual([expect.stringContaining('their text')]);
        });

        it('takes back its own page after others moved it, merged into it or restored it', async () => {
          const { knowledge, storage, run, page, leaveOut, notes } = await start([upsert({ sourceId: 'p1' })]);
          await leaveOut(['p1']);
          const at = { scope: 'docs:acme', author: 'user:ana' };
          await knowledge.upsertPage({ ...at, path: 'away', name: 'Away', body: '' });
          await knowledge.movePage({ ...at, path: 'notion/p1', parent: 'away' });
          await knowledge.movePage({ ...at, path: 'away/p1', parent: 'notion' });
          await knowledge.upsertPage({ ...at, path: 'draft', name: 'Draft', body: 'their draft' });
          const source = (await page('draft'))!;
          const own = (await page('notion/p1'))!;
          await storage.mergePages({
            sourceId: source.id,
            targetId: own.id,
            sourceVersion: source.version,
            provenance: { author: 'user:ana' },
          });
          if (storage.restoreDeletedPage) {
            const live = (await page('notion/p1'))!;
            const deleted = await storage.deletePage({
              id: live.id,
              expectedVersion: live.version,
              deletedBy: 'user:ana',
            });
            await storage.restoreDeletedPage({
              id: deleted.id,
              expectedVersion: deleted.version,
              provenance: { author: 'user:ana' },
              validate: async () => {},
            });
          }
          await run([upsert({ sourceId: 'p1', body: 'new text' })]);
          expect(await page('notion/p1')).toMatchObject({ id: own.id, body: 'new text' });
          expect(await notes('notion/p1')).toEqual([]);
          await run([{ op: 'remove', sourceId: 'p1' }]);
          expect(await page('notion/p1')).toBeNull();
        });

        it("keeps another importer's text", async () => {
          const { run, page, leaveOut, notes } = await start([upsert({ sourceId: 'p1' })]);
          await leaveOut(['p1']);
          await run([upsert({ sourceId: 'p1', body: 'from b2' })], 'b2');
          await leaveOut(['p1'], 'b2');
          await run([upsert({ sourceId: 'p1', body: 'new text' })]);
          expect(await notes('notion/p1')).toEqual([expect.stringContaining('from b2')]);
          await run([{ op: 'remove', sourceId: 'p1' }]);
          expect(await page('notion/p1')).toMatchObject({ body: 'from b2' });
        });
      });
    }

    it('leaves the same pages, nodes and notes as saving op by op, in one batched page write per flush', async () => {
      const { knowledge, run } = setup([
        { id: 'b1', target: 'docs:acme#notion' },
        { id: 'b2', target: 'docs:acme#other' },
      ]);
      const storage = await knowledge.getStorage();
      const proto = Object.getPrototypeOf(storage) as Proto;
      if (!proto.applyPageWrites || !(Object.getPrototypeOf(storage.importers!) as Proto).writeNodes) return;
      const spied = vi.spyOn(proto as { applyPageWrites: (input: PageWrites) => Promise<void> }, 'applyPageWrites');
      // Link repair is its own batched write (links only); these count the page writes.
      const writes = {
        mock: {
          get calls() {
            return pageWriteCalls(spied);
          },
        },
        mockRestore: () => spied.mockRestore(),
      };
      const creates = vi.spyOn(proto as { createPage: () => Promise<void> }, 'createPage');
      const b1 = { writes: 0, creates: 0 };
      const both = async (ops: KnowledgeImporterPageOp[]) => {
        const [w, c] = [writes.mock.calls.length, creates.mock.calls.length];
        const batched = await run(ops, 'b1');
        b1.writes += writes.mock.calls.length - w;
        b1.creates += creates.mock.calls.length - c;
        const opByOp = await perOp(knowledge, () => run(ops, 'b2'));
        expect(batched).toMatchObject({ outcome: 'succeeded' });
        expect(opByOp).toMatchObject({ outcome: 'succeeded' });
        expect('counts' in batched && batched.counts).toEqual('counts' in opByOp && opByOp.counts);
      };
      try {
        // The first flush makes the folder op by op (the anchor), then saves seed batched.
        await both([upsert({ sourceId: 'seed' })]);
        // Parent and children in one flush, siblings linking each other, a link waiting on a missing
        // target, and a child whose parent arrives in the next flush.
        await both([
          upsert({ sourceId: 'p' }),
          upsert({ sourceId: 'c1', parent: 'p', links: [{ sourceId: 'c2', rel: 'see' }] }),
          upsert({ sourceId: 'c2', parent: 'p', links: [{ sourceId: 'c1' }] }),
          upsert({ sourceId: 'x', description: 'about x', links: [{ sourceId: 'p' }, { sourceId: 'zz' }] }),
          upsert({ sourceId: 'orphan', parent: 'later' }),
        ]);
        // A person writes a page where the next flush puts h, in both folders.
        for (const folder of ['notion', 'other']) {
          const [scope] = await storage.getScopesByAddress(['docs:acme']);
          const parent = await storage.getPageByPath({ scopeId: scope!.id, path: [folder], read: 'all' });
          await storage.createPage({
            parentId: parent!.id,
            key: knowledgeImportKey('h'),
            name: 'Hand written',
            body: 'written by hand',
            provenance: { author: 'person' },
          });
        }
        // Takeover, an edit, an unchanged page, the late parent, and a declare that relinks.
        await both([
          upsert({ sourceId: 'h', links: [{ sourceId: 'x' }] }),
          upsert({ sourceId: 'c1', parent: 'p', body: 'edited c1', links: [{ sourceId: 'c2', rel: 'see' }] }),
          upsert({ sourceId: 'c2', parent: 'p', links: [{ sourceId: 'c1' }] }),
          upsert({ sourceId: 'later' }),
          upsert({ sourceId: 'zz', parent: 'later' }),
          { op: 'declare', item: { sourceId: 'x', title: 'X' } },
        ]);
        // Each of b1's flushes landed in one batched page write, and the two settle slices that
        // rewrote pages in one more each; only the folder was made one by one.
        expect(b1).toEqual({ writes: 5, creates: 1 });
      } finally {
        writes.mockRestore();
        creates.mockRestore();
      }
      expect(await tree(knowledge, 'notion')).toEqual(await tree(knowledge, 'other'));
    });
    it('saves moves and removes batched too, leaving what saving op by op leaves', async () => {
      const { knowledge, run } = setup([
        { id: 'b1', target: 'docs:acme#notion' },
        { id: 'b2', target: 'docs:acme#other' },
      ]);
      const storage = await knowledge.getStorage();
      const proto = Object.getPrototypeOf(storage) as Proto;
      if (!proto.applyPageWrites || !(Object.getPrototypeOf(storage.importers!) as Proto).writeNodes) return;
      const warn = vi.spyOn((knowledge as unknown as { logger: { warn: (message: string) => void } }).logger, 'warn');
      const spied = vi.spyOn(proto as { applyPageWrites: (input: PageWrites) => Promise<void> }, 'applyPageWrites');
      // Link repair is its own batched write (links only); these count the page writes.
      const writes = {
        mock: {
          get calls() {
            return pageWriteCalls(spied);
          },
        },
        mockRestore: () => spied.mockRestore(),
      };
      // Settle slices write batched too; neither path makes a single move or delete.
      const single = ['movePage', 'deletePage'].map(name =>
        vi.spyOn(proto as Record<string, () => Promise<void>>, name),
      );
      let b1Writes = 0;
      let b1Single = 0;
      const both = async (ops: KnowledgeImporterPageOp[]) => {
        const [w, s] = [writes.mock.calls.length, single.reduce((n, spy) => n + spy.mock.calls.length, 0)];
        const batched = await run(ops, 'b1');
        b1Writes += writes.mock.calls.length - w;
        b1Single += single.reduce((n, spy) => n + spy.mock.calls.length, 0) - s;
        const opByOp = await perOp(knowledge, () => run(ops, 'b2'));
        expect(batched).toMatchObject({ outcome: 'succeeded' });
        expect(opByOp).toMatchObject({ outcome: 'succeeded' });
        expect('counts' in batched && batched.counts).toEqual('counts' in opByOp && opByOp.counts);
        return 'counts' in batched ? batched.counts : null;
      };
      try {
        await both([
          upsert({ sourceId: 'p' }),
          upsert({ sourceId: 'c', parent: 'p', links: [{ sourceId: 'd' }] }),
          upsert({ sourceId: 'd', parent: 'c' }),
          upsert({ sourceId: 'q' }),
          upsert({ sourceId: 'r', parent: 'q' }),
          upsert({ sourceId: 's', links: [{ sourceId: 'c' }, { sourceId: 'd', rel: 'see' }] }),
          upsert({ sourceId: 'leaf' }),
        ]);
        // c changes parent with its child d and a new body: s, which links to both, is rewritten.
        expect(
          await both([upsert({ sourceId: 'c', parent: 'q', body: 'moved c', links: [{ sourceId: 'd' }] })]),
        ).toMatchObject({ moved: 1, updated: 2 });
        // A leaf is deleted, q (with children) is stubbed after r, its child, is deleted first.
        expect(
          await both([
            { op: 'remove', sourceId: 'q' },
            { op: 'remove', sourceId: 'leaf' },
            { op: 'remove', sourceId: 'r' },
            { op: 'remove', sourceId: 'never-sent' },
          ]),
        ).toMatchObject({ removed: 2, stubbed: 1 });
        // d is deleted while s and c still link to it, and p moves under s in the same flush.
        expect(await both([{ op: 'remove', sourceId: 'd' }, upsert({ sourceId: 'p', parent: 's' })])).toMatchObject({
          removed: 1,
          moved: 1,
        });
      } finally {
        writes.mockRestore();
        for (const spy of single) spy.mockRestore();
      }
      // Every b1 flush after the first wrote its pages in one batch, and the two settle slices that
      // rewrote pages one more each, with no single move or delete.
      expect(b1Writes).toBe(6);
      expect(b1Single).toBe(0);
      expect(warn.mock.calls.filter(([message]) => String(message).includes('instead of batched'))).toEqual([]);
      expect(await tree(knowledge, 'notion')).toEqual(await tree(knowledge, 'other'));
    });

    describe('pages with a type or properties', () => {
      const tickets: NonNullable<KnowledgeConfig['propertySchemas']>[string] = {
        revision: '1',
        strict: true,
        types: {
          issue: {
            propertiesSchema: {
              type: 'object',
              properties: { count: { type: 'number' } },
              required: ['count'],
            },
          },
        },
      };
      const issue = (count: unknown) => ({ schema: 'tickets', type: 'issue', properties: { count } });

      describe('recreating an imported page across revisions', () => {
        const previous = { sourceId: 'ticket', title: 'Ticket', body: 'original', fingerprint: 'same', ...issue(1) };
        const next = { ...previous, body: 'new body', properties: { region: 'west' } };
        const latest = {
          tickets: {
            revision: 'r3',
            strict: true,
            types: {
              issue: {
                propertiesSchema: {
                  type: 'object' as const,
                  properties: { region: { type: 'string' as const } },
                  required: ['region'],
                },
              },
            },
          },
        };
        async function seed(child = false) {
          const context = setup(undefined, { tickets: { ...tickets, revision: 'r1' } });
          const ops = [upsert(previous)];
          if (child) ops.push(upsert({ sourceId: 'child', parent: 'ticket' }));
          expect(await context.run(ops)).toMatchObject({ counts: { refused: 0 } });
          const old = (await context.page('notion/ticket'))!;
          expect(old).toMatchObject({ schemaBinding: { revision: 'r1' }, properties: previous.properties });
          return { old, storage: await context.knowledge.getStorage(), knowledge: context.knowledge };
        }
        const recreated = { schemaBinding: { revision: 'r3' }, properties: next.properties, body: next.body };
        it('recreates a leaf after a checkpoint even with the same fingerprint', async () => {
          const { old, storage, knowledge } = await seed();
          await knowledge.addNote({ scope: 'docs:acme', path: 'notion/ticket', text: 'manual note' });
          await knowledge.upsertPage({
            scope: 'docs:acme',
            path: 'notion/ticket',
            name: 'Ticket',
            body: 'manual edit',
          });
          expect(await storage.getPage({ id: old.id, read: 'all' })).toMatchObject({ body: 'manual edit' });
          expect((await storage.listNotes({ pageId: old.id, read: 'all' })).notes).toHaveLength(1);
          const { run, page } = setup(undefined, latest);
          const upgrade = () =>
            run(async ctx => {
              await ctx.items.remove('ticket');
              await ctx.state.set('phase', 'removed', { strict: true });
              await ctx.items.upsert(next);
            });
          expect(await upgrade()).toMatchObject({
            outcome: 'succeeded',
            counts: { refused: 0, removed: 1, created: 1 },
          });
          const current = (await page('notion/ticket'))!;
          expect(current).toMatchObject(recreated);
          expect(current.id).not.toBe(old.id);
          expect((await storage.listNotes({ pageId: current.id, read: 'all' })).notes).toEqual([]);
        });
        const remove = { op: 'remove', sourceId: 'ticket' } as const;
        it('refuses an incompatible replacement in the same flush without removing the page', async () => {
          const { old } = await seed();
          const { run, page } = setup(undefined, latest);
          expect(await run([remove, upsert(next)])).toMatchObject({
            outcome: 'succeeded',
            counts: { refused: 1, removed: 0 },
          });
          expect(await page('notion/ticket')).toMatchObject({
            id: old.id,
            body: previous.body,
            properties: previous.properties,
            schemaBinding: old.schemaBinding,
          });
        });
        it('updates a compatible replacement in the same flush without changing the revision', async () => {
          const { old } = await seed();
          const { run, page } = setup(undefined, { tickets: { ...tickets, revision: 'r2' } });
          const replacement = { ...previous, fingerprint: 'changed', ...issue(2) };
          expect(await run([remove, upsert(replacement)])).toMatchObject({
            outcome: 'succeeded',
            counts: { refused: 0, removed: 0, updated: 1 },
          });
          expect(await page('notion/ticket')).toMatchObject({
            id: old.id,
            properties: replacement.properties,
            schemaBinding: { revision: 'r1' },
          });
        });
        it.each(['imported child', 'manual child', 'adopted page', 'other binding'])(
          'keeps the original revision when removal leaves the page in place: %s',
          async reason => {
            const bindings = [{ id: 'b1', target: 'docs:acme#notion' }];
            if (reason === 'other binding') bindings.push({ id: 'b2', target: 'docs:acme#notion/ticket' });
            const first = setup(bindings, { tickets: { ...tickets, revision: 'r1' } });
            if (reason === 'adopted page') {
              await first.run([upsert({ sourceId: 'other' })]);
              await first.knowledge.upsertPage({
                scope: 'docs:acme',
                path: 'notion/ticket',
                name: 'Original',
                body: 'mine',
                schema: 'notes/tickets',
                type: 'issue',
                properties: { count: 1 },
              });
            }
            expect(await first.run([upsert(previous)])).toMatchObject({ counts: { refused: 0 } });
            const old = (await first.page('notion/ticket'))!;
            expect(old.schemaBinding?.revision).toBe('r1');
            if (reason === 'manual child') {
              await first.knowledge.upsertPage({
                scope: 'docs:acme',
                path: 'notion/ticket/child',
                name: 'Child',
                body: 'mine',
              });
            } else if (reason === 'imported child') {
              await first.run([upsert({ sourceId: 'child', parent: 'ticket' })]);
            } else if (reason === 'other binding') {
              await first.run([upsert({ sourceId: 'temporary' })], 'b2');
              await first.run([{ op: 'remove', sourceId: 'temporary' }], 'b2');
              expect(await first.page('notion/ticket/temporary')).toBeNull();
            }
            const { run, page } = setup(bindings, latest);
            expect(await run([remove])).toMatchObject({ counts: { stubbed: 1, removed: 0 } });
            const stub = await page('notion/ticket');
            expect(stub).toMatchObject({
              id: old.id,
              schemaBinding: { revision: 'r1' },
              body: reason === 'adopted page' ? 'mine' : expect.stringContaining('Removed from the source'),
            });
            expect(await run([upsert(next)])).toMatchObject({ outcome: 'succeeded', counts: { refused: 1 } });
            expect(await page('notion/ticket')).toEqual(stub);
            if (reason.endsWith('child')) expect((await page('notion/ticket/child'))?.parentId).toBe(old.id);
          },
        );
        it('recreates a tree after removing the child before its parent', async () => {
          const { old } = await seed(true);
          const { run, page } = setup(undefined, latest);
          expect(await run([{ op: 'remove', sourceId: 'child' }, remove])).toMatchObject({ counts: { removed: 2 } });
          expect(await page('notion/ticket')).toBeNull();
          expect(await run([upsert(next), upsert({ sourceId: 'child', parent: 'ticket' })])).toMatchObject({
            counts: { created: 2 },
          });
          const current = (await page('notion/ticket'))!;
          expect(current).toMatchObject(recreated);
          expect(current.id).not.toBe(old.id);
          expect((await page('notion/ticket/child'))?.parentId).toBe(current.id);
        });
        it.each([true, false])(
          'resumes only when the source cursor has not passed the item (advanced: %s)',
          async advanced => {
            const { old } = await seed();
            const { run, page } = setup(undefined, latest);
            const upgrade = () =>
              run(async ctx => {
                if ((await ctx.state.get('cursor')) === 'after-ticket') return;
                if (!(await ctx.state.get('pending'))) {
                  await ctx.items.remove('ticket');
                  await ctx.state.set(advanced ? 'cursor' : 'pending', advanced ? 'after-ticket' : 'ticket', {
                    strict: true,
                  });
                  throw new Error('interrupted');
                }
                await ctx.items.upsert(next);
                await ctx.state.set('cursor', 'after-ticket', { strict: true });
              });
            expect(await upgrade()).toMatchObject({ outcome: 'failed' });
            expect(await page('notion/ticket')).toBeNull();
            expect(await upgrade()).toMatchObject({ outcome: 'succeeded' });
            if (advanced) {
              expect(await page('notion/ticket')).toBeNull();
            } else {
              expect(await page('notion/ticket')).toMatchObject(recreated);
              expect((await page('notion/ticket'))!.id).not.toBe(old.id);
            }
          },
        );
      });

      async function typedSetup() {
        const context = setup(
          [
            { id: 'b1', target: 'docs:acme#notion' },
            { id: 'b2', target: 'docs:acme#other' },
          ],
          { tickets },
        );
        const storage = await context.knowledge.getStorage();
        const proto = Object.getPrototypeOf(storage) as Proto;
        const batches = !!proto.applyPageWrites && !!(Object.getPrototypeOf(storage.importers!) as Proto).writeNodes;
        const singles = ['createPage', 'updatePage', 'movePage', 'deletePage'].map(name =>
          vi.spyOn(proto as Record<string, () => Promise<void>>, name),
        );
        const single = () => singles.reduce((n, spy) => n + spy.mock.calls.length, 0);
        // The in-memory store's batch calls its own single writes, so there the batch is what is counted.
        const batched = proto.applyPageWrites
          ? vi.spyOn(proto as { applyPageWrites: (input: PageWrites) => Promise<void> }, 'applyPageWrites')
          : null;
        const restore = () => {
          for (const spy of singles) spy.mockRestore();
          batched?.mockRestore();
        };
        return { ...context, storage, proto, batches, batched, single, restore };
      }

      it('are saved in one batched write with plain pages, leaving what saving op by op leaves', async () => {
        const { knowledge, run, storage, batches, batched, restore } = await typedSetup();
        if (!batches) return restore();
        const warn = vi.spyOn((knowledge as unknown as { logger: { warn: (message: string) => void } }).logger, 'warn');
        const both = async (ops: KnowledgeImporterPageOp[]) => {
          const calls = pageWriteCalls(batched!).length;
          const one = await run(ops, 'b1');
          const writes = pageWriteCalls(batched!).length - calls;
          const two = await perOp(knowledge, () => run(ops, 'b2'));
          expect(one).toMatchObject({ outcome: 'succeeded' });
          expect(two).toMatchObject({ outcome: 'succeeded' });
          expect('counts' in one && one.counts).toEqual('counts' in two && two.counts);
          expect('refused' in one && one.refused).toEqual('refused' in two && two.refused);
          expect(writes).toBeGreaterThan(0);
          return 'counts' in one ? one.counts : null;
        };
        const refs = async (folder: string) => {
          const [scope] = await storage.getScopesByAddress(['docs:acme']);
          const all = await storage.listPageActivity({ read: 'all', limit: 100 });
          const own = new Set<string>();
          const root = await storage.getPageByPath({ scopeId: scope!.id, path: [folder], read: 'all' });
          const visit = async (id: string): Promise<void> => {
            own.add(id);
            for (const child of (await storage.listChildPages({ parentId: id, read: 'all', limit: 100 })).pages)
              await visit(child.id);
          };
          await visit(root!.id);
          return all.events.filter(event => event.pageId && own.has(event.pageId)).map(event => event.action);
        };
        try {
          await both([upsert({ sourceId: 'folder' })]);
          expect(
            await both([
              upsert({ sourceId: 'child', parent: 'typed', ...issue(1), links: [{ sourceId: 'plain' }] }),
              upsert({ sourceId: 'typed', ...issue(1), links: [{ sourceId: 'child', rel: 'see' }] }),
              upsert({ sourceId: 'plain', links: [{ sourceId: 'typed' }] }),
              upsert({ sourceId: 'loose', properties: { any: [1, null] } }),
              upsert({ sourceId: 'bad', ...issue('many') }),
              upsert({ sourceId: 'unknown', schema: 'nothing', type: 'issue', properties: {} }),
              upsert({ sourceId: 'again', ...issue(1) }),
              upsert({ sourceId: 'gone', ...issue(1) }),
              upsert({ sourceId: 'kept', parent: 'gone', ...issue(1) }),
              upsert({ sourceId: 'leaf', ...issue(1) }),
            ]),
          ).toMatchObject({ created: 8, refused: 2 });
          expect(
            await both([
              // New properties, new name, new place, all three.
              upsert({ sourceId: 'child', parent: 'folder', title: 'Renamed', ...issue(2) }),
              // A plain item updates a page that is already typed: its facts stay.
              upsert({ sourceId: 'typed', body: 'plain edit' }),
              { op: 'declare', item: { sourceId: 'again', title: 'Declared' } },
              // A plain page takes properties; a typed one can't change type, or drop below its schema.
              upsert({ sourceId: 'plain', properties: { now: true } }),
              upsert({ sourceId: 'loose', type: 'issue' }),
              upsert({ sourceId: 'leaf', ...issue('many') }),
              // Its child stays, so this typed page is kept with a stub body.
              { op: 'remove', sourceId: 'gone' },
            ]),
          ).toMatchObject({ refused: 2, stubbed: 1 });
          await both([
            upsert({ sourceId: 'child', parent: 'folder', title: 'Renamed', ...issue(2) }),
            { op: 'remove', sourceId: 'leaf' },
          ]);
        } finally {
          restore();
        }
        expect(warn.mock.calls.filter(([message]) => /instead of batched|structured/.test(String(message)))).toEqual(
          [],
        );
        const left = await tree(knowledge, 'notion');
        expect(left).toEqual(await tree(knowledge, 'other'));
        expect(await refs('notion')).toEqual(await refs('other'));
        const typed = JSON.stringify(left);
        expect(typed).toContain('plain edit');
        const page = async (path: string[]) => {
          const [scope] = await storage.getScopesByAddress(['docs:acme']);
          return storage.getPageByPath({ scopeId: scope!.id, path: ['notion', ...path], read: 'all' });
        };
        expect(await page(['typed'])).toMatchObject({
          body: 'plain edit',
          schema: 'notes/tickets',
          type: 'issue',
          properties: { count: 1 },
        });
        expect(await page(['folder', 'child'])).toMatchObject({ name: 'Renamed', properties: { count: 2 } });
        expect(await page(['plain'])).toMatchObject({ properties: { now: true } });
        expect(await page(['bad'])).toBeNull();
      });

      it('are saved in one batched write when more than 99 of them share a name', async () => {
        const { knowledge, run, batches, batched, restore } = await typedSetup();
        if (!batches) return restore();
        const warn = vi.spyOn((knowledge as unknown as { logger: { warn: (message: string) => void } }).logger, 'warn');
        const named = (from: number, to: number) =>
          Array.from({ length: to - from }, (_, i) =>
            upsert({ sourceId: `u${from + i}`, title: 'Untitled', ...issue(from + i) }),
          );
        try {
          for (const ops of [[upsert({ sourceId: 'root' })], named(0, 60), named(60, 120), named(120, 130)]) {
            const calls = pageWriteCalls(batched!).length;
            expect(await run(ops, 'b1')).toMatchObject({ outcome: 'succeeded', counts: { created: ops.length } });
            if (ops.length > 1) expect(pageWriteCalls(batched!).length - calls).toBe(1);
          }
        } finally {
          restore();
        }
        expect(warn.mock.calls.filter(([message]) => String(message).includes('instead of batched'))).toEqual([]);
      });

      it('are saved in a batch under a collection that requires strict pages, which still refuses others', async () => {
        const { knowledge, run, storage, batches, batched, restore } = await typedSetup();
        if (!batches) return restore();
        for (const folder of ['notion', 'other']) {
          await knowledge.upsertPage({ scope: 'docs:acme', path: folder, name: folder, requireStrictPages: true });
        }
        const ops = [
          upsert({ sourceId: 'a', ...issue(1) }),
          upsert({ sourceId: 'b', ...issue(2) }),
          upsert({ sourceId: 'plain' }),
        ];
        try {
          for (const next of [ops, [upsert({ sourceId: 'a', title: 'New name', ...issue(3) }), ops[2]!]]) {
            const calls = pageWriteCalls(batched!).length;
            const one = await run(next, 'b1');
            const writes = pageWriteCalls(batched!).length - calls;
            const two = await perOp(knowledge, () => run(next, 'b2'));
            expect(one).toMatchObject({ outcome: 'succeeded', counts: { refused: 1 } });
            expect('counts' in one && one.counts).toEqual('counts' in two && two.counts);
            expect('refused' in one && one.refused).toEqual('refused' in two && two.refused);
            expect(writes).toBe(1);
          }
        } finally {
          restore();
        }
        expect(await tree(knowledge, 'notion')).toEqual(await tree(knowledge, 'other'));
        const [scope] = await storage.getScopesByAddress(['docs:acme']);
        expect(await storage.getPageByPath({ scopeId: scope!.id, path: ['notion', 'a'], read: 'all' })).toMatchObject({
          name: 'New name',
          properties: { count: 3 },
        });
      });

      it('keep every property on a store that does not report batched page records', async () => {
        const { knowledge, run, page, storage, proto, batched, single, restore } = await typedSetup();
        const { supportsBatchedPageRecords: _, ...older } = storage.getCapabilities();
        const capabilities = vi
          .spyOn(proto as unknown as KnowledgeStorage, 'getCapabilities')
          .mockReturnValue(older as ReturnType<KnowledgeStorage['getCapabilities']>);
        try {
          await run([upsert({ sourceId: 'root' })], 'b1');
          const [calls, writes] = [single(), batched ? pageWriteCalls(batched).length : 0];
          expect(await run([upsert({ sourceId: 'a', ...issue(1) }), upsert({ sourceId: 'b' })], 'b1')).toMatchObject({
            outcome: 'succeeded',
            counts: { created: 2, refused: 0 },
          });
          expect(single() - calls).toBeGreaterThanOrEqual(2);
          if (batched) expect(pageWriteCalls(batched).length).toBe(writes);
          // A plain item for a page that is already typed never reaches the store's batch either.
          expect(await run([upsert({ sourceId: 'a', body: 'plain edit' })], 'b1')).toMatchObject({
            outcome: 'succeeded',
            counts: { updated: 1, refused: 0 },
          });
        } finally {
          capabilities.mockRestore();
          restore();
        }
        expect(await page('notion/a')).toMatchObject({ body: 'plain edit', type: 'issue', properties: { count: 1 } });
        void knowledge;
      });
    });

    it("places a new child where saving op by op does after its parent's last child moved away", async () => {
      const { knowledge, run } = setup([
        { id: 'b1', target: 'docs:acme#notion' },
        { id: 'b2', target: 'docs:acme#other' },
      ]);
      const first = [
        upsert({ sourceId: 'p' }),
        upsert({ sourceId: 'a', parent: 'p' }),
        upsert({ sourceId: 'c', parent: 'p' }),
      ];
      const warn = vi.spyOn((knowledge as unknown as { logger: { warn: (message: string) => void } }).logger, 'warn');
      // c, p's last child, moves to the folder; n is then created under p, after a.
      const second = [upsert({ sourceId: 'c' }), upsert({ sourceId: 'n', parent: 'p' })];
      for (const ops of [first, second]) {
        expect(await run(ops, 'b1')).toMatchObject({ outcome: 'succeeded' });
        expect(await perOp(knowledge, () => run(ops, 'b2'))).toMatchObject({ outcome: 'succeeded' });
      }
      expect(warn.mock.calls.filter(([message]) => String(message).includes('instead of batched'))).toEqual([]);
      expect(await tree(knowledge, 'notion')).toEqual(await tree(knowledge, 'other'));
    });

    it("repairs the link index, people's pages included, as saving op by op does", async () => {
      // Each binding has its own scope, so names resolve in each the same way.
      const { knowledge, run } = setup([
        { id: 'b1', target: 'docs:acme#notion' },
        { id: 'b2', target: 'docs:globex#notion' },
      ]);
      const storage = await knowledge.getStorage();
      const proto = Object.getPrototypeOf(storage) as Proto;
      if (!proto.applyPageWrites || !(Object.getPrototypeOf(storage.importers!) as Proto).writeNodes) return;
      const warn = vi.spyOn((knowledge as unknown as { logger: { warn: (message: string) => void } }).logger, 'warn');
      const orgs = ['acme', 'globex'] as const;
      // The first run materializes both scopes; then a person writes pages that link into the folder.
      for (const [i, org] of orgs.entries()) {
        const ops = [upsert({ sourceId: 'seed' })];
        expect(await (i ? perOp(knowledge, () => run(ops, 'b2')) : run(ops, 'b1'))).toMatchObject({
          outcome: 'succeeded',
        });
        const [scope] = await storage.getScopesByAddress([`docs:${org}`]);
        for (const name of ['Q', 'Hub']) {
          await storage.createPage({
            parentId: scope!.id,
            name,
            body:
              name === 'Hub'
                ? `[[P2]] [[docs:${org}#notion/p1/p3]] [[Q]] [[Later]] [[docs:${org}#notion/gone]] [[docs:${org}]]`
                : 'a person wrote Q',
            provenance: { author: 'person' },
          });
        }
      }
      // Hub's links start unindexed, so only the flushes' repair can resolve them.
      for (const org of orgs) {
        const [scope] = await storage.getScopesByAddress([`docs:${org}`]);
        const [hub] = (await storage.listPages({ read: 'all', scopeId: scope!.id, namePrefix: 'Hub' })).pages;
        const body = hub!.body!;
        await storage.replacePageBodyLinks({
          pageId: hub!.id,
          links: [...body.matchAll(/\[\[([^\]]+)\]\]/g)].map(([, ref]) => ({
            ref: ref!.toLowerCase(),
            toPageId: null,
            count: 1,
          })),
        });
      }
      const flushes: KnowledgeImporterPageOp[][] = [
        // Creates answer Hub's path, name and unresolved refs; a second Q makes Hub's [[Q]] ambiguous.
        [
          upsert({ sourceId: 'p1', links: [{ sourceId: 'p2' }] }),
          upsert({ sourceId: 'p2', title: 'P2', links: [{ sourceId: 'p1' }] }),
          upsert({ sourceId: 'q', title: 'Q' }),
          upsert({ sourceId: 'gone' }),
        ],
        // A child under p1 answers Hub's path; a rename frees P2; a remove leaves a ref unresolved.
        [
          upsert({ sourceId: 'p3', parent: 'p1' }),
          upsert({ sourceId: 'p2', title: 'P2 renamed', links: [{ sourceId: 'p1' }] }),
          upsert({ sourceId: 'later', title: 'Later' }),
          { op: 'remove', sourceId: 'gone' },
        ],
        // p1 moves under q with p3: Hub's path to p3 no longer resolves.
        [upsert({ sourceId: 'p1', parent: 'q', links: [{ sourceId: 'p2' }] })],
      ];
      for (const ops of flushes) {
        expect(await run(ops, 'b1')).toMatchObject({ outcome: 'succeeded' });
        expect(await perOp(knowledge, () => run(ops, 'b2'))).toMatchObject({ outcome: 'succeeded' });
      }
      expect(warn.mock.calls.filter(([message]) => String(message).includes('instead of batched'))).toEqual([]);
      // Every resolved body link in each scope, as from-name to to-name.
      const edges = async (org: string) => {
        const [scope] = await storage.getScopesByAddress([`docs:${org}`]);
        const pages = (await storage.listPages({ read: 'all', scopeId: scope!.id, limit: 100 })).pages;
        const label = new Map([...pages, scope!].map(page => [page.id, `${page.name}@${page.key ?? '-'}`]));
        const links = await storage.listPageLinks({ pageIds: [...label.keys()], read: 'all', kinds: ['body'] });
        return [...new Set(links.map(link => `${label.get(link.fromPageId)} -> ${label.get(link.toPageId)}`))]
          .map(edge => edge.replaceAll(org, 'ORG'))
          .sort();
      };
      const acme = await edges('acme');
      expect(acme).toEqual(await edges('globex'));
      // Hub ends with P2 freed, Q ambiguous and p3 moved away: of the folder's pages only Later resolves.
      const hub = acme.filter(edge => edge.startsWith('Hub@'));
      expect(hub.some(edge => edge.includes('-> Later@'))).toBe(true);
      expect(hub.filter(edge => /-> (Q|P2|P3|GONE)@/.test(edge))).toEqual([]);
    });

    it("records why a flush was saved op by op in its receipt and the run's counts", async () => {
      const { knowledge, run } = setup();
      const storage = await knowledge.getStorage();
      const proto = Object.getPrototypeOf(storage) as Proto;
      if (!proto.applyPageWrites || !(Object.getPrototypeOf(storage.importers!) as Proto).writeNodes) return;
      const warn = vi.spyOn((knowledge as unknown as { logger: { warn: (message: string) => void } }).logger, 'warn');
      expect(await run([upsert({ sourceId: 'seed' })])).toMatchObject({ outcome: 'succeeded' });
      const refused = Object.assign(new Error('moved since the gather'), { name: 'KnowledgeConflictError' });
      const writes = vi
        .spyOn(proto as { applyPageWrites: () => Promise<void> }, 'applyPageWrites')
        .mockRejectedValueOnce(refused);
      let result;
      try {
        result = await run([upsert({ sourceId: 'a' })]);
      } finally {
        writes.mockRestore();
      }
      expect(result).toMatchObject({ outcome: 'succeeded', counts: { created: 1 } });
      const runId = (result as { runId: string }).runId;
      const record = await storage.importers!.getRun(runId);
      expect(record?.counts).toMatchObject({ fallbacks: 1 });
      const flush = await storage.importers!.getFlush(runId, record!.generation, 1);
      expect(flush?.receipt).toMatchObject({ fallback: 'page writes: KnowledgeConflictError', created: 1 });
      expect(warn.mock.calls.map(([message]) => String(message))).toContainEqual(
        expect.stringContaining('(page writes: KnowledgeConflictError)'),
      );
      // A batched flush carries neither.
      const clean = await run([upsert({ sourceId: 'b' })]);
      const cleanId = (clean as { runId: string }).runId;
      const cleanRecord = await storage.importers!.getRun(cleanId);
      expect(cleanRecord?.counts).not.toHaveProperty('fallbacks');
      expect((await storage.importers!.getFlush(cleanId, cleanRecord!.generation, 1))?.receipt).not.toHaveProperty(
        'fallback',
      );
    });

    it('saves op by op, link rows and all, when the store cannot list body-link sources', async () => {
      const { knowledge, run, page } = setup();
      const storage = await knowledge.getStorage();
      const proto = Object.getPrototypeOf(storage) as Proto;
      if (!proto.applyPageWrites || !(Object.getPrototypeOf(storage.importers!) as Proto).writeNodes) return;
      expect(await run([upsert({ sourceId: 'b' })])).toMatchObject({ outcome: 'succeeded' });
      const sources = vi
        .spyOn(proto as { listPageBodyLinkSources: () => Promise<string[]> }, 'listPageBodyLinkSources')
        .mockRejectedValue(new KnowledgeUnsupportedCapabilityError('listPageBodyLinkSources'));
      let result;
      try {
        result = await run([upsert({ sourceId: 'a', links: [{ sourceId: 'b', rel: 'see' }] })]);
      } finally {
        sources.mockRestore();
      }
      expect(result).toMatchObject({ outcome: 'succeeded', counts: { created: 1 } });
      const a = await page('notion/a');
      const b = await page('notion/b');
      const links = await storage.listPageLinks({ pageIds: [a!.id], read: 'all', direction: 'out' });
      expect(links.map(link => link.toPageId)).toContain(b!.id);
      const runId = (result as { runId: string }).runId;
      expect((await storage.importers!.getRun(runId))?.counts).toMatchObject({ fallbacks: 1 });
    });

    it('warns of an op-by-op save only once the flush commits', async () => {
      const { knowledge, run } = setup();
      const storage = await knowledge.getStorage();
      const proto = Object.getPrototypeOf(storage) as Proto;
      const importerProto = Object.getPrototypeOf(storage.importers!) as Proto;
      if (!proto.applyPageWrites || !importerProto.writeNodes) return;
      const warn = vi.spyOn((knowledge as unknown as { logger: { warn: (message: string) => void } }).logger, 'warn');
      expect(await run([upsert({ sourceId: 'seed' })])).toMatchObject({ outcome: 'succeeded' });
      const refused = Object.assign(new Error('moved since the gather'), { name: 'KnowledgeConflictError' });
      const writes = vi
        .spyOn(proto as { applyPageWrites: () => Promise<void> }, 'applyPageWrites')
        .mockRejectedValueOnce(refused);
      // The op-by-op save then fails as it records the flush, so the flush applies nothing.
      const record = vi
        .spyOn(importerProto as { recordFlush: () => Promise<void> }, 'recordFlush')
        .mockRejectedValueOnce(new Error('record failed'));
      try {
        await run([upsert({ sourceId: 'a' })]).catch(() => undefined);
      } finally {
        writes.mockRestore();
        record.mockRestore();
      }
      expect(warn.mock.calls.map(([message]) => String(message))).not.toContainEqual(
        expect.stringContaining('saved op by op'),
      );
    });

    it('drops what a refused op did, as its savepoint does op by op', async () => {
      const { knowledge, run, page } = setup([
        { id: 'b1', target: 'docs:acme#notion' },
        { id: 'b2', target: 'docs:acme#other' },
      ]);
      const storage = await knowledge.getStorage();
      // A chain down to the depth limit, and z, whose page a person then deletes.
      const chain = Array.from(
        { length: (storage.knowledgeLimits?.pageDepth ?? MAX_KNOWLEDGE_PAGE_DEPTH) - 1 },
        (_, i) => upsert({ sourceId: `a${i + 1}`, ...(i ? { parent: `a${i}` } : {}) }),
      );
      const outcomes = [];
      for (const bindingId of ['b1', 'b2']) {
        expect(await run([...chain, upsert({ sourceId: 'z' })], bindingId)).toMatchObject({ outcome: 'succeeded' });
        const z = await page(`${bindingId === 'b1' ? 'notion' : 'other'}/${knowledgeImportKey('z')}`);
        await storage.deletePage({ id: z!.id, expectedVersion: z!.version, deletedBy: 'person' });
        // z comes back under the deepest page: forgetting its node lands, then the page is refused as too deep.
        const ops = [upsert({ sourceId: 'z', parent: `a${chain.length}` }), upsert({ sourceId: 'w' })];
        const outcome =
          bindingId === 'b1' ? await run(ops, bindingId) : await perOp(knowledge, () => run(ops, bindingId));
        outcomes.push(outcome);
        expect(outcome).toMatchObject({
          outcome: 'succeeded',
          counts: { created: 1, refused: 1 },
          refused: [{ sourceId: 'z', reason: 'invalid' }],
        });
        // The refused op's forget rolled back with it: z keeps its node.
        expect(await storage.importers!.getNode(bindingId, 'z')).toMatchObject({ sourceId: 'z' });
      }
      expect(await tree(knowledge, 'notion')).toEqual(await tree(knowledge, 'other'));
    });

    it('places path items batched, folders, takeovers, re-keys and absorbs included, as saving op by op does', async () => {
      const { knowledge, run } = setup([
        { id: 'b1', target: 'docs:acme#notion' },
        { id: 'b2', target: 'docs:acme#other' },
      ]);
      const storage = await knowledge.getStorage();
      const proto = Object.getPrototypeOf(storage) as Proto;
      if (!proto.applyPageWrites || !(Object.getPrototypeOf(storage.importers!) as Proto).writeNodes) return;
      if (!storage.getCapabilities().supportsPageRekey) return;
      const warn = vi.spyOn((knowledge as unknown as { logger: { warn: (message: string) => void } }).logger, 'warn');
      // Batched, no page is created, updated, moved or deleted one by one.
      const single = ['createPage', 'updatePage', 'movePage', 'deletePage'].map(name =>
        vi.spyOn(proto as Record<string, () => Promise<void>>, name),
      );
      const singles = () => single.reduce((n, spy) => n + spy.mock.calls.length, 0);
      let b1Single = 0;
      const at = (sourceId: string, path: string[], fields: Partial<KnowledgeImportItem> = {}) =>
        upsert({ sourceId, path, ...fields });
      const both = async (ops: KnowledgeImporterPageOp[]) => {
        const s = singles();
        const batched = await run(ops, 'b1');
        b1Single += singles() - s;
        const opByOp = await perOp(knowledge, () => run(ops, 'b2'));
        expect(batched).toMatchObject({ outcome: 'succeeded' });
        expect(opByOp).toMatchObject({ outcome: 'succeeded' });
        expect('refused' in batched && batched.refused).toEqual('refused' in opByOp && opByOp.refused);
        expect('counts' in batched && batched.counts).toEqual('counts' in opByOp && opByOp.counts);
        return 'counts' in batched ? batched.counts : null;
      };
      try {
        // The first flush makes each binding's target folder one by one.
        await both([upsert({ sourceId: 'seed' })]);
        b1Single = 0;
        // Children before their parents, folders two deep, a link to a page that comes later.
        expect(
          await both([
            at('t', ['agents', 'tools']),
            at('m', ['agents', 'tools', 'mcp'], { links: [{ sourceId: 'a' }] }),
            at('x', ['x']),
            at('o', ['old']),
            ...Array.from({ length: 4 }, (_, i) => at(`d${i}`, ['docs', `d${i}`])),
          ]),
        ).toMatchObject({ created: 10, moved: 0, refused: 0 });
        // People write pages where the next flush puts g, and a near-miss key beside it.
        for (const folder of ['notion', 'other']) {
          const [scope] = await storage.getScopesByAddress(['docs:acme']);
          const parent = await storage.getPageByPath({ scopeId: scope!.id, path: [folder], read: 'all' });
          for (const key of ['guide', 'Guide2']) {
            await storage.createPage({
              parentId: parent!.id,
              key,
              name: key,
              body: 'mine',
              provenance: { author: 'agent:dana' },
            });
          }
        }
        // The parent takes its folder over, g takes the person's page, and two items want one path.
        expect(
          await both([
            at('a', ['agents']),
            at('g', ['guide']),
            at('g2', ['guide2']),
            at('dup1', ['same']),
            at('dup2', ['same']),
          ]),
        ).toMatchObject({ created: 2, updated: 3, refused: 1 });
        // A re-key in place, a move to another folder, x absorbing the docs folder, a swap refused.
        expect(
          await both([
            at('t', ['tools']),
            at('o', ['renamed']),
            at('x', ['docs'], { body: 'docs index' }),
            at('g', ['guide2']),
          ]),
        ).toMatchObject({ moved: 3, refused: 1 });
        // A path item with children is removed: its page stays as a placeholder.
        expect(await both([{ op: 'remove', sourceId: 't' }, at('n', ['agents', 'new'])])).toMatchObject({
          created: 1,
          stubbed: 1,
        });
      } finally {
        for (const spy of single) spy.mockRestore();
      }
      expect(b1Single).toBe(0);
      expect(warn.mock.calls.filter(([message]) => String(message).includes('instead of batched'))).toEqual([]);
      expect(await tree(knowledge, 'notion')).toEqual(await tree(knowledge, 'other'));
    });

    describe('settle slices', () => {
      /** Single page writes a slice would make settling node by node. */
      const singleWrites = (proto: Proto) =>
        ['movePage', 'updatePage'].map(name => vi.spyOn(proto as Record<string, () => Promise<void>>, name));
      const total = (spies: { mock: { calls: unknown[] } }[]) => spies.reduce((n, spy) => n + spy.mock.calls.length, 0);
      const waiting = (parent: string, count: number, links: { sourceId: string }[] = []) =>
        Array.from({ length: count }, (_, i) => {
          const id = `${parent}-c${String(i).padStart(2, '0')}`;
          const next = `${parent}-c${String(i + 1).padStart(2, '0')}`;
          return upsert({
            sourceId: id,
            parent,
            links: [{ sourceId: parent, rel: 'up' }, { sourceId: next }, ...links],
          });
        });

      it('settles a tail of waiting children batched, leaving what settling node by node leaves', async () => {
        const { knowledge, run } = setup([
          { id: 'b1', target: 'docs:acme#notion' },
          { id: 'b2', target: 'docs:acme#other' },
        ]);
        const storage = await knowledge.getStorage();
        const proto = Object.getPrototypeOf(storage) as Proto;
        if (!proto.applyPageWrites || !(Object.getPrototypeOf(storage.importers!) as Proto).writeNodes) return;
        const warn = vi.spyOn((knowledge as unknown as { logger: { warn: (message: string) => void } }).logger, 'warn');
        const single = singleWrites(proto);
        let b1Single = 0;
        const both = async (ops: KnowledgeImporterPageOp[]) => {
          const before = total(single);
          const batched = await run(ops, 'b1');
          b1Single += total(single) - before;
          const opByOp = await perOp(knowledge, () => run(ops, 'b2'));
          expect(batched).toMatchObject({ outcome: 'succeeded' });
          expect(opByOp).toMatchObject({ outcome: 'succeeded' });
          expect('counts' in batched && batched.counts).toEqual('counts' in opByOp && opByOp.counts);
          return 'counts' in batched ? batched.counts : null;
        };
        try {
          // 80 children wait for two parents that arrive in the next run: more movers than one
          // slice may make, so the run's settle-only flushes drain the rest. p's children also wait
          // on a link that never resolves, so they stay unsettled after they move.
          await both([...waiting('p', 40, [{ sourceId: 'never-sent' }]), ...waiting('q', 40)]);
          expect(await both([upsert({ sourceId: 'p' }), upsert({ sourceId: 'q' })])).toMatchObject({
            created: 2,
            moved: 80,
          });
        } finally {
          for (const spy of single) spy.mockRestore();
        }
        expect(b1Single).toBe(0);
        expect(warn.mock.calls.filter(([message]) => String(message).includes('instead of batched'))).toEqual([]);
        expect((await storage.importers!.listNodes('b1', { unsettled: true })).items.map(n => n.sourceId)).toEqual(
          (await storage.importers!.listNodes('b2', { unsettled: true })).items.map(n => n.sourceId),
        );
        expect(await tree(knowledge, 'notion')).toEqual(await tree(knowledge, 'other'));
      }, 60_000);

      it('takes the first 50 movers in a crowded window and leaves the rest pending, without falling back', async () => {
        const { knowledge } = setup();
        const storage = await knowledge.getStorage();
        const proto = Object.getPrototypeOf(storage) as Proto;
        if (!proto.applyPageWrites || !(Object.getPrototypeOf(storage.importers!) as Proto).writeNodes) return;
        const host = knowledge.importers!.host;
        const started = await host.startRun('b1');
        if (started.status !== 'started') throw new Error('not started');
        await flushOnce(host, started.runId, started.generation, 1, waiting('p', 60));
        const single = singleWrites(proto);
        let receipt: Awaited<ReturnType<typeof flushOnce>>;
        let writes: number;
        try {
          receipt = await flushOnce(host, started.runId, started.generation, 2, [upsert({ sourceId: 'p' })]);
          writes = total(single);
        } finally {
          for (const spy of single) spy.mockRestore();
        }
        expect(writes).toBe(0);
        expect(receipt).toMatchObject({ created: 1, moved: 50, pending: true });
        expect(receipt).not.toHaveProperty('fallback');
        // The first 50 in cursor order moved; nothing past them settled.
        const left = (await storage.importers!.listNodes('b1', { unsettled: true })).items.map(n => n.sourceId);
        expect(left).toEqual(Array.from({ length: 10 }, (_, i) => `p-c${50 + i}`));
        const tail = await flushOnce(host, started.runId, started.generation, 3, []);
        expect(tail).toMatchObject({ moved: 10, pending: false });
        expect(tail).not.toHaveProperty('fallback');
      });

      it('settles node by node once, counted, when the store refuses the batched slice', async () => {
        const { knowledge } = setup();
        const storage = await knowledge.getStorage();
        const proto = Object.getPrototypeOf(storage) as Proto & {
          applyPageWrites: (input: PageWrites) => Promise<void>;
        };
        if (!proto.applyPageWrites || !(Object.getPrototypeOf(storage.importers!) as Proto).writeNodes) return;
        const host = knowledge.importers!.host;
        const started = await host.startRun('b1');
        if (started.status !== 'started') throw new Error('not started');
        await flushOnce(host, started.runId, started.generation, 1, waiting('p', 10));
        // Another writer changed a page after the slice gathered it: its batched write is refused.
        const original = proto.applyPageWrites;
        const refused = Object.assign(new Error('moved since the gather'), { name: 'KnowledgeConflictError' });
        // The ops' page write lands; the slice's, the second page write, is refused.
        let pageWrites = 0;
        const writes = vi.spyOn(proto, 'applyPageWrites').mockImplementation(function (this: unknown, input) {
          if (input.writes.some(write => write.op !== 'replace-links') && ++pageWrites === 2) {
            return Promise.reject(refused);
          }
          return original.call(this, input);
        });
        let receipt: Awaited<ReturnType<typeof flushOnce>>;
        try {
          receipt = await flushOnce(host, started.runId, started.generation, 2, [upsert({ sourceId: 'p' })]);
        } finally {
          writes.mockRestore();
        }
        // The ops landed batched; the slice rolled back and settled node by node, with its counts.
        expect(receipt).toMatchObject({
          created: 1,
          moved: 10,
          pending: false,
          fallback: 'settle: page writes: KnowledgeConflictError',
        });
        // Only the last child still waits, on a next sibling that never comes.
        expect((await storage.importers!.listNodes('b1', { unsettled: true })).items.map(n => n.sourceId)).toEqual([
          'p-c09',
        ]);
        await host.finishRun({
          runId: started.runId,
          generation: started.generation,
          outcome: 'succeeded',
          backlog: false,
          lastSeq: 2,
        });
        expect((await storage.importers!.getRun(started.runId))?.counts).toMatchObject({ fallbacks: 1 });
      });
    });
  });

  describe('items placed by path', () => {
    const person = { author: 'agent:dana' };
    const at = (sourceId: string, path: string[], fields: Partial<KnowledgeImportItem> = {}) =>
      upsert({ sourceId, path, ...fields });
    async function pathSetup(bindings?: { id: string; target: string }[]) {
      const ctx = setup(bindings);
      const storage = await ctx.knowledge.getStorage();
      const node = (sourceId: string, bindingId = 'b1') => storage.importers!.getNode(bindingId, sourceId);
      const unsettled = async () => (await storage.importers!.listNodes('b1', { unsettled: true })).items;
      return { ...ctx, storage, node, unsettled };
    }

    it('places a child sent before its parent at its final path on its first save, in a folder the parent takes over', async () => {
      const { run, page, node, unsettled } = await pathSetup();
      expect(await run([at('t', ['agents', 'tools'])])).toMatchObject({
        outcome: 'succeeded',
        counts: { created: 2, moved: 0, refused: 0 },
      });
      const folder = (await page('notion/agents'))!;
      expect(folder).toMatchObject({ name: 'agents', body: '' });
      expect((await page('notion/agents/tools'))!).toMatchObject({ name: 'T', parentId: folder.id });
      expect(await node('~path:agents')).toMatchObject({ pageId: folder.id, stub: false, adopted: false });
      expect(await node('t')).toMatchObject({ parentSourceId: '~path:agents', unsettled: false });
      expect(await unsettled()).toEqual([]);

      expect(await run([at('a', ['agents'])])).toMatchObject({
        outcome: 'succeeded',
        counts: { created: 0, updated: 1, moved: 0, refused: 0 },
      });
      expect((await page('notion/agents'))!).toMatchObject({ id: folder.id, name: 'A', body: 'body of a' });
      expect(await node('~path:agents')).toBeNull();
      expect(await node('a')).toMatchObject({ pageId: folder.id, stub: false });
      expect(await node('t')).toMatchObject({ parentSourceId: 'a' });
      expect(await unsettled()).toEqual([]);
    });

    it('reruns pages already in place reading no path, position or note, and only the node of each item folder', async () => {
      const { run, page, node, storage } = await pathSetup();
      const proto = Object.getPrototypeOf(storage) as Record<
        string,
        ((...args: never[]) => Promise<unknown>) | undefined
      >;
      const importersProto = Object.getPrototypeOf(storage.importers!) as Record<
        string,
        ((...args: never[]) => Promise<unknown>) | undefined
      >;
      if (!proto.applyPageWrites || !proto.getPagesByPaths || !importersProto.getNodesByPages) return;
      // The reads one run makes. getNodes starts each gather read: a rerun in place is one read, on a
      // store that runs one transaction at a time or one whose lock finds the pages as read.
      const counted = async (ops: KnowledgeImporterPageOp[]) => {
        const spies = Object.fromEntries(
          ['getPagesByPaths', 'getLastChildPositions', 'listNotesByPages'].map(name => [
            name,
            vi.spyOn(proto as Record<string, () => Promise<unknown>>, name),
          ]),
        );
        const byPage = vi.spyOn(
          importersProto as { getNodesByPages: (ids: string[]) => Promise<unknown> },
          'getNodesByPages',
        );
        const getNodes = vi.spyOn(importersProto as { getNodes: () => Promise<unknown> }, 'getNodes');
        try {
          const receipt = await run(ops);
          const record = await storage.importers!.getRun((receipt as { runId: string }).runId);
          expect(record?.counts).not.toHaveProperty('fallbacks');
          return {
            receipt,
            // Restoring a spy clears its calls: they are read first.
            reads: Object.fromEntries(Object.entries(spies).map(([name, spy]) => [name, spy.mock.calls.length])),
            byPage: byPage.mock.calls.flatMap(([ids]) => ids),
            getNodes: getNodes.mock.calls.length,
          };
        } finally {
          for (const spy of [...Object.values(spies), byPage, getNodes]) spy.mockRestore();
        }
      };
      // An item's folder, a folder the binding made two levels deep, and an item at depth 1.
      const ops = [
        at('a', ['agents']),
        at('t', ['agents', 'tools']),
        at('x', ['agents', 'tools', 'x']),
        at('d', ['docs']),
        at('leaf', ['guides', 'start', 'leaf']),
      ];
      expect(await run(ops)).toMatchObject({ outcome: 'succeeded', counts: { created: 7, refused: 0 } });
      const start = (await page('notion/guides/start'))!.id;
      const rerun = await counted(ops);
      expect(rerun.receipt).toMatchObject({
        outcome: 'succeeded',
        counts: { created: 0, updated: 0, unchanged: 5, moved: 0 },
      });
      expect(rerun.reads).toEqual({ getPagesByPaths: 0, getLastChildPositions: 0, listNotesByPages: 0 });
      expect(rerun.getNodes).toBe(1);
      // Only the folder the binding made, at each gather read: its holder is its child's parent
      // source. The other folders are items, whose nodes the gather read by source ID.
      expect(rerun.byPage).toEqual([start]);
      expect(await node('x')).toMatchObject({ parentSourceId: 't' });
      expect(await node('t')).toMatchObject({ parentSourceId: 'a' });
      expect(await node('leaf')).toMatchObject({ parentSourceId: '~path:guides/start' });
      expect(await node('d')).toMatchObject({ parentSourceId: null });

      // A page whose key changes under the same folder isn't in place: its new path is read, in the
      // same one pass. Moving it reads its notes, and notes are read again under the lock on every
      // store, so that pass is two reads everywhere.
      const renamed = await counted([...ops.slice(0, 2), at('x', ['agents', 'tools', 'x2']), ...ops.slice(3)]);
      expect(renamed.receipt).toMatchObject({ outcome: 'succeeded', counts: { moved: 1, refused: 0 } });
      expect(renamed.reads.listNotesByPages).toBeGreaterThan(0);
      expect(renamed.getNodes).toBe(2);
      expect((await page('notion/agents/tools/x2'))!.name).toBe('X');

      // A new item under the folder the binding made reads its paths, and the notes of each page a
      // path read finds, so it too reads twice. It lands batched in one pass.
      const added = await counted([...ops, at('next', ['guides', 'start', 'next'])]);
      expect(added.receipt).toMatchObject({ outcome: 'succeeded', counts: { created: 1, refused: 0 } });
      expect(added.reads.listNotesByPages).toBeGreaterThan(0);
      expect(added.getNodes).toBe(2);
      expect((await page('notion/guides/start/next'))!.parentId).toBe(start);
      expect(await node('next')).toMatchObject({ parentSourceId: '~path:guides/start' });
    });

    it('lands child and parent sent child first in one flush with no moves, and a second run changes nothing', async () => {
      const { run, page, node } = await pathSetup();
      const ops = [at('t', ['agents', 'tools']), at('a', ['agents'])];
      expect(await run(ops)).toMatchObject({ counts: { created: 2, updated: 1, moved: 0, refused: 0 } });
      const parent = (await page('notion/agents'))!;
      expect(parent).toMatchObject({ name: 'A', body: 'body of a' });
      expect((await page('notion/agents/tools'))!.parentId).toBe(parent.id);
      expect(await node('~path:agents')).toBeNull();
      expect(await run(ops)).toMatchObject({ counts: { created: 0, updated: 0, unchanged: 2, moved: 0 } });
    });

    it('keeps the folder page id, its children and its position when the item takes it over', async () => {
      const { run, page, storage, node } = await pathSetup();
      await run([at('first', ['first']), ...Array.from({ length: 10 }, (_, i) => at(`c${i}`, ['agents', `c${i}`]))]);
      await run([at('last', ['last'])]);
      const folder = (await page('notion/agents'))!;
      expect(await run([at('a', ['agents'])])).toMatchObject({ counts: { updated: 1, created: 0, moved: 0 } });
      const taken = (await page('notion/agents'))!;
      expect(taken).toMatchObject({ id: folder.id, position: folder.position, parentId: folder.parentId });
      const anchor = (await page('notion'))!;
      const order = (await storage.listChildPages({ parentId: anchor.id, read: 'all' })).pages.map(p => p.key);
      expect(order).toEqual(['first', 'agents', 'last']);
      const children = (await storage.listChildPages({ parentId: folder.id, read: 'all' })).pages;
      expect(children.map(p => p.key)).toEqual(Array.from({ length: 10 }, (_, i) => `c${i}`));
      for (let i = 0; i < 10; i++) expect(await node(`c${i}`)).toMatchObject({ parentSourceId: 'a' });
    });

    it('rolls a refused takeover back whole: folder node, child nodes and page stay as they were', async () => {
      const { run, page, node, knowledge } = await pathSetup();
      await run([at('c0', ['agents', 'c0']), at('c1', ['agents', 'c1'])]);
      const folder = (await page('notion/agents'))!;
      const proto = Object.getPrototypeOf(await knowledge.getStorage()) as {
        updatePage: (...args: unknown[]) => Promise<unknown>;
        applyPageWrites?: (...args: unknown[]) => Promise<unknown>;
      };
      // The page changed under the takeover: refused batched (then saved op by op) and op by op.
      const changed = () => Object.assign(new Error('changed while we waited'), { name: 'KnowledgeConflictError' });
      const spies = [vi.spyOn(proto, 'updatePage').mockRejectedValue(changed())];
      if (proto.applyPageWrites) {
        spies.push(vi.spyOn(proto as Required<typeof proto>, 'applyPageWrites').mockRejectedValue(changed()));
      }
      let receipt;
      try {
        receipt = await run([at('a', ['agents'])]);
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
      expect(receipt).toMatchObject({ outcome: 'succeeded', counts: { updated: 0, refused: 1 } });
      expect((await page('notion/agents'))!).toMatchObject({ id: folder.id, version: folder.version, name: 'agents' });
      expect(await node('~path:agents')).toMatchObject({ pageId: folder.id });
      expect(await node('a')).toBeNull();
      expect(await node('c0')).toMatchObject({ parentSourceId: '~path:agents' });
      expect(await node('c1')).toMatchObject({ parentSourceId: '~path:agents' });
    });

    it("takes over a person's page at exactly the path, key unchanged and its body kept in a note", async () => {
      const { run, page, storage, node } = await pathSetup();
      await run([at('x', ['x'])]);
      const anchor = (await page('notion'))!;
      const mine = await storage.createPage({
        parentId: anchor.id,
        key: 'guide',
        name: 'Guide',
        body: 'mine',
        provenance: person,
      });
      expect(await run([at('g', ['guide'])])).toMatchObject({ counts: { updated: 1, created: 0, refused: 0 } });
      expect((await page('notion/guide'))!).toMatchObject({ id: mine.id, key: 'guide', name: 'G', body: 'body of g' });
      const notes = (await storage.listNotes({ pageId: mine.id, read: 'all' })).notes;
      expect(notes.some(note => note.text.endsWith('mine'))).toBe(true);
      expect(await node('g')).toMatchObject({ pageId: mine.id, adopted: true });
    });

    it("leaves a person's page keyed Agents beside the path agents alone and makes its own sibling once", async () => {
      const { run, page, storage } = await pathSetup();
      await run([at('x', ['x'])]);
      const anchor = (await page('notion'))!;
      const mine = await storage.createPage({
        parentId: anchor.id,
        key: 'Agents',
        name: 'Agents',
        body: 'mine',
        provenance: person,
      });
      expect(await run([at('a', ['agents'])])).toMatchObject({ counts: { created: 1, updated: 0 } });
      expect((await page('notion/Agents'))!).toMatchObject({ id: mine.id, body: 'mine', version: mine.version });
      expect((await page('notion/agents'))!.id).not.toBe(mine.id);
      expect(await run([at('a', ['agents'])])).toMatchObject({ counts: { created: 0, updated: 0, unchanged: 1 } });
    });

    it("takes over another binding's item at the path, and that binding stops tracking it", async () => {
      const { run, page, node } = await pathSetup([
        { id: 'b1', target: 'docs:acme#notion' },
        { id: 'b2', target: 'docs:acme#notion' },
      ]);
      await run([upsert({ sourceId: 'guide' })], 'b2');
      const theirs = (await page('notion/guide'))!;
      expect(await run([at('g', ['guide'])])).toMatchObject({ counts: { updated: 1, refused: 0 } });
      expect((await page('notion/guide'))!).toMatchObject({ id: theirs.id, name: 'G' });
      expect(await node('guide', 'b2')).toBeNull();
      expect(await node('g')).toMatchObject({ pageId: theirs.id });
    });

    it("refuses a second source at one of its own items' paths occupied, in one flush or the next", async () => {
      const { run, page } = await pathSetup();
      const receipt = await run([at('a', ['x']), at('b', ['x'])]);
      expect(receipt).toMatchObject({
        counts: { created: 1, refused: 1 },
        refused: [{ sourceId: 'b', reason: 'occupied' }],
      });
      expect((await page('notion/x'))!.name).toBe('A');
      expect(await run([at('c', ['x'])])).toMatchObject({ refused: [{ sourceId: 'c', reason: 'occupied' }] });
      expect((await page('notion/x'))!.name).toBe('A');
    });

    it('treats a merged folder as missing: a new child gets a fresh folder, and the merged child stays under the keeper', async () => {
      const { run, page, storage, node } = await pathSetup();
      await run([at('p', ['p']), at('c1', ['p', 'c1'])]);
      const [scope] = await storage.getScopesByAddress(['docs:acme']);
      const keeper = await storage.createPage({
        parentId: scope!.id,
        key: 'offsite',
        name: 'Offsite',
        body: 'kept',
        provenance: person,
      });
      const source = (await page('notion/p'))!;
      await storage.mergePages({
        sourceId: source.id,
        sourceVersion: source.version,
        targetId: keeper.id,
        provenance: person,
      });
      const c1 = (await page('offsite/c1'))!;

      expect(await run([at('c1', ['p', 'c1'], { body: 'new' }), at('c2', ['p', 'c2'])])).toMatchObject({
        counts: { updated: 1, created: 2, moved: 0, refused: 0 },
      });
      expect(await storage.getPage({ id: c1.id, read: 'all' })).toMatchObject({ parentId: keeper.id, body: 'new' });
      const fresh = (await page('notion/p'))!;
      expect(fresh.id).not.toBe(source.id);
      expect(await node('~path:p')).toMatchObject({ pageId: fresh.id });
      expect((await page('notion/p/c2'))!.parentId).toBe(fresh.id);
    });

    it('moves an item whose path changes to the new path with its new key, children along, and keeps the emptied folder', async () => {
      const { run, page, node } = await pathSetup();
      await run([at('t', ['agents', 'tools']), at('k', ['agents', 'tools', 'kit'])]);
      const tools = (await page('notion/agents/tools'))!;
      const folder = (await page('notion/agents'))!;
      expect(await run([at('t', ['toolbox'])])).toMatchObject({ counts: { moved: 1, created: 0, refused: 0 } });
      expect((await page('notion/toolbox'))!).toMatchObject({ id: tools.id, key: 'toolbox' });
      expect((await page('notion/toolbox/kit'))!.parentId).toBe(tools.id);
      expect(await page('notion/agents/tools')).toBeNull();
      expect((await page('notion/agents'))!).toMatchObject({ id: folder.id, body: '' });
      expect(await node('~path:agents')).toMatchObject({ pageId: folder.id });
      expect(await node('t')).toMatchObject({ parentSourceId: null, unsettled: false });
      expect(await run([at('t', ['toolbox'])])).toMatchObject({ counts: { unchanged: 1, moved: 0 } });

      expect(await run([at('a', ['agents'])])).toMatchObject({ counts: { updated: 1, created: 0 } });
      expect((await page('notion/agents'))!.id).toBe(folder.id);
      expect(await node('~path:agents')).toBeNull();
    });

    it('re-keys an item in place when only the last segment changes, and rewrites links into it', async () => {
      const { run, page } = await pathSetup();
      await run([at('g', ['guide']), at('l', ['links'], { links: [{ sourceId: 'g' }] })]);
      const guide = (await page('notion/guide'))!;
      expect(await run([at('g', ['handbook'])])).toMatchObject({ counts: { moved: 1, refused: 0 } });
      expect((await page('notion/handbook'))!).toMatchObject({ id: guide.id, parentId: guide.parentId });
      expect((await page('notion/links'))!.body).toContain('notion/handbook');
    });

    it("refuses a path change into the item's own subtree invalid, and rolls back a folder it made on the way", async () => {
      const { run, page, node } = await pathSetup();
      await run([at('a', ['a'])]);
      const a = (await page('notion/a'))!;
      expect(await run([at('a', ['a', 'b'])])).toMatchObject({ refused: [{ sourceId: 'a', reason: 'invalid' }] });
      expect(await run([at('a', ['a', 'b', 'c'])])).toMatchObject({
        counts: { created: 0 },
        refused: [{ sourceId: 'a', reason: 'invalid' }],
      });
      expect(await page('notion/a/b')).toBeNull();
      expect(await node('~path:a/b')).toBeNull();
      expect((await page('notion/a'))!).toMatchObject({ id: a.id, version: a.version });
    });

    it('refuses two items that swap paths in one flush occupied and leaves both where they were', async () => {
      const { run, page } = await pathSetup();
      await run([at('x', ['x']), at('y', ['y'])]);
      const x = (await page('notion/x'))!;
      const y = (await page('notion/y'))!;
      expect(await run([at('x', ['y']), at('y', ['x'])])).toMatchObject({
        counts: { moved: 0, refused: 2 },
        refused: [
          { sourceId: 'x', reason: 'occupied' },
          { sourceId: 'y', reason: 'occupied' },
        ],
      });
      expect((await page('notion/x'))!.id).toBe(x.id);
      expect((await page('notion/y'))!.id).toBe(y.id);
    });

    it("refuses an item moving onto a person's page occupied", async () => {
      const { run, page, storage } = await pathSetup();
      await run([at('x', ['x'])]);
      const anchor = (await page('notion'))!;
      await storage.createPage({ parentId: anchor.id, key: 'mine', name: 'Mine', body: 'mine', provenance: person });
      expect(await run([at('x', ['mine'])])).toMatchObject({ refused: [{ sourceId: 'x', reason: 'occupied' }] });
      expect((await page('notion/mine'))!.body).toBe('mine');
      expect(await page('notion/x')).not.toBeNull();
    });

    it('remakes a folder a person deleted when the next item needs its path', async () => {
      const { run, page, node, knowledge } = await pathSetup();
      await run([at('t', ['agents', 't'])]);
      await run([at('t', ['t'])]);
      const folder = (await page('notion/agents'))!;
      await knowledge.removePage({ scope: 'docs:acme', path: 'notion/agents' });
      expect(await run([at('u', ['agents', 'u'])])).toMatchObject({ counts: { created: 2, refused: 0 } });
      const remade = (await page('notion/agents'))!;
      expect(remade.id).not.toBe(folder.id);
      expect(await node('~path:agents')).toMatchObject({ pageId: remade.id });
    });

    it('keeps folders when an item under them is removed, and stubs a removed item that has children', async () => {
      const { run, page, node } = await pathSetup();
      await run([at('a', ['docs', 'a']), at('c', ['docs', 'a', 'c']), at('l', ['docs', 'l'])]);
      await run([{ op: 'remove', sourceId: 'l' }]);
      expect(await page('notion/docs/l')).toBeNull();
      expect(await node('~path:docs')).not.toBeNull();
      expect(await run([{ op: 'remove', sourceId: 'a' }])).toMatchObject({ counts: { stubbed: 1 } });
      expect(await page('notion/docs/a')).not.toBeNull();
      expect(await page('notion/docs')).not.toBeNull();
    });

    it("moves an item from under a person's page to the top of the target: no parent node either way", async () => {
      const { run, page, storage, node } = await pathSetup();
      await run([at('seed', ['seed'])]);
      const anchor = (await page('notion'))!;
      const guide = await storage.createPage({
        parentId: anchor.id,
        key: 'guide',
        name: 'Guide',
        body: '',
        provenance: person,
      });
      await run([at('x', ['guide', 'x'])]);
      expect((await page('notion/guide/x'))!.parentId).toBe(guide.id);
      // Under a page no node of this binding holds, the item's parent node is null, as at the anchor.
      expect(await node('x')).toMatchObject({ parentSourceId: null });
      // Sent again in place under the person's page, it stays put and still has no parent node.
      expect(await run([at('x', ['guide', 'x'])])).toMatchObject({
        counts: { created: 0, updated: 0, unchanged: 1, moved: 0, refused: 0 },
      });
      expect((await page('notion/guide/x'))!.parentId).toBe(guide.id);
      expect(await node('x')).toMatchObject({ parentSourceId: null });
      expect(await run([at('x', ['x'])])).toMatchObject({ counts: { moved: 1, refused: 0 } });
      expect((await page('notion/x'))!.parentId).toBe(anchor.id);
      expect(await page('notion/guide/x')).toBeNull();
    });

    it("takes the placement a declare switches to over the upsert's, keeping the upsert's body", async () => {
      const { run, page } = await pathSetup();
      expect(
        await run([
          upsert({ sourceId: 'p' }),
          upsert({ sourceId: 'x', parent: 'p', body: 'x body' }),
          { op: 'declare', item: { sourceId: 'x', title: 'X', path: ['guide', 'x'] } },
          at('y', ['y'], { body: 'y body' }),
          { op: 'declare', item: { sourceId: 'y', title: 'Y', parent: 'p' } },
        ]),
      ).toMatchObject({ counts: { refused: 0 } });
      expect((await page('notion/guide/x'))!).toMatchObject({ body: expect.stringContaining('x body') });
      expect((await page('notion/p/y'))!).toMatchObject({ body: expect.stringContaining('y body') });
    });

    it('refuses a path with a blank segment and still saves the rest of the flush', async () => {
      const { run, page } = await pathSetup();
      expect(await run([at('x', [' ', 'x']), at('y', ['docs', '\t']), at('z', ['z'])])).toMatchObject({
        counts: { created: 1, refused: 2 },
        refused: [expect.objectContaining({ sourceId: 'x' }), expect.objectContaining({ sourceId: 'y' })],
      });
      expect(await page('notion/z')).not.toBeNull();
    });

    it('promotes an item onto its own folder: it keeps its id, takes the folder siblings, and the folder goes', async () => {
      const { run, page, node, storage } = await pathSetup();
      await run([at('x', ['docs', 'x']), at('y', ['docs', 'y'])]);
      const x = (await page('notion/docs/x'))!;
      const folder = (await page('notion/docs'))!;
      expect(await run([at('x', ['docs']), at('z', ['z'])])).toMatchObject({
        counts: { created: 1, moved: 1, refused: 0 },
      });
      expect((await page('notion/docs'))!.id).toBe(x.id);
      expect((await page('notion/docs/y'))!.parentId).toBe(x.id);
      expect(await page('notion/z')).not.toBeNull();
      expect(await node('y')).toMatchObject({ parentSourceId: 'x' });
      expect(await node('~path:docs')).toBeNull();
      expect(await storage.getPage({ id: folder.id, read: 'all' })).toMatchObject({ deletedAt: expect.anything() });
    });

    it('promotes an item from deeper inside its folder: the subfolder that held it moves under it', async () => {
      const { run, page, storage } = await pathSetup();
      await run([at('x', ['docs', 'sub', 'x']), at('y', ['docs', 'y'])]);
      const x = (await page('notion/docs/sub/x'))!;
      const sub = (await page('notion/docs/sub'))!;
      const folder = (await page('notion/docs'))!;
      expect(await run([at('x', ['docs']), at('z', ['z'])])).toMatchObject({
        outcome: 'succeeded',
        counts: { created: 1, moved: 1, refused: 0 },
      });
      expect((await page('notion/docs'))!.id).toBe(x.id);
      expect((await page('notion/docs/sub'))!).toMatchObject({ id: sub.id, parentId: x.id });
      expect((await page('notion/docs/y'))!.parentId).toBe(x.id);
      expect(await page('notion/z')).not.toBeNull();
      expect(await storage.getPage({ id: folder.id, read: 'all' })).toMatchObject({ deletedAt: expect.anything() });
    });

    describe('a page a person moved out of the target', () => {
      async function movedOut() {
        const ctx = await pathSetup();
        await ctx.run([at('a', ['agents']), at('x', ['x'])]);
        const [scope] = await ctx.storage.getScopesByAddress(['docs:acme']);
        await ctx.storage.createPage({ parentId: scope!.id, key: 'away', name: 'Away', body: '', provenance: person });
        const mine = (await ctx.page('notion/agents'))!;
        await ctx.knowledge.movePage({ scope: 'docs:acme', path: 'notion/agents', parent: 'away' });
        return { ...ctx, scope: scope!, mine };
      }

      it('is updated where the person put it, and new children of its path get a fresh folder', async () => {
        const { run, page, mine } = await movedOut();
        expect(await run([at('a', ['agents'], { body: 'new' }), at('c', ['agents', 'c'])])).toMatchObject({
          counts: { updated: 1, created: 2, moved: 0, refused: 0 },
        });
        expect((await page('away/agents'))!).toMatchObject({ id: mine.id, body: 'new' });
        const folder = (await page('notion/agents'))!;
        expect(folder.id).not.toBe(mine.id);
        expect((await page('notion/agents/c'))!.parentId).toBe(folder.id);
      });

      it('moves to its path when the person puts it back inside the target and the path is free', async () => {
        const { run, page, knowledge, mine } = await movedOut();
        await knowledge.movePage({ scope: 'docs:acme', path: 'away/agents', parent: 'notion/x' });
        expect(await run([at('a', ['agents'])])).toMatchObject({ counts: { moved: 1, refused: 0 } });
        expect((await page('notion/agents'))!.id).toBe(mine.id);
      });

      it('absorbs the folder made while it was away: one page at the path, children kept, folder gone', async () => {
        const { run, page, node, storage, knowledge, mine } = await movedOut();
        await run([at('c', ['agents', 'c']), at('d', ['agents', 'd'])]);
        const folder = (await page('notion/agents'))!;
        await storage.updatePage({
          id: folder.id,
          expectedVersion: folder.version,
          body: 'dana wrote this',
          provenance: person,
        });
        await knowledge.movePage({ scope: 'docs:acme', path: 'away/agents', parent: 'notion/x' });
        expect(await run([at('a', ['agents'])])).toMatchObject({ counts: { moved: 1, refused: 0 } });
        const at_ = (await page('notion/agents'))!;
        expect(at_.id).toBe(mine.id);
        expect((await storage.listChildPages({ parentId: mine.id, read: 'all' })).pages.map(p => p.key)).toEqual([
          'c',
          'd',
        ]);
        expect(await node('c')).toMatchObject({ parentSourceId: 'a' });
        expect(await node('d')).toMatchObject({ parentSourceId: 'a' });
        expect(await node('~path:agents')).toBeNull();
        expect(await storage.getPage({ id: folder.id, read: 'all' })).toMatchObject({ deletedAt: expect.anything() });
        const notes = (await storage.listNotes({ pageId: mine.id, read: 'all' })).notes;
        expect(notes.some(note => note.text.endsWith('dana wrote this'))).toBe(true);
        // The folder's body is a person's: removing every item gives it back instead of deleting the page.
        await run([
          { op: 'remove', sourceId: 'c' },
          { op: 'remove', sourceId: 'd' },
          { op: 'remove', sourceId: 'a' },
        ]);
        expect((await page('notion/agents'))!).toMatchObject({ id: mine.id, body: 'dana wrote this' });
        expect(await node('a')).toMatchObject({ stub: true, adopted: true });
      });

      it("refuses occupied rather than replace the body an adopted page keeps with the folder's body", async () => {
        const { run, page, storage, knowledge } = await pathSetup();
        await run([at('x', ['x'])]);
        const anchor = (await page('notion'))!;
        const [scope] = await storage.getScopesByAddress(['docs:acme']);
        await storage.createPage({ parentId: scope!.id, key: 'away', name: 'Away', body: '', provenance: person });
        const mine = await storage.createPage({
          parentId: anchor.id,
          key: 'agents',
          name: 'Agents',
          body: 'mine',
          provenance: person,
        });
        await run([at('a', ['agents'])]);
        await knowledge.movePage({ scope: 'docs:acme', path: 'notion/agents', parent: 'away' });
        await run([at('c', ['agents', 'c'])]);
        const folder = (await page('notion/agents'))!;
        await storage.updatePage({
          id: folder.id,
          expectedVersion: folder.version,
          body: 'folder text',
          provenance: person,
        });
        await knowledge.movePage({ scope: 'docs:acme', path: 'away/agents', parent: 'notion/x' });
        expect(await run([at('a', ['agents'])])).toMatchObject({ refused: [{ sourceId: 'a', reason: 'occupied' }] });
        expect((await page('notion/agents'))!).toMatchObject({ id: folder.id, body: 'folder text' });
        const notes = (await storage.listNotes({ pageId: mine.id, read: 'all' })).notes;
        expect(notes.some(note => note.text.endsWith('mine'))).toBe(true);
      });

      it('refuses occupied and changes nothing when someone left a note on the folder made while it was away', async () => {
        const { run, page, node, storage, knowledge, mine, scope } = await movedOut();
        await run([at('c', ['agents', 'c'])]);
        const folder = (await page('notion/agents'))!;
        await storage.addNote({
          pageId: folder.id,
          text: 'keep this',
          stampScopeIds: [scope.id],
          mentions: [],
          provenance: person,
        });
        await knowledge.movePage({ scope: 'docs:acme', path: 'away/agents', parent: 'notion/x' });
        expect(await run([at('a', ['agents'])])).toMatchObject({ refused: [{ sourceId: 'a', reason: 'occupied' }] });
        expect((await page('notion/x/agents'))!.id).toBe(mine.id);
        expect((await page('notion/agents'))!.id).toBe(folder.id);
        expect((await page('notion/agents/c'))!.parentId).toBe(folder.id);
        expect(await node('c')).toMatchObject({ parentSourceId: '~path:agents' });
        expect((await storage.listNotes({ pageId: folder.id, read: 'all' })).notes).toHaveLength(1);
      });
    });
  });

  describe('items whose page someone merged into another page', () => {
    const person = { author: 'agent:dana' };

    /** Imports p1 (with child c1), then merges p1's page into a person's page, as a person or agent would. */
    async function mergedSetup() {
      const ctx = setup();
      await ctx.run([upsert({ sourceId: 'p1' }), upsert({ sourceId: 'c1', parent: 'p1' })]);
      const storage = await ctx.knowledge.getStorage();
      const [scope] = await storage.getScopesByAddress(['docs:acme']);
      const keeper = await storage.createPage({
        parentId: scope!.id,
        key: 'offsite',
        name: 'Offsite',
        body: 'kept',
        provenance: person,
      });
      const source = (await ctx.page('notion/p1'))!;
      await storage.mergePages({
        sourceId: source.id,
        sourceVersion: source.version,
        targetId: keeper.id,
        provenance: person,
      });
      const reread = async (id: string) => storage.getPage({ id, read: 'all' });
      return { ...ctx, storage, keeper: (await reread(keeper.id))!, source, reread };
    }

    it('skips a later upsert of the merged item and counts it merged, leaving both pages as they were', async () => {
      const { run, keeper, source, reread } = await mergedSetup();
      const receipt = await run([upsert({ sourceId: 'p1', body: 'changed at the source' })]);
      expect(receipt).toMatchObject({
        outcome: 'succeeded',
        counts: { merged: 1, updated: 0, created: 0, refused: 0 },
      });
      expect(await reread(keeper.id)).toMatchObject({ body: keeper.body, version: keeper.version });
      expect(await reread(source.id)).toMatchObject({ mergedInto: keeper.id });
    });

    it('does nothing when the source removes the merged item, and still counts its next upsert merged', async () => {
      const { run, keeper, reread } = await mergedSetup();
      expect(await run([{ op: 'remove', sourceId: 'p1' }])).toMatchObject({
        outcome: 'succeeded',
        counts: { removed: 0, stubbed: 0, refused: 0 },
      });
      expect(await reread(keeper.id)).toMatchObject({ body: keeper.body, version: keeper.version });
      expect(await run([upsert({ sourceId: 'p1' })])).toMatchObject({ counts: { merged: 1, created: 0, refused: 0 } });
    });

    it("keeps updating a merged item's child where the merge put it, under the page it was merged into", async () => {
      const { run, page, keeper, reread, storage } = await mergedSetup();
      const child = (await page('offsite/c1'))!;
      expect(child).not.toBeNull();
      const receipt = await run([upsert({ sourceId: 'c1', parent: 'p1', body: 'new child body' })]);
      expect(receipt).toMatchObject({ outcome: 'succeeded', counts: { updated: 1, moved: 0, refused: 0 } });
      expect(await reread(child.id)).toMatchObject({ parentId: keeper.id, body: 'new child body' });
      // Nothing waits on a parent that will never come back.
      expect((await storage.importers!.listNodes('b1', { unsettled: true })).items).toEqual([]);
    });

    it("leaves a merged item's child under the keeper when both pages are this binding's", async () => {
      const { run, knowledge, page } = setup();
      await run([upsert({ sourceId: 'p1' }), upsert({ sourceId: 'k1' }), upsert({ sourceId: 'c1', parent: 'p1' })]);
      const storage = await knowledge.getStorage();
      const source = (await page('notion/p1'))!;
      const keeper = (await page('notion/k1'))!;
      await storage.mergePages({
        sourceId: source.id,
        sourceVersion: source.version,
        targetId: keeper.id,
        provenance: person,
      });
      const child = (await page('notion/k1/c1'))!;
      expect(child).not.toBeNull();
      const receipt = await run([upsert({ sourceId: 'c1', parent: 'p1', body: 'new child body' })]);
      expect(receipt).toMatchObject({ outcome: 'succeeded', counts: { updated: 1, moved: 0, refused: 0 } });
      expect(await storage.getPage({ id: child.id, read: 'all' })).toMatchObject({
        parentId: keeper.id,
        body: 'new child body',
      });
      expect((await storage.importers!.listNodes('b1', { unsettled: true })).items).toEqual([]);
    });

    it('stops a child under the folder waiting for a parent that was merged away', async () => {
      const { run, storage, page } = await mergedSetup();
      // c2 waits for its link target zz too, so a settle slice visits it.
      await run([upsert({ sourceId: 'c2', parent: 'p1', links: [{ sourceId: 'zz', rel: 'see' }] })]);
      await run([upsert({ sourceId: 'zz' })]);
      expect((await page('notion/c2'))?.body).toContain('[[docs:acme#notion/zz]]');
      expect((await storage.importers!.listNodes('b1', { unsettled: true })).items).toEqual([]);
    });

    it('writes a new child of a merged item under the target, as if its parent were missing', async () => {
      const { run, page, storage } = await mergedSetup();
      const receipt = await run([upsert({ sourceId: 'c2', parent: 'p1' })]);
      expect(receipt).toMatchObject({ outcome: 'succeeded', counts: { created: 1, refused: 0 } });
      expect(await page('notion/c2')).not.toBeNull();
      expect((await storage.importers!.listNodes('b1', { unsettled: true })).items).toEqual([]);
    });

    it('saves children of a merged item as settled when they have nothing to wait for, before any settle slice runs', async () => {
      const { knowledge, storage } = await mergedSetup();
      const host = knowledge.importers!.host;
      const started = await host.startRun('b1');
      if (started.status !== 'started') throw new Error('not started');
      type Saved = { sourceId: string; unsettled: boolean };
      const proto = Object.getPrototypeOf(storage.importers!) as {
        saveNode: (node: Saved) => Promise<void>;
        writeNodes?: (input: { saves: Saved[] }) => Promise<void>;
      };
      // A store with writeNodes saves a batched flush's nodes in one call; one without, one by one.
      const saved: Saved[] = [];
      const saveNode = vi.spyOn(proto, 'saveNode');
      const writeNodes = proto.writeNodes ? vi.spyOn(proto, 'writeNodes' as 'saveNode') : null;
      // Each node's first save is its item write; the flush's settle slice can only save it after that.
      try {
        await flushOnce(host, started.runId, started.generation, 1, [
          upsert({ sourceId: 'c1', parent: 'p1', body: 'existing child' }),
          upsert({ sourceId: 'c2', parent: 'p1' }),
          upsert({ sourceId: 'c3', parent: 'p1', links: [{ sourceId: 'zz', rel: 'see' }] }),
        ]);
        const calls = [
          ...saveNode.mock.invocationCallOrder.map((order, i) => ({ order, saves: [saveNode.mock.calls[i]![0]] })),
          ...(writeNodes?.mock.invocationCallOrder.map((order, i) => ({
            order,
            saves: (writeNodes.mock.calls[i]![0] as unknown as { saves: Saved[] }).saves,
          })) ?? []),
        ].sort((a, b) => a.order - b.order);
        for (const call of calls) saved.push(...call.saves);
        const firstSave = (sourceId: string) => saved.find(node => node.sourceId === sourceId);
        expect(firstSave('c1')).toMatchObject({ unsettled: false });
        expect(firstSave('c2')).toMatchObject({ unsettled: false });
        // A link that doesn't resolve yet still waits for a settle slice.
        expect(firstSave('c3')).toMatchObject({ unsettled: true });
      } finally {
        saveNode.mockRestore();
        writeNodes?.mockRestore();
      }
    });

    it('settles a node that was waiting when its page was merged, without refusing it', async () => {
      const { run, storage, keeper, reread } = await mergedSetup();
      // Both were waiting for a settle slice when p1's page was merged: p1 itself, and its child c1.
      for (const sourceId of ['p1', 'c1']) {
        await storage.importers!.saveNode({ ...(await storage.importers!.getNode('b1', sourceId))!, unsettled: true });
      }
      const receipt = await run([]);
      expect(receipt).toMatchObject({ outcome: 'succeeded', counts: { refused: 0 } });
      expect((await storage.importers!.listNodes('b1', { unsettled: true })).items).toEqual([]);
      expect(await reread(keeper.id)).toMatchObject({ body: keeper.body, version: keeper.version });
    });
  });

  describe('sequence pages', () => {
    type Op = KnowledgeImporterOp;
    function sequenceSetup(
      propertySchemas?: KnowledgeConfig['propertySchemas'],
      importerSchemas?: KnowledgeConfig['propertySchemas'],
    ) {
      let ops: Op[] = [];
      class Feed extends KnowledgeImporter({
        id: 'feed',
        label: 'Feed',
        ...(importerSchemas ? { propertySchemas: importerSchemas } : {}),
      }) {
        async import(ctx: KnowledgeImporterContext<Record<string, never>, never>) {
          for (const op of ops) {
            if (op.op === 'upsert') await ctx.items.upsert(op.item);
            else if (op.op === 'declare') await ctx.items.declare(op.item);
            else if (op.op === 'remove') await ctx.items.remove(op.sourceId);
            else if (op.op === 'sequenceItem') await ctx.items.sequenceItem(op.sequence, op.sequenceItem);
            else await ctx.items.removeSequenceItem(op.sequence, op.externalId);
          }
        }
      }
      const knowledge = new Knowledge({
        scopes: { 'docs:$orgId': {} },
        storage: fixture.storage,
        importers: [new Feed({ id: 'b1', target: 'docs:acme#feed' })],
        ...(propertySchemas ? { propertySchemas } : {}),
      });
      const run = async (next: Op[]) => {
        ops = next;
        return knowledge.importers!.run('b1');
      };
      const sequencePage = async (path: string) => {
        const storage = await knowledge.getStorage();
        const [scope] = await storage.getScopesByAddress(['docs:acme']);
        const page = await storage.getPageByPath({ scopeId: scope!.id, path: path.split('/'), read: 'all' });
        const sequence = page ? await storage.sequences!.getSequence({ pageId: page.id }) : null;
        const items = page
          ? (
              await storage.sequences!.listItems({
                sequenceId: page.id,
                read: 'all',
                order: 'asc',
                limit: 100,
                includeDeleted: true,
              })
            ).items
          : [];
        return { page, sequence, items };
      };
      return { knowledge, run, sequencePage };
    }
    const channel = (sequence: KnowledgeImportItem['sequence'] = {}): Op => ({
      op: 'upsert',
      item: { sourceId: 'general', title: 'General', body: '', sequence },
    });
    const message = (externalId: string, extra: Partial<KnowledgeImportSequenceItem> = {}): Op => ({
      op: 'sequenceItem',
      sequence: 'general',
      sequenceItem: {
        externalId,
        occurredAt: `2026-11-29T10:00:0${externalId.length % 10}.000Z`,
        body: `message ${externalId}`,
        ...extra,
      },
    });

    it('preserves or refuses NUL sequence text in a mixed flush and keeps valid siblings', async () => {
      const { run, sequencePage } = sequenceSetup();
      const receipt = await run([
        channel(),
        message('before', { body: 'before' }),
        message('bad', { body: 'a\u0000b' }),
        message('after', { body: 'after' }),
      ]);
      if (!('outcome' in receipt)) throw new Error(`run did not finish: ${receipt.status}`);
      const preserved = (receipt.refused ?? []).length === 0;
      expect(receipt).toMatchObject({
        counts: { items: { created: preserved ? 3 : 2, refused: preserved ? 0 : 1 } },
        refused: preserved ? [] : [expect.objectContaining({ reason: 'invalid' })],
      });
      const { items } = await sequencePage('feed/general');
      expect(items.map(item => [item.externalId, item.body]).sort()).toEqual([
        ['after', 'after'],
        ...(preserved ? [['bad', 'a\u0000b']] : []),
        ['before', 'before'],
      ]);
    });

    it('rolls back a mixed sequence batch when default-mode validation refuses an item', async () => {
      const { knowledge, run, sequencePage } = sequenceSetup();
      await run([channel()]);
      const { page } = await sequencePage('feed/general');
      const storage = await knowledge.getStorage();
      const valid = (externalId: string) => ({
        externalId,
        body: externalId,
        occurredAt: new Date('2026-11-29T10:00:00Z'),
        writtenBy: 'feed',
        resolvedSchema: null,
      });
      await expect(
        storage.sequences!.upsertItems({
          sequenceId: page!.id,
          items: [valid('before'), { ...valid('bad'), title: 'x'.repeat(301) }, valid('after')],
        }),
      ).rejects.toMatchObject({ name: 'KnowledgeSequenceItemInvalidError', field: 'title' });
      expect((await sequencePage('feed/general')).items).toEqual([]);
    });

    it('advertises sequences over a store that has sequence storage', async () => {
      const { knowledge } = sequenceSetup();
      expect(await knowledge.importers!.host.startRun('b1')).toMatchObject({
        status: 'started',
        capabilities: { contract: 2, sequences: true },
      });
    });

    it('marks a declared page a sequence and writes its items in the same flush', async () => {
      const { run, sequencePage } = sequenceSetup();
      const receipt = await run([
        message('m1', { occurredAt: '2026-11-29T10:00:01.000Z' }),
        channel({ orderBy: 'timeline' }),
        message('m2', { occurredAt: '2026-11-29T10:00:02.000Z' }),
      ]);
      expect(receipt).toMatchObject({
        outcome: 'succeeded',
        counts: { created: 1, refused: 0, items: { created: 2, updated: 0, unchanged: 0, removed: 0, refused: 0 } },
      });
      const { sequence, items } = await sequencePage('feed/general');
      expect(sequence).toMatchObject({ orderBy: 'timeline' });
      expect(items.map(i => [i.externalId, i.body])).toEqual([
        ['m1', 'message m1'],
        ['m2', 'message m2'],
      ]);
    });

    it('counts a resent item unchanged, an edit updated and a deletion removed', async () => {
      const { run, sequencePage } = sequenceSetup();
      await run([channel(), message('m1'), message('m2')]);
      const receipt = await run([
        channel(),
        message('m1'),
        message('m2', { body: 'edited', editedAt: '2026-11-29T11:00:00.000Z' }),
        { op: 'removeSequenceItem', sequence: 'general', externalId: 'm1' },
      ]);
      expect(receipt).toMatchObject({
        counts: { items: { created: 0, updated: 1, unchanged: 1, removed: 1, refused: 0 } },
      });
      const { items } = await sequencePage('feed/general');
      expect(items.map(i => [i.externalId, i.deletedAt ? 'deleted' : (i.body ?? null)])).toEqual([
        ['m1', 'deleted'],
        ['m2', 'edited'],
      ]);
    });

    it('applies an upsert before a removal of the same item in one flush, so it ends deleted', async () => {
      const { run, sequencePage } = sequenceSetup();
      const receipt = await run([
        channel(),
        { op: 'removeSequenceItem', sequence: 'general', externalId: 'm1' },
        message('m1'),
      ]);
      expect(receipt).toMatchObject({ counts: { items: { created: 1, removed: 1, refused: 0 } } });
      const { items } = await sequencePage('feed/general');
      expect(items.map(i => [i.externalId, !!i.deletedAt])).toEqual([['m1', true]]);
    });

    it('refuses bad items one by one and commits the rest of the flush', async () => {
      const { run, sequencePage } = sequenceSetup();
      const receipt = await run([
        channel(),
        message('m1'),
        message('agent:mine'),
        message('page:01ABC'),
        message('m2', { title: 'two\nlines' }),
        {
          op: 'sequenceItem',
          sequence: 'nowhere',
          sequenceItem: { externalId: 'x', occurredAt: '2026-11-29T10:00:00Z', body: 'x' },
        },
        { op: 'upsert', item: { sourceId: 'plain', title: 'Plain', body: '' } },
        {
          op: 'sequenceItem',
          sequence: 'plain',
          sequenceItem: { externalId: 'y', occurredAt: '2026-11-29T10:00:00Z', body: 'y' },
        },
      ]);
      expect(receipt).toMatchObject({ counts: { created: 2, items: { created: 1, refused: 5 } } });
      const { items } = await sequencePage('feed/general');
      expect(items.map(i => i.externalId)).toEqual(['m1']);
      expect((await sequencePage('feed/plain')).sequence).toBeNull();
    });

    it('refuses a declaration naming a schema Knowledge does not have, on a live page', async () => {
      const { run, sequencePage } = sequenceSetup();
      const receipt = await run([channel({ orderBy: 'timeline', itemSchema: 'nope' })]);
      expect(receipt).toMatchObject({ counts: { refused: 1 }, refused: [{ sourceId: 'general', reason: 'invalid' }] });
      expect((await sequencePage('feed/general')).page).not.toBeNull();
      expect((await sequencePage('feed/general')).sequence).toBeNull();
    });

    describe('with property schemas in config', () => {
      const slack: NonNullable<KnowledgeConfig['propertySchemas']>[string] = {
        propertiesSchema: { type: 'object', properties: { channel: { type: 'string' } } },
        types: {
          deploy: {
            label: 'Deploy',
            propertiesSchema: { type: 'object', properties: { env: { type: 'string' } }, required: ['env'] },
          },
        },
      };
      const deploy = (externalId: string, properties: Record<string, unknown>) =>
        message(externalId, { type: 'deploy', properties });

      it('names the schema on the sequence and checks each item against it, refusing only a mismatch', async () => {
        const { run, sequencePage } = sequenceSetup({ slack });
        const receipt = await run([
          channel({ orderBy: 'timeline', itemSchema: 'slack' }),
          deploy('m1', { env: 'prod' }),
          deploy('m2', {}),
          message('m3', { properties: { channel: 'general' } }),
          message('m4', { type: 'chat', properties: { anything: [1, 2] } }),
        ]);
        expect(receipt).toMatchObject({
          outcome: 'succeeded',
          counts: { items: { created: 3, refused: 1 } },
          refused: [{ sourceId: 'general', externalId: 'm2', reason: 'invalid' }],
        });
        const { sequence, items } = await sequencePage('feed/general');
        expect(sequence).toMatchObject({ orderBy: 'timeline', itemSchema: 'slack' });
        expect(items.map(i => i.externalId)).toEqual(['m1', 'm3', 'm4']);
      });

      it('refuses item upserts as schema-missing once config drops the schema, and still removes', async () => {
        await sequenceSetup({ slack }).run([
          channel({ orderBy: 'timeline', itemSchema: 'slack' }),
          deploy('m1', { env: 'prod' }),
        ]);
        const { run, sequencePage } = sequenceSetup();
        const receipt = await run([
          deploy('m2', { env: 'prod' }),
          message('m3'),
          { op: 'removeSequenceItem', sequence: 'general', externalId: 'm1' },
        ]);
        expect(receipt).toMatchObject({
          outcome: 'succeeded',
          counts: { items: { created: 0, removed: 1, refused: 2 } },
          refused: [
            { sourceId: 'general', externalId: 'm2', reason: 'schema-missing' },
            { sourceId: 'general', externalId: 'm3', reason: 'schema-missing' },
          ],
        });
        const { sequence, items } = await sequencePage('feed/general');
        expect(sequence).toMatchObject({ itemSchema: 'slack' });
        expect(items.map(i => [i.externalId, !!i.deletedAt])).toEqual([['m1', true]]);
      });

      it('keeps a refused declaration across a path refusal and a plain page update', async () => {
        const { knowledge, run } = sequenceSetup();
        await run([channel({ itemSchema: 'gone' })]);
        const before = await knowledge.importers!.refusals('b1');
        expect(before.items).toMatchObject([{ sourceId: 'general', field: 'sequence' }]);
        const item = { sourceId: 'general', title: 'General', body: 'edited' };
        const storage = await knowledge.getStorage();
        const path = Array.from(
          { length: storage.knowledgeLimits?.pageDepth ?? MAX_KNOWLEDGE_PAGE_DEPTH },
          (_, i) => `p${i}`,
        );
        const retry = await run([{ op: 'upsert', item: { ...item, path } }]);
        expect(retry).toMatchObject({ outcome: 'succeeded', counts: { refused: 1 } });
        expect(await run([{ op: 'upsert', item }])).toMatchObject({
          outcome: 'succeeded',
          counts: { refused: 0, updated: 1 },
        });
        expect((await knowledge.importers!.refusals('b1')).items).toMatchObject([
          {
            sourceId: 'general',
            field: 'sequence',
            firstRefusedAt: before.items[0]!.firstRefusedAt,
            runId: retry.runId,
          },
        ]);
      });

      it('isolates refusal timestamps from callers', async () => {
        const { knowledge, run } = sequenceSetup();
        await run([channel({ itemSchema: 'gone' })]);
        const [row] = (await knowledge.importers!.refusals('b1')).items;
        const original = structuredClone(row!);
        row!.firstRefusedAt.setTime(0);
        row!.refusedAt.setTime(1);
        expect((await knowledge.importers!.refusals('b1')).items).toEqual([original]);
      });

      it('clears a refused declaration when the source removes the page', async () => {
        const { knowledge, run } = sequenceSetup();
        await run([channel({ itemSchema: 'gone' })]);
        expect((await knowledge.importers!.refusals('b1')).items).toMatchObject([
          { sourceId: 'general', field: 'sequence' },
        ]);
        expect(await run([{ op: 'remove', sourceId: 'general' }])).toMatchObject({
          outcome: 'succeeded',
          counts: { removed: 1 },
        });
        expect((await knowledge.importers!.refusals('b1')).items).toEqual([]);
      });

      it('keeps a repeated declaration refusal when the page and its corrected item land together', async () => {
        const { knowledge, run } = sequenceSetup({ slack });
        await run([channel({ orderBy: 'timeline', itemSchema: 'slack' })]);
        const invalid = channel({ orderBy: 'timeline', itemSchema: 'gone' });
        await run([invalid, deploy('m1', {})]);
        const before = await knowledge.importers!.refusals('b1');
        expect(before.items).toMatchObject([{ field: 'sequence' }, { externalId: 'm1' }]);
        const retry = await run([invalid, deploy('m1', { env: 'prod' })]);
        expect(retry).toMatchObject({ outcome: 'succeeded', counts: { refused: 1, items: { created: 1 } } });
        expect((await knowledge.importers!.refusals('b1')).items).toMatchObject([
          {
            sourceId: 'general',
            externalId: null,
            field: 'sequence',
            runId: retry.runId,
            firstRefusedAt: before.items[0]!.firstRefusedAt,
          },
        ]);
      });

      it('keeps the earlier schema when a later declaration names an unknown one', async () => {
        const { run, sequencePage } = sequenceSetup({ slack });
        await run([channel({ orderBy: 'timeline', itemSchema: 'slack' })]);
        const receipt = await run([channel({ orderBy: 'timeline', itemSchema: 'gone' }), deploy('m1', {})]);
        expect(receipt).toMatchObject({
          counts: { refused: 2, items: { created: 0, refused: 1 } },
          refused: [
            { sourceId: 'general', reason: 'invalid' },
            { sourceId: 'general', externalId: 'm1', reason: 'invalid' },
          ],
        });
        expect((await sequencePage('feed/general')).sequence).toMatchObject({ itemSchema: 'slack' });
      });
    });

    describe('with property schemas the importer declares', () => {
      const slack: NonNullable<KnowledgeConfig['propertySchemas']>[string] = {
        types: {
          deploy: {
            label: 'Deploy',
            propertiesSchema: { type: 'object', properties: { env: { type: 'string' } }, required: ['env'] },
          },
        },
      };
      const deploy = (externalId: string, properties: Record<string, unknown>) =>
        message(externalId, { type: 'deploy', properties });

      it('stores the schema as <importer id>/<name> and checks items against it, with no config schema', async () => {
        const { run, sequencePage } = sequenceSetup(undefined, { slack });
        const receipt = await run([
          channel({ orderBy: 'timeline', itemSchema: 'slack' }),
          deploy('m1', { env: 'prod' }),
          deploy('m2', {}),
        ]);
        expect(receipt).toMatchObject({
          outcome: 'succeeded',
          counts: { items: { created: 1, refused: 1 } },
          refused: [{ sourceId: 'general', externalId: 'm2', reason: 'invalid' }],
        });
        const { sequence, items } = await sequencePage('feed/general');
        expect(sequence).toMatchObject({ orderBy: 'timeline', itemSchema: 'feed/slack' });
        expect(items.map(i => i.externalId)).toEqual(['m1']);
      });

      it("keeps a config schema of the same name apart from the importer's own", async () => {
        const loose: NonNullable<KnowledgeConfig['propertySchemas']>[string] = { description: 'free-form' };
        const { knowledge, run, sequencePage } = sequenceSetup({ slack: loose }, { slack });
        const receipt = await run([channel({ orderBy: 'timeline', itemSchema: 'slack' }), deploy('m1', {})]);
        expect(receipt).toMatchObject({ refused: [{ sourceId: 'general', externalId: 'm1', reason: 'invalid' }] });
        expect((await sequencePage('feed/general')).sequence).toMatchObject({ itemSchema: 'feed/slack' });
        expect(await knowledge.itemSchema('slack')).toMatchObject({ resolved: loose, schemaMissing: false });
      });

      it('saves the schema to the store, so a Knowledge without the importer resolves it', async () => {
        const { run } = sequenceSetup(undefined, { slack });
        await run([channel({ orderBy: 'timeline', itemSchema: 'slack' }), deploy('m1', { env: 'prod' })]);
        const fresh = new Knowledge({ scopes: { 'docs:$orgId': {} }, storage: fixture.storage });
        expect(await fresh.itemSchema('feed/slack')).toMatchObject({ resolved: slack, schemaMissing: false });
        expect(await (await fresh.getStorage()).getSchemas()).toEqual({ 'feed/slack': slack });
      });

      it('saves a safe change and refuses the run on one stored items may no longer meet', async () => {
        await sequenceSetup(undefined, { slack }).run([channel({ orderBy: 'timeline', itemSchema: 'slack' })]);
        const widened = { ...slack, types: { ...slack.types, rollback: { label: 'Rollback' } } };
        const { knowledge } = sequenceSetup(undefined, { slack: widened });
        await knowledge.importers!.run('b1');
        const storage = await knowledge.getStorage();
        expect((await storage.getSchemas())['feed/slack']).toEqual(widened);

        const retyped: NonNullable<KnowledgeConfig['propertySchemas']>[string] = {
          types: {
            ...widened.types,
            deploy: { label: 'Deploy', propertiesSchema: { type: 'object', properties: { env: { type: 'number' } } } },
          },
        };
        await expect(sequenceSetup(undefined, { slack: retyped }).run([])).rejects.toThrow(
          /propertySchemas\.feed\/slack\.types\.deploy/,
        );
        expect((await storage.getSchemas())['feed/slack']).toEqual(widened);
      });

      describe.each([
        ['without a revision', {}],
        ['with a strict revision', { strict: true, revision: 'r1' }],
      ] as const)('an optional field added to an existing type, %s', (_, flags) => {
        type Schema = NonNullable<KnowledgeConfig['propertySchemas']>[string];
        const schemaWith = (added: Record<string, { type: 'string' | 'number' }>): Schema => ({
          ...flags,
          types: {
            deploy: {
              label: 'Deploy',
              propertiesSchema: {
                type: 'object',
                properties: { env: { type: 'string' }, ...added },
                required: ['env'],
              },
            },
          },
        });
        const before = schemaWith({});
        const after = schemaWith({ region: { type: 'string' } });
        const page = (properties: Record<string, unknown>, body = 'Release notes'): Op => ({
          op: 'upsert',
          item: { sourceId: 'release', title: 'Release', body, schema: 'feed/slack', type: 'deploy', properties },
        });
        const start = channel({ orderBy: 'timeline', itemSchema: 'slack' });
        const storedDeploy = async (knowledge: Knowledge) => {
          const saved = (await (await knowledge.getStorage()).getSchemas())['feed/slack'] as Schema;
          return saved.types!.deploy!.propertiesSchema;
        };

        it('saves the field on the next run, and keeps earlier items and pages', async () => {
          await sequenceSetup(undefined, { slack: before }).run([
            start,
            deploy('m1', { env: 'prod' }),
            page({ env: 'prod' }),
          ]);
          const { knowledge, run, sequencePage } = sequenceSetup(undefined, { slack: after });
          const receipt = await run([start, deploy('m2', { env: 'prod', region: 'eu' })]);
          expect(receipt).toMatchObject({ outcome: 'succeeded', counts: { items: { created: 1, refused: 0 } } });
          expect((await sequencePage('feed/general')).items.map(i => i.properties)).toEqual([
            { env: 'prod' },
            { env: 'prod', region: 'eu' },
          ]);

          const release = (await sequencePage('feed/release')).page!;
          expect(release).toMatchObject({ properties: { env: 'prod' } });
          const edited = await knowledge.upsertPage({
            scope: 'docs:acme',
            path: 'feed/release',
            name: 'Release',
            body: 'Edited by hand',
            expected: { id: release.id, version: release.version },
            author: 'ana',
          });
          expect(edited.page).toMatchObject({ body: 'Edited by hand', properties: { env: 'prod' } });
          const sent = await run([page({ env: 'prod', region: 'eu' }, 'New notes')]);
          expect(sent).toMatchObject({ outcome: 'succeeded', refused: [] });
          expect((await sequencePage('feed/release')).page).toMatchObject({
            properties: { env: 'prod', region: 'eu' },
          });
        });

        it('keeps the field when an older version of the importer runs again', async () => {
          await sequenceSetup(undefined, { slack: before }).run([start, deploy('m1', { env: 'prod' })]);
          await sequenceSetup(undefined, { slack: after }).run([start, deploy('m2', { env: 'prod', region: 'eu' })]);
          const older = sequenceSetup(undefined, { slack: before });
          expect(await older.run([start, deploy('m3', { env: 'prod' })])).toMatchObject({
            outcome: 'succeeded',
            refused: [],
          });
          expect(await storedDeploy(older.knowledge)).toEqual(after.types!.deploy!.propertiesSchema);
          const newer = sequenceSetup(undefined, { slack: after });
          expect(await newer.run([start, deploy('m4', { env: 'prod', region: 'us' })])).toMatchObject({
            outcome: 'succeeded',
            refused: [],
          });
          expect((await newer.sequencePage('feed/general')).items).toHaveLength(4);
        });

        it('keeps both fields when two versions save different ones at once', async () => {
          const { knowledge, run } = sequenceSetup(undefined, { slack: before });
          await run([]);
          const storage = await knowledge.getStorage();
          await Promise.all(
            [after, schemaWith({ attempt: { type: 'number' } })].map(slack =>
              storage.saveImporterSchemas({ importer: 'feed', propertySchemas: { slack } }),
            ),
          );
          expect((await storedDeploy(knowledge))!.properties).toEqual({
            env: { type: 'string' },
            region: { type: 'string' },
            attempt: { type: 'number' },
          });
        });
      });

      it('refuses only the item whose undeclared value does not fit a field added later', async () => {
        const withRegion: typeof slack = {
          types: {
            deploy: {
              label: 'Deploy',
              propertiesSchema: {
                type: 'object',
                properties: { env: { type: 'string' }, region: { type: 'string' } },
                required: ['env'],
              },
            },
          },
        };
        const start = channel({ orderBy: 'timeline', itemSchema: 'slack' });
        await sequenceSetup(undefined, { slack }).run([start, deploy('m1', { env: 'prod', region: 7 })]);
        const { knowledge, run, sequencePage } = sequenceSetup(undefined, { slack: withRegion });
        const receipt = await run([
          start,
          deploy('m1', { env: 'staging', region: 7 }),
          deploy('m2', { env: 'prod', region: 'eu' }),
        ]);
        expect(receipt).toMatchObject({
          outcome: 'succeeded',
          counts: { items: { created: 1, refused: 1 } },
          refused: [{ sourceId: 'general', externalId: 'm1', reason: 'invalid' }],
        });
        const importers = (await knowledge.getStorage()).importers!;
        expect((await importers.listRefusals!('b1')).items).toMatchObject([
          { externalId: 'm1', field: 'properties.region' },
        ]);
        expect((await sequencePage('feed/general')).items[0]).toMatchObject({ properties: { env: 'prod', region: 7 } });
        expect(await run([deploy('m1', { env: 'staging', region: 'eu' })])).toMatchObject({ refused: [] });
        expect((await sequencePage('feed/general')).items[0]).toMatchObject({
          properties: { env: 'staging', region: 'eu' },
        });
      });

      it('keeps omitted stored types when an older importer registers again', async () => {
        const widened = { ...slack, types: { ...slack.types, rollback: { label: 'Rollback' } } };
        const { knowledge, run } = sequenceSetup(undefined, { slack: widened });
        await run([]);
        await sequenceSetup(undefined, { slack }).run([]);
        const storage = await knowledge.getStorage();
        expect((await storage.getSchemas())['feed/slack']).toEqual(widened);
        expect(await storage.saveImporterSchemas({ importer: 'feed', propertySchemas: { slack } })).toEqual({
          saved: [],
        });
      });

      it('keeps all stored types when the older declaration omits the types map', async () => {
        const { knowledge, run } = sequenceSetup(undefined, { slack });
        await run([]);
        await sequenceSetup(undefined, { slack: {} }).run([]);
        expect((await (await knowledge.getStorage()).getSchemas())['feed/slack']).toEqual(slack);
      });

      it('refuses a declaration whose kept stored types would pass the type limit, saving nothing', async () => {
        const types = (names: string[]) => Object.fromEntries(names.map(name => [name, { label: name }]));
        const storedNames = Array.from({ length: 49 }, (_, index) => `type${index}`);
        const full = { ...slack, types: { ...slack.types, ...types(storedNames) } };
        const { knowledge, run } = sequenceSetup(undefined, { slack: full });
        await run([]);
        const replaced = { ...slack, types: { ...slack.types, ...types([...storedNames.slice(1), 'replacement']) } };
        await expect(sequenceSetup(undefined, { slack: replaced }).run([])).rejects.toThrow(
          /propertySchemas\.feed\/slack\.types/,
        );
        const storage = await knowledge.getStorage();
        expect((await storage.getSchemas())['feed/slack']).toEqual(full);
        await expect(
          storage.saveImporterSchemas({ importer: 'feed', propertySchemas: { slack: replaced } }),
        ).rejects.toThrow(/propertySchemas\.feed\/slack\.types/);
        expect((await storage.getSchemas())['feed/slack']).toEqual(full);
      });

      it('refuses incompatible declared types even when another stored type is omitted', async () => {
        const widened = { ...slack, types: { ...slack.types, rollback: { label: 'Rollback' } } };
        const { knowledge, run } = sequenceSetup(undefined, { slack: widened });
        await run([]);
        const incompatible: NonNullable<KnowledgeConfig['propertySchemas']>[string] = {
          types: { deploy: { propertiesSchema: { type: 'object', properties: { env: { type: 'number' } } } } },
        };
        await expect(sequenceSetup(undefined, { slack: incompatible }).run([])).rejects.toThrow(
          /propertySchemas\.feed\/slack\.types\.deploy/,
        );
        expect((await (await knowledge.getStorage()).getSchemas())['feed/slack']).toEqual(widened);
      });

      it('does not write a compatible identical re-declaration', async () => {
        const { knowledge, run } = sequenceSetup(undefined, { slack });
        await run([]);
        const storage = await knowledge.getStorage();
        expect(await storage.saveImporterSchemas({ importer: 'feed', propertySchemas: { slack } })).toEqual({
          saved: [],
        });
        await sequenceSetup(undefined, { slack }).run([]);
        expect((await storage.getSchemas())['feed/slack']).toEqual(slack);
      });

      it('refuses an importer-qualified name in Knowledge config: only importers save those', () => {
        expect(
          () =>
            new Knowledge({
              scopes: { 'docs:$orgId': {} },
              storage: fixture.storage,
              propertySchemas: { 'feed/slack': slack },
            }),
        ).toThrow(/propertySchemas\.feed\/slack/);
      });
    });

    it('refuses a declaration that changes a sequence order, and keeps the sequence as it was', async () => {
      const { run, sequencePage } = sequenceSetup();
      await run([channel({ orderBy: 'timeline' })]);
      const receipt = await run([channel({ orderBy: 'position' }), message('m1')]);
      expect(receipt).toMatchObject({ counts: { refused: 1, items: { created: 1 } } });
      expect((await sequencePage('feed/general')).sequence).toMatchObject({ orderBy: 'timeline' });
    });

    it('declares the sequence from the upsert that wins for a page, not an earlier one in the flush', async () => {
      const { run, sequencePage } = sequenceSetup();
      const receipt = await run([channel({ orderBy: 'position' }), channel({ orderBy: 'timeline' }), message('m1')]);
      expect(receipt).toMatchObject({ counts: { created: 1, refused: 0, items: { created: 1, refused: 0 } } });
      expect((await sequencePage('feed/general')).sequence).toMatchObject({ orderBy: 'timeline' });
    });

    it('skips the declaration of a page someone merged away, as the page sink skips its upsert', async () => {
      const { knowledge, run, sequencePage } = sequenceSetup();
      await run([channel({ orderBy: 'timeline' })]);
      const storage = await knowledge.getStorage();
      const [scope] = await storage.getScopesByAddress(['docs:acme']);
      const provenance = { author: 'agent:dana' };
      const keeper = await storage.createPage({
        parentId: scope!.id,
        key: 'kept',
        name: 'Kept',
        body: 'kept',
        provenance,
      });
      const { page: source } = await sequencePage('feed/general');
      await storage.mergePages({
        sourceId: source!.id,
        sourceVersion: source!.version,
        targetId: keeper.id,
        provenance,
      });

      const receipt = await run([channel({ orderBy: 'timeline' })]);
      expect(receipt).toMatchObject({ outcome: 'succeeded', counts: { merged: 1, refused: 0 }, refused: [] });
      // A declaration the store would refuse is skipped the same way, not refused.
      const invalid = await run([channel({ orderBy: 'timeline', itemSchema: 'nope' })]);
      expect(invalid).toMatchObject({ outcome: 'succeeded', counts: { merged: 1, refused: 0 }, refused: [] });
    });

    it.each([
      ['sequenceItem', 'merged'],
      ['removeSequenceItem', 'merged'],
      ['sequenceItem', 'deleted'],
      ['removeSequenceItem', 'deleted'],
    ] as const)('refuses %s on a %s sequence without rolling back a valid sibling write', async (op, state) => {
      const { knowledge, run, sequencePage } = sequenceSetup();
      await run([channel(), message('m1')]);
      const storage = await knowledge.getStorage();
      const { page: source } = await sequencePage('feed/general');
      const keeper = await storage.createPage({
        parentId: source!.parentId!,
        key: 'keeper',
        name: 'Keeper',
        body: 'kept',
        provenance: { author: 'agent:dana' },
      });
      if (state === 'merged') {
        await storage.mergePages({
          sourceId: source!.id,
          sourceVersion: source!.version,
          targetId: keeper.id,
          provenance: { author: 'agent:dana' },
        });
      } else {
        await storage.deletePage({ id: source!.id, expectedVersion: source!.version, deletedBy: 'agent:dana' });
      }
      const receipt = await run([
        { op: 'upsert', item: { sourceId: 'sibling', title: 'Sibling', body: 'must commit' } },
        op === 'sequenceItem' ? message('m1') : { op, sequence: 'general', externalId: 'm1' },
      ]);
      expect(receipt).toMatchObject({
        outcome: 'succeeded',
        counts: { created: 1, items: { created: 0, updated: 0, removed: 0, refused: 1 } },
        refused: [{ sourceId: 'general', externalId: 'm1', reason: 'invalid' }],
      });
      expect((await sequencePage('feed/sibling')).page).toMatchObject({ body: 'must commit' });
    });

    it('does not count a sequence write timeout after the settle pass against settling', async () => {
      const { knowledge, run } = sequenceSetup();
      // The first run makes the binding folder, so the next flush runs a settle pass before its items.
      await run([channel()]);
      const storage = await knowledge.getStorage();
      const proto = Object.getPrototypeOf(storage.sequences!) as NonNullable<typeof storage.sequences>;
      let writes = 0;
      const spy = vi.spyOn(proto, 'upsertItems').mockImplementation(() => {
        writes++;
        throw Object.assign(new Error('deadline'), { name: 'KnowledgeTransactionDeadlineError' });
      });
      const host = knowledge.importers!.host;
      const started = await host.startRun('b1');
      if (started.status === 'skipped') throw new Error('skipped');
      try {
        await expect(
          flushOnce(host, started.runId, started.generation, 1, [channel(), message('m1')]),
        ).rejects.toThrow();
      } finally {
        spy.mockRestore();
      }
      expect(writes).toBe(1);
      expect((await storage.importers!.getState('b1'))['mastra:settle:timeouts'] ?? '').toBe('');
    });

    it('replays a committed sequence flush to its stored receipt without writing again', async () => {
      const { knowledge, sequencePage } = sequenceSetup();
      const host = knowledge.importers!.host;
      const started = await host.startRun('b1');
      if (started.status === 'skipped') throw new Error('skipped');
      const ops = [channel(), message('m1')];
      const first = await flushOnce(host, started.runId, started.generation, 1, ops);
      expect(first.items).toEqual({ created: 1, updated: 0, unchanged: 0, removed: 0, refused: 0 });
      expect(await flushOnce(host, started.runId, started.generation, 1, ops)).toEqual(first);
      expect((await sequencePage('feed/general')).items).toHaveLength(1);
    });
  });

  describe('importer host conformance (local host)', () => {
    // Each case gets the fresh store from beforeEach; the suite's own cleanup runs in afterEach.
    for (const c of importerHostConformance(async () => ({
      host: setup().knowledge.importers!.host,
      bindingId: 'b1',
    }))) {
      it(c.name, c.run);
    }
  });

  describe('importer host conformance (local host over a store without sequence storage)', () => {
    const noSequences = () => {
      // The same store with its Knowledge sequence domain hidden, as on an adapter that has none.
      const hide = <T extends object>(target: T, hidden: PropertyKey, wrap?: (value: any) => any): T =>
        new Proxy(target, {
          get: (t, key) => {
            if (key === hidden) return wrap ? (...args: any[]) => wrap((t as any)[key](...args)) : undefined;
            const value = Reflect.get(t, key);
            return typeof value === 'function' ? value.bind(t) : value;
          },
        });
      const storage = hide(fixture.storage, 'getStore', async (store: Promise<object | undefined>) => {
        const domain = await store;
        return domain && hide(domain, 'sequences');
      });
      const host = createKnowledgeImporterHost(new Knowledge({ scopes: { 'docs:$orgId': {} }, storage }), {
        bindings: [{ id: 'b1', importer: 'notes', target: 'docs:acme#notion', settings: {}, credentials: {} }],
      });
      return { host, bindingId: 'b1' };
    };
    it('advertises no sequences', async () => {
      expect(await noSequences().host.startRun('b1')).toMatchObject({ capabilities: { sequences: false } });
    });
    for (const c of importerHostConformance(async () => noSequences())) {
      it(c.name, c.run);
    }
  });

  describe('importer host conformance (strict-lease service host)', () => {
    for (const c of importerHostConformance(async () => ({
      host: createKnowledgeImporterHost(new Knowledge({ scopes: { 'docs:$orgId': {} }, storage: fixture.storage }), {
        leaseMs: 90_000,
        bindings: [{ id: 'b1', importer: 'notes', target: 'docs:acme#notion', settings: {}, credentials: {} }],
      }),
      bindingId: 'b1',
    }))) {
      it(c.name, c.run);
    }
  });

  describe('refusal list', () => {
    const slack: import('@mastra/core/storage').KnowledgePropertySchema = {
      types: {
        deploy: {
          label: 'Deploy',
          propertiesSchema: { type: 'object', properties: { env: { type: 'string' } }, required: ['env'] },
        },
      },
    };
    const refusalSetup = (withReplay = true) => {
      /** Items the source still holds badly; the rest it now sends with `env`. */
      const broken = new Set<string>();
      let ids: string[] = [];
      const write = async (ctx: KnowledgeImporterContext<Record<string, never>, never>, externalId: string) =>
        ctx.items.sequenceItem('general', {
          externalId,
          occurredAt: '2026-11-29T10:00:00.000Z',
          body: `secret body ${externalId}`,
          type: 'deploy',
          properties: broken.has(externalId) ? {} : { env: 'prod' },
        });
      class Feed extends KnowledgeImporter({ id: 'feed', label: 'Feed', propertySchemas: { slack } }) {
        async import(ctx: KnowledgeImporterContext<Record<string, never>, never>) {
          await ctx.items.upsert({
            sourceId: 'general',
            title: 'General',
            body: '',
            sequence: { orderBy: 'timeline', itemSchema: 'slack' },
          });
          for (const id of ids) await write(ctx, id);
          await ctx.state.set('seen', String(ids.length));
          await ctx.state.set('cursor', `after-${ids.length}`);
        }
      }
      class ReplayFeed extends Feed {
        replayed: { sourceId: string; externalId?: string }[][] = [];
        async replay(
          ctx: KnowledgeImporterContext<Record<string, never>, never>,
          records: { sourceId: string; externalId?: string }[],
        ) {
          this.replayed.push(records);
          await expect(ctx.state.set('cursor', 'moved by replay')).rejects.toThrow(/replay/);
          for (const record of records) await write(ctx, record.externalId!);
          await expect(ctx.state.set('seen', 'moved by replay')).rejects.toThrow(/replay/);
          ctx.reportBacklog();
        }
      }
      const importer = withReplay
        ? new ReplayFeed({ id: 'b1', target: 'docs:acme#feed' })
        : new Feed({ id: 'b1', target: 'docs:acme#feed' });
      const knowledge = new Knowledge({
        scopes: { 'docs:$orgId': {} },
        storage: fixture.storage,
        importers: [importer],
      });
      const importers = knowledge.importers!;
      const all = async (options: Record<string, unknown> = {}) => {
        const items: KnowledgeImporterRefusalRecord[] = [];
        let after: string | undefined;
        do {
          const page = await importers.refusals('b1', { ...options, limit: 40, ...(after ? { after } : {}) });
          expect(page.items.length).toBeLessThanOrEqual(40);
          items.push(...page.items);
          after = page.next ?? undefined;
        } while (after);
        return items;
      };
      return {
        knowledge,
        replayed: importer instanceof ReplayFeed ? importer.replayed : [],
        importers,
        broken,
        all,
        setIds: (next: string[]) => (ids = next),
      };
    };
    const names = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `m${String(from + i).padStart(3, '0')}`);

    it('keeps every refused record of a run past the receipt sample, without item content, a page at a time', async () => {
      const { importers, broken, all, setIds } = refusalSetup();
      const bad = names(150);
      for (const id of bad) broken.add(id);
      setIds([...bad, ...names(5, 900)]);
      const receipt = await importers.run('b1');
      expect(receipt).toMatchObject({ outcome: 'succeeded', counts: { items: { created: 5, refused: 150 } } });
      if (!('outcome' in receipt)) throw new Error('Expected a completed run');
      expect(receipt.refused).toHaveLength(100);

      const listed = await all();
      expect(listed.map(r => r.externalId).sort()).toEqual(bad);
      for (const row of listed) {
        expect(row).toEqual({
          bindingId: 'b1',
          importer: 'feed',
          runId: receipt.runId,
          sourceId: 'general',
          externalId: row.externalId,
          reason: 'invalid',
          field: 'properties.env',
          firstRefusedAt: expect.any(Date),
          refusedAt: expect.any(Date),
        });
        expect(JSON.stringify(row)).not.toContain('secret body');
      }
      expect(await all({ runId: 'another-run' })).toEqual([]);
      expect(await all({ reason: 'invalid', runId: receipt.runId })).toHaveLength(150);
    });

    it('replays selected refusals without moving the cursor, clearing the ones that land', async () => {
      const { knowledge, replayed, importers, broken, all, setIds } = refusalSetup();
      const bad = names(150);
      for (const id of bad) broken.add(id);
      setIds(bad);
      const first = await importers.run('b1');
      expect(first).toMatchObject({ counts: { items: { refused: 150 } } });
      const before = await all();
      const firstSeen = new Map(before.map(r => [r.externalId, r.firstRefusedAt.getTime()]));

      // The source fixed 60 of the records; replay 80, of which 20 are still broken.
      for (const id of bad.slice(0, 60)) broken.delete(id);
      const selected = before.slice(0, 80).map(r => ({ sourceId: r.sourceId, externalId: r.externalId! }));
      const replay = await importers.run('b1', { replay: selected });
      expect(replay).toMatchObject({
        outcome: 'succeeded',
        backlog: false,
        chain: false,
        counts: { items: { created: 60, refused: 20 } },
      });
      expect(replayed).toEqual([selected]);

      const after = await all();
      expect(after.map(r => r.externalId).sort()).toEqual(bad.slice(60));
      for (const row of after.filter(r => bad.slice(60, 80).includes(r.externalId ?? ''))) {
        expect(row.runId).toBe(replay.runId);
        expect(row.firstRefusedAt.getTime()).toBe(firstSeen.get(row.externalId));
      }
      const storage = await knowledge.getStorage();
      expect(await storage.importers!.getState('b1')).toMatchObject({ cursor: 'after-150', seen: '150' });
    });

    it('clears a refusal when a normal run lands the record', async () => {
      const { importers, broken, all, setIds } = refusalSetup();
      broken.add('m001');
      setIds(['m001', 'm002']);
      await importers.run('b1');
      expect((await all()).map(r => r.externalId)).toEqual(['m001']);
      broken.clear();
      await importers.run('b1');
      expect(await all()).toEqual([]);
    });

    it('refuses a malformed replay selection before a run starts', async () => {
      const { knowledge, importers } = refusalSetup();
      for (const replay of [
        [],
        [{ sourceId: '' }],
        [{ sourceId: 'general', externalId: '' }],
        Array.from({ length: 501 }, (_, i) => ({ sourceId: 'general', externalId: `m${i}` })),
      ])
        await expect(importers.run('b1', { replay })).rejects.toThrow(/replay/);
      const storage = await knowledge.getStorage();
      expect(await storage.importers!.listRuns('b1')).toHaveLength(0);
    });

    it('keeps a refused declaration through a plain page update until replay applies the declaration', async () => {
      const page = { sourceId: 'general', title: 'General', body: '' };
      let plain = false;
      class Feed extends KnowledgeImporter({ id: 'feed', label: 'Feed' }) {
        async import(ctx: KnowledgeImporterContext<Record<string, never>, never>) {
          await ctx.items.upsert(plain ? { ...page, body: 'updated' } : { ...page, sequence: { itemSchema: 'nope' } });
        }
        async replay(ctx: KnowledgeImporterContext<Record<string, never>, never>) {
          await ctx.items.upsert({ ...page, sequence: {} });
        }
      }
      const knowledge = new Knowledge({
        scopes: { 'docs:$orgId': {} },
        storage: fixture.storage,
        importers: [new Feed({ id: 'b1', target: 'docs:acme#feed' })],
      });
      const importers = knowledge.importers!;
      await importers.run('b1');
      const original = await importers.refusals('b1');
      expect(original.items).toMatchObject([{ sourceId: 'general', externalId: null }]);
      plain = true;
      expect(await importers.run('b1')).toMatchObject({ counts: { updated: 1 } });
      const listed = await importers.refusals('b1');
      expect(listed.items).toEqual(original.items);
      expect(await importers.run('b1', { replay: listed.items })).toMatchObject({ outcome: 'succeeded', refused: [] });
      expect((await importers.refusals('b1')).items).toEqual([]);
    });

    it('lists a refused sequence declaration once, ahead of its refused items, across page boundaries', async () => {
      class Feed extends KnowledgeImporter({ id: 'feed', label: 'Feed' }) {
        async import(ctx: KnowledgeImporterContext<Record<string, never>, never>) {
          // The page lands; its sequence declaration names a schema nobody has.
          await ctx.items.upsert({ sourceId: 'general', title: 'General', body: '', sequence: { itemSchema: 'nope' } });
          for (const id of names(3)) await ctx.items.sequenceItem('general', { externalId: id, body: id });
        }
      }
      const knowledge = new Knowledge({
        scopes: { 'docs:$orgId': {} },
        storage: fixture.storage,
        importers: [new Feed({ id: 'b1', target: 'docs:acme#feed' })],
      });
      const importers = knowledge.importers!;
      await importers.run('b1');
      const keys: string[] = [];
      let after: string | undefined;
      do {
        const page = await importers.refusals('b1', { limit: 2, ...(after ? { after } : {}) });
        keys.push(...page.items.map(r => `${r.sourceId}/${r.externalId ?? ''}:${r.field ?? ''}`));
        after = page.next ?? undefined;
      } while (after);
      expect(keys).toEqual(['general/:sequence', 'general/m000:', 'general/m001:', 'general/m002:']);
    });

    it("drops a binding's refusals when the binding is retired, and keeps other bindings' rows", async () => {
      const { knowledge, importers, broken, all, setIds } = refusalSetup();
      broken.add('m001');
      setIds(['m001']);
      await importers.run('b1');
      expect(await all()).toHaveLength(1);
      const storage = await knowledge.getStorage();
      await storage.importers!.retireBinding('b1');
      expect((await storage.importers!.listRefusals!('b1', {})).items).toEqual([]);
    });

    describe.each([
      ['a NUL character', '\u0000'],
      ['half of a surrogate pair', '\ud800'],
    ])('text holding %s', (_, odd) => {
      const text = `a${odd}b`;
      /** Runs an importer that sends whatever `send` says at the time. */
      const feed = () => {
        let send: (ctx: KnowledgeImporterContext<Record<string, never>, never>) => Promise<void> = async () => {};
        class Feed extends KnowledgeImporter({ id: 'feed', label: 'Feed' }) {
          import(ctx: KnowledgeImporterContext<Record<string, never>, never>) {
            return send(ctx);
          }
        }
        const knowledge = new Knowledge({
          scopes: { 'docs:$orgId': {} },
          storage: fixture.storage,
          importers: [new Feed({ id: 'b1', target: 'docs:acme#feed' })],
        });
        return {
          knowledge,
          run: async (next: typeof send) => {
            send = next;
            return knowledge.importers!.run('b1');
          },
          refusals: async () =>
            (await knowledge.importers!.refusals('b1', {})).items.map(r => [
              r.sourceId,
              r.externalId,
              r.reason,
              r.field,
            ]),
        };
      };
      /** Every store loses half a pair when it saves text; only some can't save a NUL. */
      const refusesText = async (knowledge: Knowledge) =>
        odd !== '\u0000' || (await knowledge.getStorage()).getCapabilities().cannotSaveNulText === true;

      it('refuses only the pages the store cannot hold, names the field, and saves them once it is gone', async () => {
        const { knowledge, run, refusals } = feed();
        const fields = {
          title: (value: string) => ({ title: value }),
          description: (value: string) => ({ description: value }),
          body: (value: string) => ({ body: value }),
          key: (value: string) => ({ key: `key-${value}` }),
          path: (value: string) => ({ path: ['folder', value] }),
          parent: (value: string) => ({ parent: value }),
          fallbackParent: (value: string) => ({ fallbackParent: value }),
          links: (value: string) => ({ links: [{ sourceId: value }] }),
          aliases: (value: string) => ({ aliases: [value] }),
          fingerprint: (value: string) => ({ fingerprint: value }),
        };
        const send = (value: string) => async (ctx: KnowledgeImporterContext<Record<string, never>, never>) => {
          await ctx.items.upsert({ sourceId: 'good', title: 'Good', body: 'g' });
          await ctx.items.upsert({ sourceId: 'ab', title: 'Target', body: 't' });
          for (const [field, bad] of Object.entries(fields)) {
            await ctx.items.upsert({ sourceId: field, title: field, body: 'x', ...bad(value) });
          }
        };
        const refuses = await refusesText(knowledge);
        const first = await run(send(text));
        expect(first).toMatchObject({ outcome: 'succeeded' });
        if (refuses) {
          expect(first).toMatchObject({ counts: { created: 2, refused: Object.keys(fields).length } });
          expect(await refusals()).toEqual(
            Object.keys(fields)
              .sort()
              .map(field => [field, null, 'invalid', field]),
          );
        }
        expect(await run(send('ab'))).toMatchObject({ outcome: 'succeeded', counts: { refused: 0 } });
        expect(await refusals()).toEqual([]);
        const storage = await knowledge.getStorage();
        for (const field of Object.keys(fields)) {
          const node = await storage.importers!.getNode('b1', field);
          expect(node?.pageId).toBeTruthy();
          expect((await storage.getPage({ id: node!.pageId!, read: 'all' }))?.deletedAt).toBeUndefined();
        }
      });

      it('keeps the last good version of a page whose new version the store cannot hold', async () => {
        const { knowledge, run } = feed();
        const send = (body: string) => (ctx: KnowledgeImporterContext<Record<string, never>, never>) =>
          ctx.items.upsert({ sourceId: 'page', title: 'Page', body });
        await run(send('first'));
        const receipt = await run(send(text));
        expect(receipt).toMatchObject({ outcome: 'succeeded' });
        if (!(await refusesText(knowledge))) return;
        const storage = await knowledge.getStorage();
        const node = await storage.importers!.getNode('b1', 'page');
        expect(await storage.getPage({ id: node!.pageId!, read: 'all' })).toMatchObject({ body: 'first' });
      });

      it('lists a refused id with a replacement character until the importer removes it', async () => {
        const { knowledge, run, refusals } = feed();
        const receipt = await run(async ctx => {
          await ctx.items.upsert({ sourceId: 'good', title: 'Good', body: 'g' });
          await ctx.items.upsert({ sourceId: text, title: 'Odd', body: 'o' });
        });
        expect(receipt).toMatchObject({ outcome: 'succeeded' });
        if (!(await refusesText(knowledge))) return;
        expect(receipt).toMatchObject({ counts: { created: 1, refused: 1 } });
        expect(await refusals()).toEqual([['a\ufffdb', null, 'invalid', 'sourceId']]);
        expect(await run(ctx => ctx.items.remove(text))).toMatchObject({
          outcome: 'succeeded',
          counts: { refused: 0 },
        });
        expect(await refusals()).toEqual([]);
      });

      it('reads the other items when one of the ids holds it', async () => {
        const { run } = feed();
        const upsert = { sourceId: 'good', title: 'Good', body: 'g', fingerprint: 'v1' };
        await run(ctx => ctx.items.upsert(upsert));
        let fingerprints: unknown;
        let found: string[] = [];
        const receipt = await run(async ctx => {
          fingerprints = await ctx.items.fingerprints(['good', text]);
          found = Object.keys(await ctx.items.lookup!(['good', text]));
          await ctx.items.upsert(upsert);
          await ctx.items.upsert({ sourceId: text, title: 'Odd', body: 'o' });
        });
        expect(receipt).toMatchObject({ outcome: 'succeeded' });
        expect(fingerprints).toEqual({ good: 'v1' });
        expect(found).toEqual(['good']);
      });

      it('refuses only the sequence items the store cannot hold', async () => {
        const { knowledge, run, refusals } = feed();
        const occurredAt = '2026-11-29T10:00:00.000Z';
        const receipt = await run(async ctx => {
          await ctx.items.upsert({ sourceId: 'log', title: 'Log', body: '', sequence: {} });
          await ctx.items.sequenceItem('log', { externalId: 'good', occurredAt, body: 'g' });
          await ctx.items.sequenceItem('log', { externalId: 'title', occurredAt, title: text });
          await ctx.items.sequenceItem('log', { externalId: 'body', occurredAt, body: text });
          await ctx.items.sequenceItem('log', { externalId: text, occurredAt, body: 'x' });
          await ctx.items.sequenceItem(text, { externalId: 'lost', occurredAt, body: 'x' });
        });
        expect(receipt).toMatchObject({ outcome: 'succeeded' });
        if (!(await refusesText(knowledge))) return;
        expect(receipt).toMatchObject({ counts: { items: { created: 1, refused: 4 } } });
        expect((await refusals()).map(([sourceId, externalId, reason]) => [sourceId, externalId, reason])).toEqual(
          expect.arrayContaining([
            ['log', 'title', 'invalid'],
            ['log', 'body', 'invalid'],
            ['log', 'a\ufffdb', 'invalid'],
            ['a\ufffdb', 'lost', 'invalid'],
          ]),
        );
        const removed = await run(async ctx => {
          await ctx.items.removeSequenceItem('log', text);
          await ctx.items.removeSequenceItem(text, 'lost');
        });
        expect(removed).toMatchObject({ outcome: 'succeeded' });
        expect((await refusals()).map(([, externalId]) => externalId).sort()).toEqual(['body', 'title']);
      });

      it('saves a page that holds it in a property', async () => {
        const { knowledge, run, refusals } = feed();
        const receipt = await run(ctx =>
          ctx.items.upsert({ sourceId: 'page', title: 'Page', body: '', properties: { note: text } }),
        );
        expect(receipt).toMatchObject({ outcome: 'succeeded', counts: { created: 1, refused: 0 } });
        expect(await refusals()).toEqual([]);
        const storage = await knowledge.getStorage();
        const node = await storage.importers!.getNode('b1', 'page');
        expect(await storage.getPage({ id: node!.pageId!, read: 'all' })).toMatchObject({ properties: { note: text } });
      });
    });

    it('refuses a replay for an importer without a replay method, before a run starts', async () => {
      const { knowledge, importers, broken, setIds } = refusalSetup(false);
      broken.add('m001');
      setIds(['m001']);
      await importers.run('b1');
      await expect(importers.run('b1', { replay: [{ sourceId: 'general', externalId: 'm001' }] })).rejects.toThrow(
        /replay/,
      );
      const storage = await knowledge.getStorage();
      expect(await storage.importers!.listRuns('b1')).toHaveLength(1);
    });
  });
}

/**
 * A store provisioned only from the exported DDL, with storage init disabled, runs an import: the
 * export has to leave the importer tables as `importers.init()` would, writer-guard row included.
 */
export function createKnowledgeImporterExportDDLTests(
  createFixture: () => Promise<KnowledgeImporterHostFixture>,
): void {
  describe('importer tables provisioned from the exported DDL', () => {
    it('runs an import with storage init disabled', async () => {
      const fixture = await createFixture();
      try {
        class Notes extends KnowledgeImporter({ id: 'notes', label: 'Notes' }) {
          async import(ctx: KnowledgeImporterContext<Record<string, never>, never>) {
            await ctx.items.upsert({ sourceId: 'p1', title: 'P1', body: 'body of p1' });
          }
        }
        const knowledge = new Knowledge({
          scopes: { 'docs:$orgId': {} },
          storage: fixture.storage,
          importers: [new Notes({ id: 'b1', target: 'docs:acme#notion' })],
        });
        expect(await knowledge.importers!.run('b1')).toMatchObject({
          outcome: 'succeeded',
          counts: { created: 1, refused: 0 },
        });
        const storage = await knowledge.getStorage();
        const [scope] = await storage.getScopesByAddress(['docs:acme']);
        expect((await storage.getPageByPath({ scopeId: scope!.id, path: ['notion', 'p1'], read: 'all' }))?.body).toBe(
          'body of p1',
        );
      } finally {
        await fixture.cleanup();
      }
    });
  });
}
