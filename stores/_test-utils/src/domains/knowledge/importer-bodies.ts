import {
  Knowledge,
  KnowledgeImporter,
  KnowledgeImporterHostConflictError,
  createKnowledgeImporterHost,
  knowledgeImporterFlushDigest,
} from '@mastra/core/knowledge';
import type {
  KnowledgeConfig,
  KnowledgeImporterContext,
  KnowledgeImporterItems,
  KnowledgeImporterOp,
} from '@mastra/core/knowledge';
import { describe, expect, it } from 'vitest';

import type { KnowledgeImporterHostFixture } from './importer-host';

type Context = KnowledgeImporterContext<Record<string, never>, never>;
type Import = (ctx: Context, bodies: NonNullable<KnowledgeImporterItems['bodies']>) => Promise<void>;

/** Importers that save the page tree first and the text later, through `ctx.items.bodies`. */
export function createKnowledgeImporterBodiesTests(fixture: () => KnowledgeImporterHostFixture): void {
  function setup(
    bindings: { id: string; target: string }[] = [{ id: 'b1', target: 'docs:acme#notion' }],
    propertySchemas?: KnowledgeConfig['propertySchemas'],
    importerSchemas?: KnowledgeConfig['propertySchemas'],
  ) {
    let work: Import = async () => {};
    class Notes extends KnowledgeImporter({
      id: 'notes',
      label: 'Notes',
      ...(importerSchemas ? { propertySchemas: importerSchemas } : {}),
    }) {
      async import(ctx: Context) {
        if (!ctx.items.bodies) throw new Error('no tree-first support');
        await work(ctx, ctx.items.bodies);
      }
    }
    const knowledge = new Knowledge({
      scopes: { 'docs:$orgId': {} },
      storage: fixture().storage,
      propertySchemas,
      importers: bindings.map(b => new Notes(b)),
    });
    const run = async (next: Import, bindingId = 'b1') => {
      work = next;
      const receipt = await knowledge.importers!.run(bindingId);
      if (!('counts' in receipt)) throw new Error(`the run did not finish: ${receipt.status}`);
      return receipt;
    };
    const page = async (path: string) => {
      const storage = await knowledge.getStorage();
      const [scope] = await storage.getScopesByAddress(['docs:acme']);
      return storage.getPageByPath({ scopeId: scope!.id, path: path.split('/'), read: 'all' });
    };
    /** A person saves the page's text. */
    const save = async (path: string, body: string) => {
      const storage = await knowledge.getStorage();
      const { id, version } = (await page(path))!;
      return storage.updatePage({ id, expectedVersion: version, body, provenance: { author: 'user:ada' } });
    };
    return { knowledge, run, page, save };
  }

  /** One sweep: fills every waiting page with `Text of <sourceId>.` and returns what it was given. */
  const fillAll =
    (seen: string[] = [], before?: (sourceId: string) => Promise<unknown>): Import =>
    async (_, bodies) => {
      const { items } = await bodies.list();
      for (const { sourceId, ticket } of items) {
        seen.push(sourceId);
        await before?.(sourceId);
        await bodies.fill({ ticket, body: `Text of ${sourceId}.` });
      }
    };
  const declare =
    (...items: { sourceId: string; parent?: string; path?: string[]; title?: string }[]): Import =>
    async ctx => {
      for (const item of items)
        await ctx.items.declare({ deferBody: true, title: item.sourceId.toUpperCase(), ...item });
    };

  describe('saving the page tree before its text', () => {
    it('keeps the title and rewritten revision when a later run fills the body', async () => {
      const deploy = (revision: string) =>
        setup(undefined, undefined, {
          ticket: {
            revision,
            types: { issue: { propertiesSchema: { type: 'object', properties: { count: { type: 'number' } } } } },
          },
        });
      const item = { sourceId: 'one', deferBody: true, schema: 'ticket', type: 'issue', properties: { count: 1 } };
      const first = deploy('r1');
      await first.run(ctx => ctx.items.declare({ ...item, title: 'First' }));
      const before = (await first.page('notion/one'))!;
      const next = deploy('r3');
      await next.run(ctx =>
        ctx.items.declare({ ...item, title: ' ', rewriteFrom: [{ revision: 'r1', type: 'issue' }] }),
      );
      expect(await next.page('notion/one')).toMatchObject({
        id: before.id,
        name: 'First',
        schemaBinding: { revision: 'r3' },
      });
      await next.run(fillAll());
      expect(await next.page('notion/one')).toMatchObject({
        id: before.id,
        name: 'First',
        body: 'Text of one.',
        properties: item.properties,
        schemaBinding: { revision: 'r3' },
      });
    });

    it('fills a typed page using its stored definition after the schema revision changes', async () => {
      const schema = (revision: string, type: 'number' | 'string') => ({
        ticket: {
          revision,
          types: { issue: { propertiesSchema: { type: 'object' as const, properties: { count: { type } } } } },
        },
      });
      const first = setup(undefined, schema('r1', 'number'));
      await first.run(async ctx => {
        await ctx.items.declare({
          deferBody: true,
          sourceId: 'issue',
          title: 'Issue',
          schema: 'ticket',
          type: 'issue',
          properties: { count: 1 },
        });
      });
      const storage = await first.knowledge.getStorage();
      expect(await storage.listSchemaDefinitions!({ name: 'ticket' })).toMatchObject([
        { definition: { revision: 'r1' } },
      ]);
      const next = setup(undefined, schema('r2', 'string'));
      expect(await next.run(fillAll())).toMatchObject({ counts: { bodies: { filled: 1 } } });
      expect(await next.page('notion/issue')).toMatchObject({
        body: 'Text of issue.',
        properties: { count: 1 },
        schemaBinding: { revision: 'r1' },
      });
    });

    it('places every page in one run and fills their text in a later one', async () => {
      const { run, page } = setup();
      expect(await run(declare({ sourceId: 'c1', parent: 'p1' }, { sourceId: 'p1' }))).toMatchObject({
        outcome: 'succeeded',
        counts: { created: 2, refused: 0 },
      });
      expect(await page('notion/p1/c1')).toMatchObject({ name: 'C1', body: '' });

      const seen: string[] = [];
      expect(await run(fillAll(seen))).toMatchObject({
        outcome: 'succeeded',
        counts: { created: 0, refused: 0, bodies: { filled: 2, skippedEdited: 0, stale: 0 } },
      });
      expect(seen).toEqual(['c1', 'p1']);
      expect((await page('notion/p1/c1'))?.body).toBe('Text of c1.');
      expect((await page('notion/p1'))?.body).toBe('Text of p1.');

      const again: string[] = [];
      await run(fillAll(again));
      expect(again).toEqual([]);
    });

    it('lists what the run declared itself, in pages', async () => {
      const { run } = setup();
      const lists: string[][] = [];
      await run(async (ctx, bodies) => {
        await declare({ sourceId: 'c' }, { sourceId: 'a' }, { sourceId: 'b' })(ctx, bodies);
        const first = await bodies.list({ limit: 2 });
        lists.push(first.items.map(item => item.sourceId));
        const second = await bodies.list({ limit: 2, cursor: first.nextCursor });
        lists.push(second.items.map(item => item.sourceId));
        expect(second.nextCursor).toBeUndefined();
      });
      expect(lists).toEqual([['a', 'b'], ['c']]);
    });

    it('keeps links and the fingerprint a fill sends', async () => {
      const { run, page } = setup();
      await run(declare({ sourceId: 'a' }, { sourceId: 'b' }));
      let fingerprints: Record<string, string> = {};
      await run(async (ctx, bodies) => {
        for (const { sourceId, ticket } of (await bodies.list()).items) {
          await bodies.fill({ ticket, body: 'Text.', links: [{ sourceId: 'b' }], fingerprint: `v1-${sourceId}` });
        }
        fingerprints = { ...(await ctx.items.fingerprints(['a', 'b'])) };
      });
      expect((await page('notion/a'))?.body).toBe('Text.\n\nLinks:\n- [[docs:acme#notion/b]]');
      expect(fingerprints).toEqual({ a: 'v1-a', b: 'v1-b' });
      await run(async ctx => {
        fingerprints = { ...(await ctx.items.fingerprints(['a', 'b'])) };
      });
      expect(fingerprints).toEqual({ a: 'v1-a', b: 'v1-b' });
    });

    it('keeps the properties of a page it fills', async () => {
      const { run, page } = setup();
      await run(async ctx =>
        ctx.items.declare({ deferBody: true, sourceId: 'a', title: 'A', properties: { status: 'open' } }),
      );
      expect((await run(fillAll())).counts.bodies).toEqual({ filled: 1, skippedEdited: 0, stale: 0 });
      expect(await page('notion/a')).toMatchObject({ body: 'Text of a.', properties: { status: 'open' } });
    });

    it('fills a nested tree over several runs, keeping the pages people wrote', async () => {
      const { run, page, save } = setup();
      const ids = Array.from({ length: 60 }, (_, i) => `n${String(i).padStart(2, '0')}`);
      const parentOf = (i: number) => (i === 0 ? undefined : ids[Math.floor((i - 1) / 4)]);
      await run(declare(...ids.map((sourceId, i) => ({ sourceId, ...(i ? { parent: parentOf(i) } : {}) })).reverse()));
      const pathOf = (i: number): string => (i === 0 ? 'notion/n00' : `${pathOf(Math.floor((i - 1) / 4))}/${ids[i]}`);
      for (const i of [0, 7, 33]) await save(pathOf(i), `Mine ${i}.`);
      const totals = { filled: 0, skippedEdited: 0, stale: 0 };
      for (let sweep = 0; sweep < 3; sweep++) {
        const { counts } = await run(async (_, bodies) => {
          const { items } = await bodies.list({ limit: 20 });
          for (const { sourceId, ticket } of items) await bodies.fill({ ticket, body: `Text of ${sourceId}.` });
        });
        for (const key of ['filled', 'skippedEdited', 'stale'] as const) totals[key] += counts.bodies?.[key] ?? 0;
      }
      expect(totals).toEqual({ filled: 57, skippedEdited: 3, stale: 0 });
      for (const [i, id] of ids.entries()) {
        expect((await page(pathOf(i)))?.body).toBe([0, 7, 33].includes(i) ? `Mine ${i}.` : `Text of ${id}.`);
      }
    });

    it('fills a page where a person moved it to', async () => {
      const { knowledge, run, page } = setup();
      await run(declare({ sourceId: 'a' }, { sourceId: 'b' }));
      const storage = await knowledge.getStorage();
      const [a, b] = [await page('notion/a'), await page('notion/b')];
      await storage.movePage({
        id: a!.id,
        expectedVersion: a!.version,
        parentId: b!.id,
        provenance: { author: 'user:ada' },
      });
      expect((await run(fillAll())).counts.bodies).toEqual({ filled: 2, skippedEdited: 0, stale: 0 });
      expect((await page('notion/b/a'))?.body).toBe('Text of a.');
    });
  });

  describe('text a person saved first', () => {
    it('is kept and reported once when it was saved between runs', async () => {
      const { run, page, save } = setup();
      await run(declare({ sourceId: 'a' }, { sourceId: 'b' }));
      await save('notion/a', 'Written by Ada.');

      const seen: string[] = [];
      expect((await run(fillAll(seen))).counts.bodies).toEqual({ filled: 1, skippedEdited: 1, stale: 0 });
      expect(seen).toEqual(['b']);
      expect((await page('notion/a'))?.body).toBe('Written by Ada.');
      expect((await run(fillAll())).counts.bodies).toBeUndefined();
    });

    it('is reported when it leaves nothing to fill', async () => {
      const { run, save } = setup();
      await run(declare({ sourceId: 'a' }));
      await save('notion/a', 'Written by Ada.');
      expect((await run(async () => {})).counts.bodies).toEqual({ filled: 0, skippedEdited: 1, stale: 0 });
    });

    it('is kept when it was saved after the run listed the page', async () => {
      const { run, page, save } = setup();
      await run(declare({ sourceId: 'a' }));
      const receipt = await run(fillAll([], () => save('notion/a', '')));
      expect(receipt).toMatchObject({ outcome: 'succeeded', counts: { refused: 0 } });
      expect(receipt.counts.bodies).toEqual({ filled: 0, skippedEdited: 1, stale: 0 });
      expect((await page('notion/a'))?.body).toBe('');
    });

    it('is kept when the importer declares the page again', async () => {
      const { run, page, save } = setup();
      await run(declare({ sourceId: 'a' }));
      await save('notion/a', 'Written by Ada.');
      const seen: string[] = [];
      await run(async (ctx, bodies) => {
        await declare({ sourceId: 'a' })(ctx, bodies);
        await fillAll(seen)(ctx, bodies);
      });
      expect(seen).toEqual([]);
      expect((await page('notion/a'))?.body).toBe('Written by Ada.');
    });

    it('is still replaced by an ordinary update from the source', async () => {
      const { run, page, save } = setup();
      await run(declare({ sourceId: 'a' }));
      await save('notion/a', 'Written by Ada.');
      const receipt = await run(async ctx => ctx.items.upsert({ sourceId: 'a', title: 'A', body: 'New revision.' }));
      expect((await page('notion/a'))?.body).toBe('New revision.');
      expect(receipt.counts.bodies).toBeUndefined();
      expect((await run(fillAll())).counts.bodies).toBeUndefined();
    });
  });

  describe('when a page stops waiting', () => {
    it.each(['Whole text.', ''])('an ordinary update ends the wait (%j) and is not an edit', async body => {
      const { run, page } = setup();
      await run(declare({ sourceId: 'a' }));
      let ticket = '';
      await run(async (ctx, bodies) => {
        ticket = (await bodies.list()).items[0]!.ticket;
        await ctx.items.upsert({ sourceId: 'a', title: 'A', body });
        expect((await bodies.list()).items).toEqual([]);
      });
      const receipt = await run(async (_, bodies) => bodies.fill({ ticket, body: 'Late.' }));
      expect(receipt.counts.bodies).toEqual({ filled: 0, skippedEdited: 0, stale: 1 });
      expect((await page('notion/a'))?.body).toBe(body);
    });

    it('a removal ends the wait, also for a page that stays for its children', async () => {
      const { run, page } = setup();
      await run(declare({ sourceId: 'p' }, { sourceId: 'c', parent: 'p' }));
      const receipt = await run(async (ctx, bodies) => {
        const { items } = await bodies.list();
        await ctx.items.remove('p');
        for (const { ticket } of items) await bodies.fill({ ticket, body: 'Late.' });
      });
      expect(receipt.counts).toMatchObject({ stubbed: 1, bodies: { filled: 1, skippedEdited: 0, stale: 1 } });
      expect((await page('notion/p'))?.body).not.toBe('Late.');
      expect((await run(async () => {})).counts.bodies).toBeUndefined();
    });

    it('waits again when a removed page that stayed for its children comes back', async () => {
      const { run, page } = setup();
      await run(declare({ sourceId: 'p' }, { sourceId: 'c', parent: 'p' }));
      await run(async ctx => ctx.items.remove('p'));
      await run(declare({ sourceId: 'p' }));
      const seen: string[] = [];
      await run(fillAll(seen));
      expect(seen).toEqual(['c', 'p']);
      expect((await page('notion/p'))?.body).toBe('Text of p.');
    });

    it('does not carry a wait to a new page at the deleted source’s path', async () => {
      const { knowledge, run, page } = setup();
      await run(declare({ sourceId: 'a' }));
      const old = (await page('notion/a'))!;
      let ticket = '';
      await run(async (_, bodies) => {
        ticket = (await bodies.list()).items[0]!.ticket;
      });
      const storage = await knowledge.getStorage();
      await storage.deletePage({ id: old.id, expectedVersion: old.version, deletedBy: 'user:ada' });
      const recreated = await run(async ctx => ctx.items.upsert({ sourceId: 'a', title: 'A', body: 'New.' }));
      expect(recreated.counts.created).toBe(1);
      expect((await page('notion/a'))!.id).not.toBe(old.id);
      const late = await run(async (_, bodies) => {
        expect((await bodies.list()).items).toEqual([]);
        await bodies.fill({ ticket, body: 'Late.' });
      });
      expect(late.counts.bodies).toEqual({ filled: 0, skippedEdited: 0, stale: 1 });
      expect((await page('notion/a'))?.body).toBe('New.');
    });

    it.each([
      ['NUL', '\u0000'],
      ['half a surrogate pair', '\ud800'],
    ])('isolates fills containing %s and keeps refused pages waiting', async (_, odd) => {
      const { knowledge, run, page } = setup();
      const fields = ['body', 'fingerprint', 'links'];
      const refuses = odd !== '\u0000' || (await knowledge.getStorage()).getCapabilities().cannotSaveNulText === true;
      await run(declare(...[...fields, 'good'].map(sourceId => ({ sourceId }))));
      const text = `before${odd}after`;
      const receipt = await run(async (_, bodies) => {
        for (const { sourceId, ticket } of (await bodies.list()).items) {
          await bodies.fill({
            ticket,
            body: sourceId === 'body' ? text : 'Saved.',
            ...(sourceId === 'links' && { links: [{ sourceId: text }] }),
            ...(sourceId === 'fingerprint' && { fingerprint: text }),
          });
        }
      });
      expect(receipt).toMatchObject({
        outcome: 'succeeded',
        counts: { refused: refuses ? 3 : 0, bodies: { filled: refuses ? 1 : 4 } },
      });
      expect((await page('notion/good'))?.body).toBe('Saved.');
      if (!refuses) return;
      expect((await knowledge.importers!.refusals('b1', {})).items).toMatchObject(
        fields.map(field => ({ sourceId: field, reason: 'invalid', field })),
      );
      for (const field of fields) expect((await page(`notion/${field}`))?.body).toBe('');
      const seen: string[] = [];
      expect((await run(fillAll(seen))).counts.bodies?.filled).toBe(3);
      expect(seen).toEqual(fields);
      for (const field of fields) expect((await page(`notion/${field}`))?.body).toBe(`Text of ${field}.`);
    });

    it('fills once when the same ticket is sent twice', async () => {
      const { run, page } = setup();
      await run(declare({ sourceId: 'a' }));
      const receipt = await run(async (_, bodies) => {
        const { ticket } = (await bodies.list()).items[0]!;
        await bodies.fill({ ticket, body: 'First.' });
        await bodies.fill({ ticket, body: 'Second.' });
      });
      expect(receipt.counts.bodies).toEqual({ filled: 1, skippedEdited: 0, stale: 1 });
      expect((await page('notion/a'))?.body).toBe('First.');
    });

    it("never fills another importer's page", async () => {
      const { run, page } = setup([
        { id: 'b1', target: 'docs:acme#notion' },
        { id: 'b2', target: 'docs:acme#other' },
      ]);
      await run(declare({ sourceId: 'a' }));
      let ticket = '';
      await run(async (_, bodies) => {
        ticket = (await bodies.list()).items[0]!.ticket;
      });
      const receipt = await run(async (_, bodies) => {
        expect((await bodies.list()).items).toEqual([]);
        await bodies.fill({ ticket, body: 'Not mine.' });
        await bodies.fill({ ticket: 'made up', body: 'Not mine.' });
      }, 'b2');
      expect(receipt.counts.bodies).toEqual({ filled: 0, skippedEdited: 0, stale: 2 });
      expect((await page('notion/a'))?.body).toBe('');
      expect((await run(fillAll())).counts.bodies?.filled).toBe(1);
    });
  });

  describe('a page that is already there', () => {
    it('keeps a pending body when every write after anchor recovery is refused', async () => {
      const { knowledge, run, page } = setup([{ id: 'b1', target: 'docs:acme#ticket' }]);
      await run(declare({ sourceId: 'ticket' }));
      const ticket = (await page('ticket/ticket'))!;
      const anchor = (await page('ticket'))!;
      const storage = await knowledge.getStorage();
      await storage.createPage({
        parentId: ticket.id,
        key: 'occupied',
        name: 'Mine',
        body: '',
        provenance: { author: 'user:ada' },
      });

      // As after a rebind, the binding's own unfinished item now occupies the target.
      await knowledge.upsertPage({ scope: 'docs:acme', path: 'old', name: 'Old' });
      await knowledge.movePage({ scope: 'docs:acme', path: 'ticket', parent: 'old' });
      await knowledge.movePage({ scope: 'docs:acme', path: 'old/ticket/ticket' });
      await storage.transaction(tx =>
        tx.importers!.setBindingAnchor({ bindingId: 'b1', expected: anchor.id, pageId: null }),
      );
      const receipt = await run(declare({ sourceId: 'occupied' }));
      expect(receipt.refused).toEqual([{ sourceId: 'occupied', reason: 'occupied' }]);
      expect(await storage.importers!.getNode('b1', 'ticket')).toMatchObject({ pageId: ticket.id });

      const seen: string[] = [];
      await run(fillAll(seen));
      expect(seen).toEqual(['ticket']);
      expect(await page('ticket')).toMatchObject({ id: ticket.id, body: 'Text of ticket.' });
    });

    it("is refused when someone else's page holds the path", async () => {
      const { knowledge, run, page } = setup();
      await run(declare({ sourceId: 'a' }));
      const storage = await knowledge.getStorage();
      await storage.createPage({
        parentId: (await page('notion'))!.id,
        key: 'b',
        name: 'B',
        body: '',
        provenance: { author: 'user:ada' },
      });
      const receipt = await run(declare({ sourceId: 'b' }));
      expect(receipt.refused).toEqual([{ sourceId: 'b', reason: 'occupied' }]);
      expect(await page('notion/b')).toMatchObject({ version: 1, name: 'B' });
    });

    it('takes over a folder its own paths made, unless someone changed it', async () => {
      const { run, page, save } = setup();
      await run(declare({ sourceId: 'x', path: ['one', 'x'] }, { sourceId: 'y', path: ['two', 'y'] }));
      await save('notion/two', '');
      const receipt = await run(declare({ sourceId: 'one', path: ['one'] }, { sourceId: 'two', path: ['two'] }));
      expect(receipt.refused).toEqual([{ sourceId: 'two', reason: 'occupied' }]);
      await run(fillAll());
      expect((await page('notion/one'))?.body).toBe('Text of one.');
      expect((await page('notion/two'))?.body).toBe('');
    });

    it.each(['batched', 'one by one'])('settles each fill of a flush on its own, %s', async mode => {
      const { knowledge, run, page, save } = setup();
      await run(declare(...['edited', 'filled', 'gone', 'refused', 'twice'].map(sourceId => ({ sourceId }))));
      const importers = (await knowledge.getStorage()).importers!;
      // Without batch node writes the pages are filled one by one.
      const proto = Object.getPrototypeOf(importers) as object;
      const own = Object.getOwnPropertyDescriptor(proto, 'writeNodes')!;
      if (mode === 'one by one') Object.defineProperty(proto, 'writeNodes', { ...own, value: undefined });
      try {
        const receipt = await run(async (_, bodies) => {
          const { items } = await bodies.list();
          await save('notion/edited', 'Mine.');
          const storage = await knowledge.getStorage();
          const gone = (await page('notion/gone'))!;
          await storage.deletePage({ id: gone.id, expectedVersion: gone.version, deletedBy: 'user:ada' });
          for (const { sourceId, ticket } of items) {
            const fingerprint = sourceId === 'refused' ? 'x'.repeat(10_000) : undefined;
            await bodies.fill({ ticket, body: `Text of ${sourceId}.`, ...(fingerprint && { fingerprint }) });
            if (sourceId === 'twice') await bodies.fill({ ticket, body: 'Again.' });
          }
        });
        expect(receipt.counts.bodies).toEqual({ filled: 2, skippedEdited: 1, stale: 2 });
        expect(receipt.refused).toEqual([{ sourceId: 'refused', reason: 'invalid' }]);
      } finally {
        Object.defineProperty(proto, 'writeNodes', own);
      }
      expect((await page('notion/edited'))?.body).toBe('Mine.');
      expect((await page('notion/filled'))?.body).toBe('Text of filled.');
      expect((await page('notion/twice'))?.body).toBe('Text of twice.');
      // A refused fill leaves its page waiting.
      const seen: string[] = [];
      expect((await run(fillAll(seen))).counts.bodies).toEqual({ filled: 1, skippedEdited: 0, stale: 0 });
      expect(seen).toEqual(['refused']);
    });

    it('places and fills 200 pages in one flush each', async () => {
      const { run, page } = setup();
      const ids = Array.from({ length: 200 }, (_, i) => `n${String(i).padStart(3, '0')}`);
      expect((await run(declare(...ids.map(sourceId => ({ sourceId }))))).counts.created).toBe(200);
      const seen: string[] = [];
      expect((await run(fillAll(seen))).counts.bodies).toEqual({ filled: 200, skippedEdited: 0, stale: 0 });
      expect(seen).toEqual(ids);
      expect((await page('notion/n000'))?.body).toBe('Text of n000.');
      expect((await page('notion/n199'))?.body).toBe('Text of n199.');
      expect((await run(fillAll())).counts.bodies).toBeUndefined();
    });

    it('no longer waits once another importer takes it over', async () => {
      const { run, page } = setup([
        { id: 'b1', target: 'docs:acme#notion' },
        { id: 'b2', target: 'docs:acme#notion' },
      ]);
      await run(declare({ sourceId: 'a' }, { sourceId: 'b' }));
      await run(async ctx => ctx.items.upsert({ sourceId: 'a', title: 'A', body: 'From the other source.' }), 'b2');
      const seen: string[] = [];
      expect((await run(fillAll(seen))).counts.bodies).toEqual({ filled: 1, skippedEdited: 0, stale: 0 });
      expect(seen).toEqual(['b']);
      expect((await page('notion/a'))?.body).toBe('From the other source.');
    });

    it('is not filled when it already had its text', async () => {
      const { run, page } = setup();
      await run(async ctx => ctx.items.upsert({ sourceId: 'a', title: 'A', body: 'Text.' }));
      const seen: string[] = [];
      await run(async (ctx, bodies) => {
        await declare({ sourceId: 'a', title: 'Renamed' })(ctx, bodies);
        await fillAll(seen)(ctx, bodies);
      });
      expect(seen).toEqual([]);
      expect(await page('notion/a')).toMatchObject({ name: 'Renamed', body: 'Text.' });
    });
  });

  describe('operations on one item in one flush', () => {
    const last: [string, Import, { exists: boolean; body?: string; waits: boolean }][] = [
      ['declared then removed', async ctx => ctx.items.remove('a'), { exists: false, waits: false }],
      [
        'declared then sent whole',
        async ctx => ctx.items.upsert({ sourceId: 'a', title: 'A', body: 'Whole.' }),
        { exists: true, body: 'Whole.', waits: false },
      ],
      [
        'declared then declared as a plain page',
        async ctx => ctx.items.declare({ sourceId: 'a', title: 'A' }),
        { exists: true, body: '', waits: true },
      ],
    ];
    it.each(last)('%s', async (_name, then, expected) => {
      const { run, page } = setup();
      let waiting: string[] = [];
      await run(async (ctx, bodies) => {
        // Keeps the target page when the other item goes.
        await ctx.items.declare({ sourceId: 'other', title: 'Other' });
        await declare({ sourceId: 'a' })(ctx, bodies);
        await then(ctx, bodies);
        waiting = (await bodies.list()).items.map(item => item.sourceId);
      });
      const found = await page('notion/a');
      expect(!!found).toBe(expected.exists);
      if (expected.body !== undefined) expect(found?.body).toBe(expected.body);
      expect(waiting).toEqual(expected.waits ? ['a'] : []);
    });
  });

  describe('the host', () => {
    it('answers a resent fill with its first receipt, and writes nothing again', async () => {
      const { knowledge, run, page } = setup();
      await run(declare({ sourceId: 'a' }));
      const host = createKnowledgeImporterHost(knowledge, {
        bindings: [{ id: 'b1', importer: 'notes', target: 'docs:acme#notion', settings: {}, credentials: {} }],
      });
      const started = await host.startRun('b1');
      if (started.status !== 'started') throw new Error('not started');
      expect(started.capabilities).toMatchObject({ bodies: true });
      const { runId, generation } = started;
      const { items } = await host.listBodies!({ runId, generation });
      const ops: KnowledgeImporterOp[] = [{ op: 'fillBody', ticket: items[0]!.ticket, body: 'Once.' }];
      const flush = { runId, generation, seq: 1, digest: await knowledgeImporterFlushDigest({ ops }), ops };
      const first = await host.flush(flush);
      expect(first.bodies).toEqual({ filled: 1, skippedEdited: 0, stale: 0 });
      const { version } = (await page('notion/a'))!;
      expect(await host.flush(flush)).toEqual(first);
      expect((await page('notion/a'))?.version).toBe(version);
      await host.finishRun({ runId, generation, outcome: 'succeeded', backlog: false, lastSeq: 1 });
      await expect(host.listBodies!({ runId, generation })).rejects.toBeInstanceOf(KnowledgeImporterHostConflictError);
    });
  });
}
