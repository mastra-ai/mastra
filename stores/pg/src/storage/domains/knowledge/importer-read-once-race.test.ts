import { Knowledge, KnowledgeImporter } from '@mastra/core/knowledge';
import type { KnowledgeImporterContext, KnowledgeImporterOp, KnowledgeImportItem } from '@mastra/core/knowledge';
import type { KnowledgePage } from '@mastra/core/storage';
import { Pool } from 'pg';
import { afterAll, afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { PostgresStore } from '../../index';
import { connectionString as defaultConnectionString } from '../../test-utils';

import { PgKnowledgeImporters } from './importers';
import { PgKnowledgePages } from './pages';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const pool = new Pool({ connectionString: process.env.KNOWLEDGE_PG_URL ?? defaultConnectionString });
const schemaName = `knowledge_importer_read_once_${process.pid}`;
// A write that waits on the flush's locks would wait for ever (the flush waits on it): fail instead.
const personPool = new Pool({
  connectionString: process.env.KNOWLEDGE_PG_URL ?? defaultConnectionString,
  options: '-c lock_timeout=5000',
});
afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
  await pool.end();
  await personPool.end();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const at = (sourceId: string, path: string[]): KnowledgeImporterOp => ({
  op: 'upsert',
  item: { sourceId, path, title: sourceId.toUpperCase(), body: `body of ${sourceId}` } as KnowledgeImportItem,
});
const ops = [at('a', ['agents']), at('x', ['agents', 'x']), at('y', ['agents', 'y'])];

/**
 * A flush that writes only pages already in place reads its rows once on PG when the lock finds
 * every page it read at the version it read (by-path speed plan, F2b). A person who changes one of
 * those pages between the read and the lock makes the flush read again, and it saves what the
 * op-by-op save would.
 */
describe('a rerun in place when a person writes a page between the gather read and its lock', () => {
  async function setup() {
    await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    await pool.query(`CREATE SCHEMA "${schemaName}"`);
    const storage = new PostgresStore({ id: 'importer-read-once', pool, schemaName });
    let next: KnowledgeImporterOp[] = [];
    class Notes extends KnowledgeImporter({ id: 'notes', label: 'Notes' }) {
      async import(ctx: KnowledgeImporterContext<Record<string, never>, never>) {
        for (const op of next) if (op.op === 'upsert') await ctx.items.upsert(op.item);
      }
    }
    const knowledge = new Knowledge({
      scopes: { 'docs:$orgId': {} },
      storage,
      importers: [new Notes({ id: 'a', target: 'docs:acme#notion' })],
    });
    const run = (sent: KnowledgeImporterOp[]) => {
      next = sent;
      return knowledge.importers!.run('a');
    };
    const store = await knowledge.getStorage();
    const page = async (path: string) => {
      const [scope] = await store.getScopesByAddress(['docs:acme']);
      return store.getPageByPath({ scopeId: scope!.id, path: path.split('/'), read: 'all' });
    };
    expect(await run(ops)).toMatchObject({ outcome: 'succeeded', counts: { created: 3, refused: 0 } });
    // The person writes through their own store, outside the flush's open transaction.
    const person = (await new PostgresStore({ id: 'importer-read-once-person', pool: personPool, schemaName }).getStore(
      'knowledge',
    ))!;
    // The pages under the target, by key path, as a person reads them.
    const tree = async () => {
      const anchor = (await page('notion'))!;
      const out: Record<string, Pick<KnowledgePage, 'name' | 'body' | 'position'>> = {};
      const walk = async (parent: KnowledgePage, keys: string[]) => {
        for (const child of (await store.listChildPages({ parentId: parent.id, read: 'all' })).pages) {
          const path = [...keys, child.key!];
          out[path.join('/')] = { name: child.name, body: child.body, position: child.position };
          await walk(child, path);
        }
      };
      await walk(anchor, []);
      return out;
    };
    const nodes = async () =>
      Object.fromEntries(
        await Promise.all(
          ['a', 'x', 'y'].map(async id => {
            const node = await store.importers!.getNode('a', id);
            return [id, node && { parentSourceId: node.parentSourceId, adopted: node.adopted }];
          }),
        ),
      );
    return { knowledge, run, page, person, tree, nodes };
  }

  /** Holds the flush's first `lockPages` call that names `pageId` until `during` commits. */
  function pauseLockOf(pageId: string, during: () => Promise<void>) {
    const lockPages = PgKnowledgePages.prototype.lockPages;
    let ran: Promise<void> | undefined;
    vi.spyOn(PgKnowledgePages.prototype, 'lockPages').mockImplementation(async function (
      this: PgKnowledgePages,
      ids: string[],
    ) {
      if (!ran && ids.includes(pageId)) {
        ran = during();
        await ran;
      }
      return lockPages.call(this, ids);
    });
    return { ran: () => ran };
  }

  /** The save's gather reads: the page-chain reads that name y, a page every flush here keeps in place. */
  const saveReads = (chains: { mock: { calls: unknown[][] } }, yId: string) =>
    chains.mock.calls.filter(([input]) => (input as { ids: string[] }).ids.includes(yId)).length;

  function perOp() {
    const own = Object.getOwnPropertyDescriptor(PgKnowledgeImporters.prototype, 'writeNodes')!;
    Object.defineProperty(PgKnowledgeImporters.prototype, 'writeNodes', {
      value: undefined,
      configurable: true,
      writable: true,
    });
    onTestFinished(() => {
      Object.defineProperty(PgKnowledgeImporters.prototype, 'writeNodes', own);
    });
  }

  /** The rerun with `write` slipped in between the gather read and its lock, batched or op by op. */
  async function race(
    mode: 'batched' | 'op by op',
    write: (ctx: Awaited<ReturnType<typeof setup>>) => Promise<void>,
    then?: (ctx: Awaited<ReturnType<typeof setup>>) => Promise<unknown>,
  ) {
    const ctx = await setup();
    if (mode === 'op by op') perOp();
    const x = (await ctx.page('notion/agents/x'))!;
    const y = (await ctx.page('notion/agents/y'))!;
    const chains = vi.spyOn(PgKnowledgePages.prototype, 'getPageChains');
    const pause = pauseLockOf(x.id, () => write(ctx));
    const receipt = await ctx.run(ops);
    expect(pause.ran()).toBeDefined();
    const gatherReads = saveReads(chains, y.id);
    vi.restoreAllMocks();
    await then?.(ctx);
    return { receipt, tree: await ctx.tree(), nodes: await ctx.nodes(), gatherReads };
  }

  const edit = async ({ page, person }: Awaited<ReturnType<typeof setup>>) => {
    const x = (await person.getPage({ id: (await page('notion/agents/x'))!.id, read: 'all' }))!;
    await person.updatePage({
      id: x.id,
      expectedVersion: x.version,
      body: 'dana wrote this',
      provenance: { author: 'person' },
    });
  };
  const remove = async ({ page, person }: Awaited<ReturnType<typeof setup>>) => {
    const x = (await person.getPage({ id: (await page('notion/agents/x'))!.id, read: 'all' }))!;
    await person.deletePage({ id: x.id, expectedVersion: x.version, deletedBy: 'person' });
  };

  it('reads once when nothing changed before the lock', async () => {
    const ctx = await setup();
    const y = (await ctx.page('notion/agents/y'))!;
    const chains = vi.spyOn(PgKnowledgePages.prototype, 'getPageChains');
    const receipt = await ctx.run(ops);
    expect(receipt).toMatchObject({ outcome: 'succeeded', counts: { unchanged: 3, refused: 0 } });
    expect(receipt).not.toHaveProperty('counts.fallbacks');
    expect(saveReads(chains, y.id)).toBe(1);
    // A create is no write in place: read, lock, read again, as before.
    chains.mockClear();
    expect(await ctx.run([...ops, at('z', ['agents', 'z'])])).toMatchObject({ counts: { created: 1, refused: 0 } });
    expect(saveReads(chains, y.id)).toBe(2);
    // By parent too, where no path read finds a folder whose notes are read.
    chains.mockClear();
    const byParent: KnowledgeImporterOp = { op: 'upsert', item: { sourceId: 'q', title: 'Q', body: 'body of q' } };
    expect(await ctx.run([...ops, byParent])).toMatchObject({ counts: { created: 1, refused: 0 } });
    expect(saveReads(chains, y.id)).toBe(2);
  });

  it('reads again when a person edits an in-place page, and saves what op by op saves', async () => {
    const batched = await race('batched', edit);
    const single = await race('op by op', edit);
    // Read, locked at a newer version, read again.
    expect(batched.gatherReads).toBe(2);
    expect(batched.receipt).not.toHaveProperty('counts.fallbacks');
    expect(batched.receipt).toMatchObject({ outcome: 'succeeded', counts: single.receipt.counts });
    expect(batched.tree).toEqual(single.tree);
    expect(batched.nodes).toEqual(single.nodes);
  });

  it('reads again when a person deletes an in-place page, and makes it again without falling back, as op by op does on its next run', async () => {
    const batched = await race('batched', remove);
    // Op by op, the page's own lock finds it gone and refuses the item; its next run makes it again.
    const single = await race('op by op', remove, ctx => ctx.run(ops));
    expect(single.receipt).toMatchObject({ counts: { refused: 1 }, refused: [{ sourceId: 'x', reason: 'conflict' }] });
    // The deleted page isn't among the rows the lock returns: the sets differ, so it reads again,
    // finds the page gone and makes it again in the same save.
    expect(batched.gatherReads).toBe(2);
    expect(batched.receipt).not.toHaveProperty('counts.fallbacks');
    expect(batched.receipt).toMatchObject({
      outcome: 'succeeded',
      counts: { created: 1, unchanged: 2, refused: 0 },
    });
    expect(batched.tree).toEqual(single.tree);
    expect(batched.nodes).toEqual(single.nodes);
  });

  it('reads the target page again when a person renames it before the lock, and keeps every page in place', async () => {
    const ctx = await setup();
    const anchor = (await ctx.page('notion'))!;
    const before = await ctx.tree();
    const pause = pauseLockOf(anchor.id, async () => {
      const fresh = (await ctx.person.getPage({ id: anchor.id, read: 'all' }))!;
      await ctx.person.movePage({
        id: anchor.id,
        expectedVersion: fresh.version,
        parentId: fresh.parentId!,
        key: 'notes',
        provenance: { author: 'person' },
      });
    });
    const receipt = await ctx.run(ops);
    expect(pause.ran()).toBeDefined();
    expect(receipt).toMatchObject({
      outcome: 'succeeded',
      counts: { created: 0, updated: 0, moved: 0, unchanged: 3, refused: 0 },
    });
    expect(receipt).not.toHaveProperty('counts.fallbacks');
    expect((await ctx.page('notes'))!.id).toBe(anchor.id);
    expect(await ctx.page('notion')).toBeNull();
    const after: typeof before = {};
    const walk = async (id: string, keys: string[]) => {
      for (const child of (await ctx.person.listChildPages({ parentId: id, read: 'all' })).pages) {
        const path = [...keys, child.key!];
        after[path.join('/')] = { name: child.name, body: child.body, position: child.position };
        await walk(child.id, path);
      }
    };
    await walk(anchor.id, []);
    expect(after).toEqual(before);
  });

  it('makes the target page again when a person moves it into another scope before the lock', async () => {
    const ctx = await setup();
    const anchor = (await ctx.page('notion'))!;
    await ctx.knowledge.upsertPage({ scope: 'docs:other', path: 'home', name: 'Home' });
    const [other] = await ctx.person.getScopesByAddress(['docs:other']);
    const pause = pauseLockOf(anchor.id, async () => {
      const fresh = (await ctx.person.getPage({ id: anchor.id, read: 'all' }))!;
      await ctx.person.movePage({
        id: anchor.id,
        expectedVersion: fresh.version,
        parentId: other!.id,
        provenance: { author: 'person' },
      });
    });
    const receipt = await ctx.run(ops);
    expect(pause.ran()).toBeDefined();
    // Its items went with it: they are written again under a new target page at the configured path.
    expect(receipt).toMatchObject({ outcome: 'succeeded', counts: { created: 3, refused: 0 } });
    const made = (await ctx.page('notion'))!;
    expect(made.id).not.toBe(anchor.id);
    expect((await ctx.page('notion/agents/x'))!.body).toBe('body of x');
    const moved = (await ctx.person.getPage({ id: anchor.id, read: 'all' }))!;
    expect(moved.scopeId).toBe(other!.id);
  });

  it('reads twice on a flush that creates, so a child a person added before the lock keeps its place', async () => {
    const ctx = await setup();
    const agents = (await ctx.page('notion/agents'))!;
    const y = (await ctx.page('notion/agents/y'))!;
    const chains = vi.spyOn(PgKnowledgePages.prototype, 'getPageChains');
    const pause = pauseLockOf(agents.id, async () => {
      await ctx.person.createPage({
        parentId: agents.id,
        key: 'mine',
        name: 'Mine',
        body: '',
        provenance: { author: 'person' },
      });
    });
    const receipt = await ctx.run([...ops, at('z', ['agents', 'z'])]);
    expect(pause.ran()).toBeDefined();
    expect(receipt).toMatchObject({ outcome: 'succeeded', counts: { created: 1, refused: 0 } });
    expect(receipt).not.toHaveProperty('counts.fallbacks');
    // A create is no write in place: read, lock, read again, which finds the person's page.
    expect(saveReads(chains, y.id)).toBe(2);
    const tree = await ctx.tree();
    const order = Object.entries(tree)
      .filter(([path]) => path.split('/').length === 2)
      .sort(([, a], [, b]) => (a.position < b.position ? -1 : 1))
      .map(([path]) => path);
    expect(order).toEqual(['agents/x', 'agents/y', 'agents/mine', 'agents/z']);
  });

  // An older store's `lockPages` locks and returns nothing (its contract before versions were
  // returned). Core then has no versions to compare, so it reads again under the lock.
  it('reads again under the lock when the store returns no locked versions, by path and by parent', async () => {
    const ctx = await setup();
    const byParent: KnowledgeImporterOp = {
      op: 'upsert',
      item: { sourceId: 'p', parent: 'a', title: 'P', body: 'body of p' } as KnowledgeImportItem,
    };
    expect(await ctx.run([...ops, byParent])).toMatchObject({ outcome: 'succeeded', counts: { created: 1 } });
    const before = await ctx.tree();
    const lockPages = PgKnowledgePages.prototype.lockPages;
    vi.spyOn(PgKnowledgePages.prototype, 'lockPages').mockImplementation(async function (
      this: PgKnowledgePages,
      ids: string[],
    ) {
      await lockPages.call(this, ids);
      return undefined as unknown as { id: string; version: number }[];
    });
    const chains = vi.spyOn(PgKnowledgePages.prototype, 'getPageChains');
    const y = (await ctx.page('notion/agents/y'))!;
    const receipt = await ctx.run([...ops, byParent]);
    expect(receipt).toMatchObject({ outcome: 'succeeded', counts: { created: 0, updated: 0, refused: 0 } });
    expect(receipt).not.toHaveProperty('counts.fallbacks');
    expect(saveReads(chains, y.id)).toBe(2);
    vi.restoreAllMocks();
    expect(await ctx.tree()).toEqual(before);
  });
});
