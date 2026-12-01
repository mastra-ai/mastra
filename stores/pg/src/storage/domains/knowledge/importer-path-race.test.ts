import { Knowledge, KnowledgeImporter } from '@mastra/core/knowledge';
import type { KnowledgeImporterContext, KnowledgeImporterOp, KnowledgeImportItem } from '@mastra/core/knowledge';
import { Pool } from 'pg';
import { afterAll, afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { PostgresStore } from '../../index';
import { connectionString as defaultConnectionString } from '../../test-utils';

import { PgKnowledgeImporters } from './importers';
import { PgKnowledgePages } from './pages';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const pool = new Pool({ connectionString: process.env.KNOWLEDGE_PG_URL ?? defaultConnectionString });
const schemaName = `knowledge_importer_path_race_${process.pid}`;
// A move that waits on the flush's locks would wait for ever (the flush waits on it): fail instead.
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

/**
 * A path item reads the page at each prefix of its path, then locks it and reads it again (path
 * placement §3.1, §3.3). A person who moves that page out of the target between the read and the
 * lock takes it off the path: the item must not land under it, or take it over, where it went.
 */
describe('path items when a person moves a page on the path out of the target while the flush reads it', () => {
  async function setup() {
    await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    await pool.query(`CREATE SCHEMA "${schemaName}"`);
    const storage = new PostgresStore({ id: 'importer-path-race', pool, schemaName });
    let ops: KnowledgeImporterOp[] = [];
    class Notes extends KnowledgeImporter({ id: 'notes', label: 'Notes' }) {
      async import(ctx: KnowledgeImporterContext<Record<string, never>, never>) {
        for (const op of ops) if (op.op === 'upsert') await ctx.items.upsert(op.item);
      }
    }
    const knowledge = new Knowledge({
      scopes: { 'docs:$orgId': {} },
      storage,
      importers: [new Notes({ id: 'a', target: 'docs:acme#notion' })],
    });
    const run = (next: KnowledgeImporterOp[]) => {
      ops = next;
      return knowledge.importers!.run('a');
    };
    const store = await knowledge.getStorage();
    const page = async (path: string) => {
      const [scope] = await store.getScopesByAddress(['docs:acme']);
      return store.getPageByPath({ scopeId: scope!.id, path: path.split('/'), read: 'all' });
    };
    // A's folder `agents`, made for c0's path.
    expect(await run([at('c0', ['agents', 'c0'])])).toMatchObject({ outcome: 'succeeded' });
    const folder = (await page('notion/agents'))!;
    // The person writes through their own store, outside A's open transaction.
    const person = (await new PostgresStore({ id: 'importer-path-race-person', pool: personPool, schemaName }).getStore(
      'knowledge',
    ))!;
    // A person's page outside the target: moving a page there locks only the page and its new parent,
    // never the anchor the flush holds.
    const [scope] = await person.getScopesByAddress(['docs:acme']);
    const elsewhere = await person.createPage({
      parentId: scope!.id,
      key: 'elsewhere',
      name: 'Elsewhere',
      body: '',
      provenance: { author: 'person' },
    });
    const moveAway = async () => {
      const fresh = (await person.getPage({ id: folder.id, read: 'all' }))!;
      await person.movePage({
        id: folder.id,
        expectedVersion: fresh.version,
        parentId: elsewhere.id,
        provenance: { author: 'person' },
      });
    };
    const children = async (id: string) =>
      (await store.listChildPages({ parentId: id, read: 'all' })).pages.map(child => child.key);
    return { run, page, store, folder, moveAway, children };
  }

  /** Holds A's first `lockPages` call that names the folder until the person's move commits. */
  function pauseLockOf(folderId: string, during: () => Promise<void>) {
    const lockPages = PgKnowledgePages.prototype.lockPages;
    let held = false;
    let moved: Promise<void> | undefined;
    vi.spyOn(PgKnowledgePages.prototype, 'lockPages').mockImplementation(async function (
      this: PgKnowledgePages,
      ids: string[],
    ) {
      if (!held && ids.includes(folderId)) {
        held = true;
        moved = during();
        await moved;
      }
      return lockPages.call(this, ids);
    });
    return { moved: () => moved };
  }

  function perOpPath() {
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

  it('refuses a child, op by op, whose folder a person moved away before the flush locked it', async () => {
    perOpPath();
    const { run, page, folder, moveAway, children } = await setup();
    const pause = pauseLockOf(folder.id, moveAway);
    const outcome = await run([at('t', ['agents', 'tools'])]);
    expect(pause.moved()).toBeDefined();
    expect(outcome).toMatchObject({
      outcome: 'succeeded',
      counts: { created: 0, refused: 1 },
      refused: [{ sourceId: 't', reason: 'conflict' }],
    });
    expect((await page('elsewhere/agents'))!.id).toBe(folder.id);
    expect(await children(folder.id)).toEqual(['c0']);
    expect(await page('notion/agents')).toBeNull();
  });

  it('refuses, op by op, to take over a folder a person moved off the path before the flush locked it', async () => {
    perOpPath();
    const { run, page, store, folder, moveAway } = await setup();
    const pause = pauseLockOf(folder.id, moveAway);
    const outcome = await run([at('a', ['agents'])]);
    expect(pause.moved()).toBeDefined();
    expect(outcome).toMatchObject({
      outcome: 'succeeded',
      counts: { created: 0, updated: 0, refused: 1 },
      refused: [{ sourceId: 'a', reason: 'occupied' }],
    });
    expect((await page('elsewhere/agents'))!).toMatchObject({ id: folder.id, name: 'agents', body: '' });
    expect(await store.importers!.getNode('a', '~path:agents')).toMatchObject({ pageId: folder.id });
    expect(await store.importers!.getNode('a', 'a')).toBeNull();
  });

  it('places a child batched at its path afresh when a person moved the folder away before the gather locked it', async () => {
    const { run, page, folder, moveAway, children } = await setup();
    const writes = vi.spyOn(PgKnowledgePages.prototype, 'applyPageWrites');
    const pause = pauseLockOf(folder.id, moveAway);
    const outcome = await run([at('t', ['agents', 'tools'])]);
    expect(pause.moved()).toBeDefined();
    expect(writes).toHaveBeenCalled();
    // The read under the lock finds the path empty: a new folder, and the child in it.
    expect(outcome).toMatchObject({ outcome: 'succeeded', counts: { created: 2, refused: 0 } });
    expect(outcome).not.toHaveProperty('counts.fallbacks');
    const made = (await page('notion/agents'))!;
    expect(made.id).not.toBe(folder.id);
    expect(await children(made.id)).toEqual(['tools']);
    expect(await children(folder.id)).toEqual(['c0']);
  });
});
