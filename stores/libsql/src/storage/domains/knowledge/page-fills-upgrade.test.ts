import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createClient } from '@libsql/client';
import { Knowledge, KnowledgeImporter } from '@mastra/core/knowledge';
import type { KnowledgeImporterContext } from '@mastra/core/knowledge';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';

import { KnowledgeLibSQL, LibSQLStore } from '../../index';

vi.setConfig({ testTimeout: 60_000 });

const TABLE = 'mastra_knowledge_importer_page_fills';
const INDEXES = ['idx_kimp_page_fills_waiting', 'idx_kimp_page_fills_reported'];
const dir = mkdtempSync(join(tmpdir(), 'knowledge-page-fills-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let count = 0;
const newUrl = () => `file:${join(dir, `${count++}.db`)}`;
let url: string;
beforeEach(() => {
  url = newUrl();
});

async function sql(database: string, ...statements: string[]) {
  const client = createClient({ url: database });
  try {
    let rows: Record<string, unknown>[] = [];
    for (const statement of statements) rows = (await client.execute(statement)).rows.map(row => ({ ...row }));
    return rows;
  } finally {
    client.close();
  }
}

/** Opens the database the way an app does: storage init creates or upgrades what it may. */
async function open(database = url) {
  const store = new LibSQLStore({ id: 'page-fills', url: database });
  await store.initKnowledge();
  return (await store.getStore('knowledge')) as KnowledgeLibSQL;
}

/** A database from before the table: everything else is in place. */
async function openExisting(database = url) {
  await open(database);
  await sql(database, `DROP TABLE IF EXISTS "${TABLE}"`);
}

const layout = (database = url) =>
  sql(database, 'SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name');
const waiting = `INSERT INTO "${TABLE}" (pageId, owner, bindingId, sourceId, token, bodyHash, state) VALUES ('p', 'core', 'b', 's', 't', 'h', 'waiting')`;

/** Runs one import over the database and returns what it reported and stored. */
async function runImport(database: string, items: { sourceId: string; body: string }[]) {
  class Notes extends KnowledgeImporter({ id: 'notes', label: 'Notes' }) {
    async import(ctx: KnowledgeImporterContext<Record<string, never>, never>) {
      await ctx.items.declare({ sourceId: 'folder', title: 'Folder' });
      for (const item of items) await ctx.items.upsert({ ...item, title: item.sourceId, parent: 'folder' });
    }
  }
  const knowledge = new Knowledge({
    scopes: { 'docs:$orgId': {} },
    storage: new LibSQLStore({ id: 'page-fills-import', url: database }),
    importers: [new Notes({ id: 'b1', target: 'docs:acme#notes' })],
  });
  const { outcome, counts } = await knowledge.importers!.run('b1');
  const pages = await sql(
    database,
    'SELECT name, "key", body, version, depth FROM mastra_knowledge_pages ORDER BY depth, name',
  );
  return { outcome, counts, pages };
}

it.each(['init', 'reset'])('allows text saves and deletes after page %s without importer setup', async action => {
  if (action === 'reset') await openExisting();
  const knowledge = new LibSQLStore({ id: 'pages', url, disableInit: true }).stores.knowledge!;
  if (action === 'reset') await knowledge.dangerouslyReset();
  else await knowledge.init();
  const provenance = { author: 'host' };
  const { scope } = await knowledge.materializeScope({
    address: 'org:acme',
    declaration: 'org:$orgId',
    name: 'Acme',
    provenance,
  });
  const page = await knowledge.createPage({ parentId: scope.id, name: 'Page', provenance });
  const saved = await knowledge.updatePage({ id: page.id, expectedVersion: page.version, body: 'Saved', provenance });
  await knowledge.deletePage({ id: page.id, expectedVersion: saved.version, deletedBy: 'host' });
  expect((await layout()).map(row => row.name)).toEqual(expect.arrayContaining(INDEXES));
});

it.each(['clear', 'reset'])('can %s before setup adds the page fills table', async action => {
  await openExisting();
  const knowledge = new LibSQLStore({ id: 'reset', url }).stores.knowledge!;
  if (action === 'clear') await knowledge.importers!.dangerouslyClearAll();
  else await knowledge.dangerouslyReset();
});

it('gives a new database the table with its importer tables', async () => {
  await open();
  expect((await layout()).map(row => row.name)).toContain(TABLE);
});

it('opens an existing database and brings it to the layout of a new one, and keeps its rows when run again', async () => {
  const fresh = newUrl();
  await open(fresh);
  await openExisting();

  await open();
  const upgraded = await layout();
  expect(upgraded).toEqual(await layout(fresh));

  await sql(url, waiting);
  await open();
  expect(await layout()).toEqual(upgraded);
  expect(await sql(url, `SELECT pageId FROM "${TABLE}"`)).toEqual([{ pageId: 'p' }]);
  expect((await layout()).map(row => row.name)).toContain(TABLE);
});

it('opens from two processes at once', async () => {
  await openExisting();
  const workers = Array.from({ length: 2 }, () =>
    fork(new URL('./page-fills-upgrade.fixture.mts', import.meta.url), [url], { execArgv: ['--import', 'tsx'] }),
  );
  await Promise.all(workers.map(worker => once(worker, 'message')));
  const results = workers.map(worker => once(worker, 'message'));
  const exits = workers.map(worker => once(worker, 'exit'));
  for (const worker of workers) worker.send('upgrade');
  expect((await Promise.all(results)).map(([message]) => message)).toEqual(['upgraded', 'upgraded']);
  expect((await Promise.all(exits)).map(([code]) => code)).toEqual([0, 0]);
  expect((await layout()).map(row => row.name)).toContain(TABLE);
});

it.each(INDEXES)('creates the missing index %s on open', async index => {
  await open();
  await sql(url, `DROP INDEX "${index}"`);
  await open();
  expect((await layout()).map(row => row.name)).toContain(index);
});

it('takes one waiting page for each source item, whatever happened to its earlier pages', async () => {
  await open();
  const add = (page: string, state: string) =>
    sql(
      url,
      `INSERT INTO "${TABLE}" (pageId, owner, bindingId, sourceId, token, bodyHash, state) VALUES ('${page}', 'core', 'b', 's', '${page}', 'h', '${state}')`,
    );
  await add('edited', 'edited');
  await add('gone', 'unavailable');
  await add('current', 'waiting');
  await expect(add('second', 'waiting')).rejects.toThrow('UNIQUE');
});

it('includes the table in the exported importer SQL', () => {
  expect(KnowledgeLibSQL.getImportersExportDDL().join('\n')).toContain(TABLE);
});

it('runs existing importers the same after a reopen', async () => {
  const control = newUrl();
  await openExisting(control);
  await openExisting();
  const first = [
    { sourceId: 'a', body: 'one' },
    { sourceId: 'b', body: 'two' },
  ];
  expect(await runImport(url, first)).toEqual(await runImport(control, first));

  await open();
  const second = [
    { sourceId: 'a', body: 'changed' },
    { sourceId: 'c', body: 'three' },
  ];
  const upgraded = await runImport(url, second);
  expect(upgraded).toEqual(await runImport(control, second));
  expect(upgraded).toMatchObject({ outcome: 'succeeded', counts: { created: 1, updated: 1 } });
});

it('empties the table when Knowledge is reset or its importers are cleared', async () => {
  const knowledge = await open();
  const rows = () => sql(url, `SELECT pageId FROM "${TABLE}"`);
  await sql(url, waiting);
  await knowledge.importers!.dangerouslyClearAll();
  expect(await rows()).toEqual([]);
  await sql(url, waiting);
  await knowledge.dangerouslyReset();
  expect(await rows()).toEqual([]);
});

/** Saves a page before its text. */
async function waitingPage(knowledge: KnowledgeLibSQL) {
  const who = { author: 'importer:b1' };
  const { scope } = await knowledge.materializeScope({
    address: 'docs:acme',
    declaration: 'docs:$orgId',
    name: 'Docs',
    provenance: who,
  });
  const queue = { owner: 'core', bindingId: 'b1' };
  const wait = (token: string) =>
    knowledge.transaction(async tx => {
      const page = await tx.createPage({ parentId: scope.id, name: token, body: '', provenance: who });
      await tx.importers!.declarePageFills!({ ...queue, pages: [{ pageId: page.id, sourceId: 's', token }] });
      return page;
    });
  const fill = (pageId: string, token: string) =>
    knowledge.transaction(async tx => {
      const [state] = await tx.importers!.lockPageFills!({ ...queue, pages: [{ pageId, token }] });
      if (state === 'waiting') {
        const { version } = (await tx.getPage({ id: pageId, read: 'all' }))!;
        await tx.updatePage({ id: pageId, expectedVersion: version, body: 'From the source.', provenance: who });
      }
      if (state !== 'stale') await tx.importers!.dropPageFills!([pageId]);
      return state === 'waiting' ? 'filled' : state;
    });
  return { wait, fill };
}

it('keeps text saved by a version that does not know the table, even after a move', async () => {
  const knowledge = await open();
  const { wait, fill } = await waitingPage(knowledge);
  const page = await wait('one');
  // That version writes the page and leaves the waiting row as it is.
  await sql(
    url,
    `UPDATE mastra_knowledge_pages SET body = 'Saved by an older version.', version = version + 1 WHERE id = '${page.id}'`,
  );
  const saved = (await knowledge.getPage({ id: page.id, read: 'all' }))!;
  const folder = await knowledge.createPage({
    parentId: page.parentId!,
    name: 'Folder',
    provenance: { author: 'ada' },
  });
  await knowledge.movePage({
    id: page.id,
    expectedVersion: saved.version,
    parentId: folder.id,
    provenance: { author: 'ada' },
  });
  expect(await fill(page.id, 'one')).toBe('edited');
  expect((await knowledge.getPage({ id: page.id, read: 'all' }))!.body).toBe('Saved by an older version.');
});

it('lets a source item wait again after a version that does not know the table deleted its page', async () => {
  const knowledge = await open();
  const { wait, fill } = await waitingPage(knowledge);
  const page = await wait('one');
  await sql(url, `UPDATE mastra_knowledge_pages SET deletedAt = '2026-01-01T00:00:00.000Z' WHERE id = '${page.id}'`);
  expect((await knowledge.importers!.listPageFills!({ owner: 'core', bindingId: 'b1' })).items).toEqual([]);
  const again = await wait('two');
  expect(await fill(page.id, 'one')).toBe('stale');
  expect(await fill(again.id, 'two')).toBe('filled');
});
