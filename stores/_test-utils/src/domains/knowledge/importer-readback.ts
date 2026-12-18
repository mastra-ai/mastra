import { createHash } from 'node:crypto';
import {
  Knowledge,
  KnowledgeImporter,
  createKnowledgeImporterHost,
  knowledgeImportLinkMarker,
} from '@mastra/core/knowledge';
import type {
  KnowledgeImporterContext,
  KnowledgeImporterHost,
  KnowledgeImporterItemView,
  KnowledgeImporterPageOp,
  KnowledgeImportItem,
} from '@mastra/core/knowledge';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { KnowledgeImporterHostFixture } from './importer-host';

type Ctx = KnowledgeImporterContext<Record<string, never>, never>;

/**
 * What an importer reads back of its own target (`ctx.items.lookup`, `ctx.knowledge`): committed
 * state only, inside the target page's subtree only, and nothing on a host without the read hooks.
 */
export function createKnowledgeImporterReadbackTests(createFixture: () => Promise<KnowledgeImporterHostFixture>): void {
  describe('importer readback', () => {
    registerReadbackTests(createFixture);
  });
}

function registerReadbackTests(createFixture: () => Promise<KnowledgeImporterHostFixture>): void {
  let fixture: KnowledgeImporterHostFixture;
  beforeEach(async () => {
    fixture = await createFixture();
  });
  afterEach(async () => {
    await fixture.cleanup();
  });

  const who = { kind: 'user' as const, author: 'user:pat' };
  const binding = (id: string, target: string) => ({ id, importer: 'notes', target, settings: {}, credentials: {} });

  function setup(bindings = [{ id: 'b1', target: 'docs:acme#crm' }]) {
    let ops: KnowledgeImporterPageOp[] = [];
    let probe: ((ctx: Ctx) => Promise<void>) | undefined;
    class Notes extends KnowledgeImporter({ id: 'notes', label: 'Notes' }) {
      async import(ctx: Ctx) {
        for (const op of ops) {
          if (op.op === 'upsert') await ctx.items.upsert(op.item);
          else if (op.op === 'declare') await ctx.items.declare(op.item);
          else await ctx.items.remove(op.sourceId);
        }
        await probe?.(ctx);
      }
    }
    const knowledge = new Knowledge({
      scopes: { 'docs:$orgId': {} },
      storage: fixture.storage,
      importers: bindings.map(b => new Notes(b)),
    });
    const run = (next: KnowledgeImporterPageOp[], after?: (ctx: Ctx) => Promise<void>, bindingId = 'b1') => {
      ops = next;
      probe = after;
      return knowledge.importers!.run(bindingId);
    };
    const storage = () => knowledge.getStorage();
    const scope = async (address = 'docs:acme') => (await (await storage()).getScopesByAddress([address]))[0]!;
    const page = async (path: string) =>
      (await storage()).getPageByPath({ scopeId: (await scope()).id, path: path.split('/'), read: 'all' });
    const otherScopePage = async () => {
      const s = await storage();
      const { scope: other } = await s.materializeScope({
        address: 'docs:other',
        declaration: 'docs:$orgId',
        name: 'docs:other',
        provenance: who,
      });
      return s.createPage({ parentId: other.id, key: 'secret', name: 'Secret', body: 'hidden', provenance: who });
    };
    return { knowledge, run, storage, scope, page, otherScopePage };
  }

  const upsert = (item: Partial<KnowledgeImportItem> & { sourceId: string }): KnowledgeImporterPageOp => ({
    op: 'upsert',
    item: { title: item.sourceId.toUpperCase(), body: `body of ${item.sourceId}`, ...item },
  });

  describe('importer readback: items.lookup', () => {
    it('reads the committed node: page, state, name, parent and links as sourceIds, body as sent', async () => {
      const { run, page } = setup();
      await run([
        upsert({ sourceId: 'p', fingerprint: 'fp' }),
        upsert({ sourceId: 'c', parent: 'p', links: [{ sourceId: 'p', rel: 'up' }, { sourceId: 'nowhere' }] }),
      ]);
      let read: Record<string, KnowledgeImporterItemView> | undefined;
      await run([], async ctx => {
        read = await ctx.items.lookup!(['p', 'c', 'missing']);
      });
      expect(Object.keys(read!).sort()).toEqual(['c', 'p']);
      expect(read!.c).toEqual({
        pageId: (await page('crm/p/c'))!.id,
        kind: null,
        state: 'live',
        name: 'C',
        parent: 'p',
        links: expect.arrayContaining([{ sourceId: 'p', rel: 'up' }, { sourceId: 'nowhere' }]),
        fingerprint: null,
        body: 'body of c',
        edited: false,
      });
      expect((await page('crm/p/c'))!.body).toContain('Links:');
      expect(read!.p).toMatchObject({ state: 'live', parent: null, fingerprint: 'fp', body: 'body of p' });
    });

    it("reads committed state only, never this run's buffered ops", async () => {
      const { run } = setup();
      await run([upsert({ sourceId: 'old', body: 'first' })]);
      let read: Record<string, KnowledgeImporterItemView> | undefined;
      await run([upsert({ sourceId: 'old', body: 'second' }), upsert({ sourceId: 'new' })], async ctx => {
        read = await ctx.items.lookup!(['old', 'new']);
      });
      expect(Object.keys(read!)).toEqual(['old']);
      expect(read!.old!.body).toBe('first');
      await run([], async ctx => {
        read = await ctx.items.lookup!(['old', 'new']);
      });
      expect(read!.old!.body).toBe('second');
      expect(read!.new!.state).toBe('live');
    });

    it('reads a marker body as sent while unedited, and the page body whole once a person edits it', async () => {
      const { run, page, storage } = setup();
      const body = `see${knowledgeImportLinkMarker('t')} here`;
      await run([upsert({ sourceId: 't' }), upsert({ sourceId: 'm', body, links: [{ sourceId: 't' }] })]);
      let read: Record<string, KnowledgeImporterItemView> | undefined;
      await run([], async ctx => {
        read = await ctx.items.lookup!(['m']);
      });
      expect(read!.m).toMatchObject({ body, edited: false });
      const current = (await page('crm/m'))!;
      await (
        await storage()
      ).updatePage({
        id: current.id,
        expectedVersion: current.version,
        body: 'rewritten',
        provenance: who,
      });
      await run([], async ctx => {
        read = await ctx.items.lookup!(['m']);
      });
      expect(read!.m).toMatchObject({ body: 'rewritten', edited: true });
    });

    it('tells an edit past the links section the host appended', async () => {
      const { run, page, storage } = setup();
      await run([upsert({ sourceId: 't' }), upsert({ sourceId: 'l', links: [{ sourceId: 't' }] })]);
      const current = (await page('crm/l'))!;
      await (
        await storage()
      ).updatePage({
        id: current.id,
        expectedVersion: current.version,
        body: `${current.body}\n\nmy note`,
        provenance: who,
      });
      let read: Record<string, KnowledgeImporterItemView> | undefined;
      await run([], async ctx => {
        read = await ctx.items.lookup!(['l']);
      });
      expect(read!.l).toMatchObject({ edited: true, body: `${current.body}\n\nmy note` });
    });

    it('tells an edit to a plain body with no links, and keeps telling it after a declare', async () => {
      const { run, page, storage } = setup();
      await run([upsert({ sourceId: 'plain', body: 'original' })]);
      const current = (await page('crm/plain'))!;
      await (
        await storage()
      ).updatePage({ id: current.id, expectedVersion: current.version, body: 'edited', provenance: who });
      let read: Record<string, KnowledgeImporterItemView> | undefined;
      await run([], async ctx => {
        read = await ctx.items.lookup!(['plain']);
      });
      expect(read!.plain).toMatchObject({ edited: true, body: 'edited' });
      await run([{ op: 'declare', item: { sourceId: 'plain', title: 'PLAIN' } }], async () => {});
      await run([], async ctx => {
        read = await ctx.items.lookup!(['plain']);
      });
      expect(read!.plain).toMatchObject({ edited: true, body: 'edited' });
      await run([upsert({ sourceId: 'plain', body: 'from source' })]);
      await run([], async ctx => {
        read = await ctx.items.lookup!(['plain']);
      });
      expect(read!.plain).toMatchObject({ edited: false, body: 'from source' });
    });

    it('reads a node and its page as one: a write committed between the two reads is not an edit', async () => {
      const { run, page, storage } = setup();
      await run([upsert({ sourceId: 'x', body: 'first' })]);
      const s = await storage();
      const importers = s.importers!;
      const x = (await page('crm/x'))!;
      const getPage = s.getPage.bind(s);
      let raced = false;
      // As a flush that commits after lookup read the node and before it reads the page.
      s.getPage = async input => {
        if (!raced && 'id' in input && input.id === x.id) {
          raced = true;
          const current = (await getPage({ id: x.id, read: 'all' }))!;
          const updated = await s.updatePage({
            id: x.id,
            expectedVersion: current.version,
            body: 'second',
            provenance: { author: 'importer:b1' },
          });
          const node = (await importers.getNode('b1', 'x'))!;
          await importers.saveNode({
            ...node,
            bodyHash: createHash('sha256')
              .update(updated.body ?? '')
              .digest('hex'),
          });
        }
        return getPage(input);
      };
      let read: Record<string, KnowledgeImporterItemView> | undefined;
      try {
        await run([], async ctx => {
          read = await ctx.items.lookup!(['x']);
        });
      } finally {
        s.getPage = getPage;
      }
      expect(raced).toBe(true);
      expect(read!.x).toMatchObject({ edited: false, body: 'second' });
    });

    it('tells an edit above an unchanged links section, and returns the whole page body', async () => {
      const { run, page, storage } = setup();
      await run([upsert({ sourceId: 't' }), upsert({ sourceId: 'l', links: [{ sourceId: 't' }] })]);
      const current = (await page('crm/l'))!;
      const body = current.body!.replace('body of l', 'body of l, edited');
      expect(body).not.toBe(current.body);
      await (await storage()).updatePage({ id: current.id, expectedVersion: current.version, body, provenance: who });
      let read: Record<string, KnowledgeImporterItemView> | undefined;
      await run([], async ctx => {
        read = await ctx.items.lookup!(['l']);
      });
      expect(read!.l).toMatchObject({ edited: true, body });
    });

    it('reads merged and stub states, and leaves out deleted, moved-out and unknown items', async () => {
      const { run, page, storage, otherScopePage } = setup();
      await run([
        upsert({ sourceId: 'merged' }),
        upsert({ sourceId: 'kept' }),
        upsert({ sourceId: 'deleted' }),
        upsert({ sourceId: 'moved' }),
        upsert({ sourceId: 'parent' }),
        upsert({ sourceId: 'child', parent: 'parent' }),
      ]);
      await run([{ op: 'remove', sourceId: 'parent' }]);
      const s = await storage();
      const merged = (await page('crm/merged'))!;
      const kept = (await page('crm/kept'))!;
      await s.mergePages({ sourceId: merged.id, sourceVersion: merged.version, targetId: kept.id, provenance: who });
      const deleted = (await page('crm/deleted'))!;
      await s.deletePage({ id: deleted.id, expectedVersion: deleted.version, deletedBy: 'user:pat' });
      const elsewhere = await otherScopePage();
      const moved = (await page('crm/moved'))!;
      await s.movePage({ id: moved.id, expectedVersion: moved.version, parentId: elsewhere.scopeId, provenance: who });

      let read: Record<string, KnowledgeImporterItemView> | undefined;
      await run([], async ctx => {
        read = await ctx.items.lookup!(['merged', 'kept', 'deleted', 'moved', 'parent', 'child', 'unknown']);
      });
      expect(Object.keys(read!).sort()).toEqual(['child', 'kept', 'merged', 'parent']);
      expect(read!.merged).toMatchObject({ state: 'merged', name: null, body: null, edited: false });
      expect(read!.parent).toMatchObject({ state: 'stub', body: null });
      expect(read!.child).toMatchObject({ state: 'live', parent: 'parent' });
    });

    const stubCases: [string, Partial<KnowledgeImportItem>][] = [
      ['without links', {}],
      ['with a links section', { links: [{ sourceId: 't' }] }],
      ['with link markers', { body: `see${knowledgeImportLinkMarker('t')} here`, links: [{ sourceId: 't' }] }],
    ];
    for (const [label, parent] of stubCases) {
      it(`does not report a stub the sink wrote as edited, ${label}, once a declare brings it back`, async () => {
        const { run } = setup();
        await run([
          upsert({ sourceId: 't' }),
          upsert({ sourceId: 'parent', ...parent }),
          upsert({ sourceId: 'child', parent: 'parent' }),
        ]);
        await run([{ op: 'remove', sourceId: 'parent' }]);
        let read: Record<string, KnowledgeImporterItemView> | undefined;
        await run([], async ctx => {
          read = await ctx.items.lookup!(['parent']);
        });
        expect(read!.parent).toMatchObject({ state: 'stub', edited: false });
        await run([{ op: 'declare', item: { sourceId: 'parent', title: 'PARENT' } }]);
        await run([], async ctx => {
          read = await ctx.items.lookup!(['parent']);
        });
        expect(read!.parent).toMatchObject({ state: 'live', edited: false });
      });

      it(`keeps telling an edit made to a stub, ${label}, after a declare brings it back`, async () => {
        const { run, page, storage } = setup();
        await run([
          upsert({ sourceId: 't' }),
          upsert({ sourceId: 'parent', ...parent }),
          upsert({ sourceId: 'child', parent: 'parent' }),
        ]);
        await run([{ op: 'remove', sourceId: 'parent' }]);
        const current = (await page('crm/parent'))!;
        await (
          await storage()
        ).updatePage({ id: current.id, expectedVersion: current.version, body: 'my note', provenance: who });
        await run([{ op: 'declare', item: { sourceId: 'parent', title: 'PARENT' } }]);
        let read: Record<string, KnowledgeImporterItemView> | undefined;
        await run([], async ctx => {
          read = await ctx.items.lookup!(['parent']);
        });
        expect(read!.parent).toMatchObject({ state: 'live', edited: true, body: 'my note' });
      });
    }

    it("never reads another binding's items", async () => {
      const { run } = setup([
        { id: 'b1', target: 'docs:acme#crm' },
        { id: 'b2', target: 'docs:acme#other' },
      ]);
      await run([upsert({ sourceId: 'a' })]);
      let read: Record<string, KnowledgeImporterItemView> | undefined;
      await run([], async ctx => void (read = await ctx.items.lookup!(['a'])), 'b2');
      expect(read).toEqual({});
    });

    it('takes at most 100 distinct sourceIds a call, counting duplicates once, and an empty list', async () => {
      const { run } = setup();
      await run([upsert({ sourceId: '__proto__' })]);
      let error: unknown;
      let dupes: Record<string, KnowledgeImporterItemView> | undefined;
      let empty: Record<string, KnowledgeImporterItemView> | undefined;
      await run([], async ctx => {
        dupes = await ctx.items.lookup!([...Array.from({ length: 99 }, (_, i) => `s${i}`), '__proto__', '__proto__']);
        empty = await ctx.items.lookup!([]);
        error = await ctx.items.lookup!(Array.from({ length: 101 }, (_, i) => `s${i}`)).catch(e => e);
      });
      expect(Object.hasOwn(dupes!, '__proto__')).toBe(true);
      expect(empty).toEqual({});
      expect(error).toBeInstanceOf(TypeError);
    });

    it('refuses more than 100 sourceIds, and a run that is not running, at the host', async () => {
      const { knowledge } = setup();
      const host = createKnowledgeImporterHost(knowledge, { bindings: [binding('b1', 'docs:acme#crm')] });
      const started = await host.startRun('b1');
      if (started.status !== 'started') throw new Error('not started');
      const { runId, generation } = started;
      const many = Array.from({ length: 101 }, (_, i) => `s${i}`);
      await expect(host.readItems!({ runId, generation, sourceIds: many })).rejects.toMatchObject({ status: 400 });
      await expect(host.readItems!({ runId, generation: generation + 1, sourceIds: ['a'] })).rejects.toMatchObject({
        code: 'stale_generation',
      });
      await host.requestCancel(runId);
      await expect(host.readItems!({ runId, generation, sourceIds: ['a'] })).rejects.toMatchObject({
        code: 'run_not_active',
      });
      await host.finishRun({ runId, generation, outcome: 'succeeded', backlog: false, lastSeq: started.lastSeq });
      await expect(host.readItems!({ runId, generation, sourceIds: ['a'] })).rejects.toMatchObject({
        code: 'run_not_active',
      });
      await expect(host.readKnowledge!({ runId, generation, read: { op: 'listPages' } })).rejects.toMatchObject({
        code: 'run_not_active',
      });
    });
  });

  describe('importer readback: ctx.knowledge', () => {
    it('reads pages of the target scope by id and by path, and lists the target page children', async () => {
      const { run, page } = setup();
      await run([upsert({ sourceId: 'a', description: 'about a' }), upsert({ sourceId: 'b' })]);
      const a = (await page('crm/a'))!;
      let byId: unknown, byPath: unknown, missing: unknown, listed: unknown, paged: unknown;
      await run([], async ctx => {
        byId = await ctx.knowledge!.getPage({ id: a.id });
        byPath = await ctx.knowledge!.getPage({ path: ['crm', 'a'] });
        missing = await ctx.knowledge!.getPage({ path: ['crm', 'nope'] });
        listed = await ctx.knowledge!.listPages();
        const first = await ctx.knowledge!.listPages({ limit: 1 });
        const rest = await ctx.knowledge!.listPages({ limit: 1, cursor: first.nextCursor });
        paged = [...first.pages, ...rest.pages].map(p => p.name);
      });
      expect(byId).toEqual({
        id: a.id,
        parentId: a.parentId,
        key: 'a',
        name: 'A',
        description: 'about a',
        body: 'body of a',
        version: a.version,
        updatedAt: a.updatedAt.toISOString(),
        updatedBy: 'importer:b1',
      });
      expect(byPath).toEqual(byId);
      expect(missing).toBeNull();
      expect((listed as { pages: { name: string }[] }).pages.map(p => p.name).sort()).toEqual(['A', 'B']);
      expect((paged as string[]).sort()).toEqual(['A', 'B']);
    });

    it('never reads a page outside the target scope', async () => {
      const { run, otherScopePage } = setup();
      await run([upsert({ sourceId: 'a' })]);
      const secret = await otherScopePage();
      let got: unknown, under: unknown, activity: unknown;
      await run([], async ctx => {
        got = await ctx.knowledge!.getPage({ id: secret.id });
        under = await ctx.knowledge!.listPages({ under: secret.scopeId });
        activity = await ctx.knowledge!.pageActivity(secret.id);
      });
      expect(got).toBeNull();
      expect(under).toEqual({ pages: [] });
      expect(activity).toEqual({ events: [] });
    });

    it('never reads a page in the target scope outside the target page', async () => {
      const { run, page, storage, scope } = setup([
        { id: 'b1', target: 'docs:acme#crm' },
        { id: 'b2', target: 'docs:acme#other' },
      ]);
      await run([upsert({ sourceId: 'a' })]);
      await run([upsert({ sourceId: 'theirs' })], undefined, 'b2');
      const s = await storage();
      const personal = await s.createPage({
        parentId: (await scope()).id,
        key: 'personal',
        name: 'Personal',
        body: 'mine',
        provenance: who,
      });
      await s.createPage({ parentId: personal.id, key: 'child', name: 'Child', body: 'mine too', provenance: who });
      const theirs = (await page('other/theirs'))!;
      const other = (await page('other'))!;
      const seen: unknown[] = [];
      await run([], async ctx => {
        for (const p of [personal, theirs]) {
          seen.push(await ctx.knowledge!.getPage({ id: p.id }));
          seen.push(await ctx.knowledge!.pageActivity(p.id));
        }
        seen.push(await ctx.knowledge!.getPage({ path: ['personal'] }));
        seen.push(await ctx.knowledge!.getPage({ path: ['other', 'theirs'] }));
        seen.push(await ctx.knowledge!.listPages({ under: personal.id }));
        seen.push(await ctx.knowledge!.listPages({ under: other.id }));
      });
      expect(seen).toEqual([null, { events: [] }, null, { events: [] }, null, null, { pages: [] }, { pages: [] }]);
    });

    it("reads a page's activity, telling a person's edit from the importer's write", async () => {
      const { run, page, storage } = setup();
      await run([upsert({ sourceId: 'a' })]);
      const a = (await page('crm/a'))!;
      await (await storage()).updatePage({ id: a.id, expectedVersion: a.version, body: 'edited', provenance: who });
      let events: { action: string; author: string; at: string }[] = [];
      let updatedBy: string | undefined;
      await run([], async ctx => {
        events = (await ctx.knowledge!.pageActivity(a.id)).events;
        updatedBy = (await ctx.knowledge!.getPage({ id: a.id }))?.updatedBy;
      });
      expect(updatedBy).toBe('user:pat');
      expect(events[0]).toMatchObject({ action: 'page-updated', author: 'user:pat' });
      expect(events.map(e => e.author)).toContain('importer:b1');
      expect(Number.isNaN(Date.parse(events[0]!.at))).toBe(false);
    });

    it('follows the target page where a person moved it, and never reads a new page at the old path', async () => {
      const { run, page, storage, scope } = setup();
      await run([upsert({ sourceId: 'a' })]);
      const s = await storage();
      const archive = await s.createPage({
        parentId: (await scope()).id,
        key: 'archive',
        name: 'Archive',
        provenance: who,
      });
      const crm = (await page('crm'))!;
      await s.movePage({ id: crm.id, expectedVersion: crm.version, parentId: archive.id, provenance: who });
      const impostor = await s.createPage({ parentId: (await scope()).id, key: 'crm', name: 'Crm', provenance: who });
      const secret = await s.createPage({ parentId: impostor.id, key: 'secret', name: 'Secret', provenance: who });
      const a = (await page('archive/crm/a'))!;
      let got: unknown, listed: { pages: { id: string }[] } | undefined, leaked: unknown;
      await run([], async ctx => {
        got = await ctx.knowledge!.getPage({ id: a.id });
        listed = await ctx.knowledge!.listPages();
        leaked = await ctx.knowledge!.getPage({ id: secret.id });
      });
      expect(got).toMatchObject({ id: a.id });
      expect(listed!.pages.map(p => p.id)).toEqual([a.id]);
      expect(leaked).toBeNull();
    });

    it('refuses a list limit over 100', async () => {
      const { run } = setup();
      let error: unknown;
      await run([], async ctx => {
        error = await ctx.knowledge!.listPages({ limit: 101 }).catch(e => e);
      });
      expect(error).toMatchObject({ status: 400 });
    });
  });

  describe('importer readback on an older host', () => {
    it('runs on a host without readItems or readKnowledge: lookup and knowledge are unavailable', async () => {
      const { knowledge, run } = setup();
      await run([upsert({ sourceId: 'a' })]);
      const full = createKnowledgeImporterHost(knowledge, { bindings: [binding('b1', 'docs:acme#crm')] });
      const { readItems: _items, readKnowledge: _knowledge, ...older } = full;
      const host: KnowledgeImporterHost = older;
      let seen: { lookup: unknown; knowledge: unknown } | undefined;
      const { runKnowledgeImport } = await import('@mastra/core/knowledge');
      const receipt = await runKnowledgeImport({
        importers: [
          new (class extends KnowledgeImporter({ id: 'notes', label: 'Notes' }) {
            async import(ctx: Ctx) {
              seen = { lookup: ctx.items.lookup, knowledge: ctx.knowledge };
              await ctx.items.upsert({ sourceId: 'b', title: 'B', body: 'b' });
            }
          })({ id: 'b1', target: 'docs:acme#crm' }),
        ],
        host,
        bindingId: 'b1',
      });
      expect(seen).toEqual({ lookup: undefined, knowledge: undefined });
      expect(receipt).toMatchObject({ outcome: 'succeeded' });
    });
  });
}
