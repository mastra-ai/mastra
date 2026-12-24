import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createClient } from '@libsql/client';
import {
  Knowledge,
  KnowledgeImporter,
  createKnowledgeImporterHost,
  knowledgeImporterFlushDigest,
} from '@mastra/core/knowledge';
import type { KnowledgeImporterContext, KnowledgeImporterOp } from '@mastra/core/knowledge';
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

it('gives a new database the table with its importer tables', async () => {
  const knowledge = await open();
  await expect(knowledge.verifyPageFills()).resolves.toBeUndefined();
  expect((await layout()).map(row => row.name)).toContain(TABLE);
});

it('leaves the schema of an existing database unchanged when a store opens', async () => {
  await openExisting();
  const before = await layout();
  await open();
  await open();
  expect(await layout()).toEqual(before);
  expect(before.map(row => row.name)).not.toContain(TABLE);
});

it('names the store and the exact upgrade call when the table is missing', async () => {
  await openExisting();
  const error = await (await open()).verifyPageFills().catch((e: Error) => e);
  expect(error).toBeInstanceOf(Error);
  const { message } = error as Error;
  expect(message).toContain(`KnowledgeLibSQL (${url})`);
  expect(message).toContain(`await KnowledgeLibSQL.migrateKnowledgePageFills({ url: "${url}" })`);
  expect(message).toContain('KnowledgeLibSQL.getPageFillsExportDDL()');
});

it('names a remote database without its credentials', async () => {
  await openExisting();
  const client = createClient({ url });
  const remote = new KnowledgeLibSQL({ client, databaseUrl: 'libsql://user:hunter2@db.example.com?authToken=hunter2' });
  const { message } = (await remote.verifyPageFills().catch((e: Error) => e)) as Error;
  client.close();
  expect(message).toContain('migrateKnowledgePageFills({ url: "libsql://db.example.com", authToken })');
  expect(message).not.toContain('hunter2');
});

it('upgrades an existing database to the layout of a new one, and keeps its rows when run again', async () => {
  const fresh = newUrl();
  await open(fresh);
  await openExisting();

  await KnowledgeLibSQL.migrateKnowledgePageFills({ url });
  const upgraded = await layout();
  expect(upgraded).toEqual(await layout(fresh));

  await sql(url, waiting);
  await KnowledgeLibSQL.migrateKnowledgePageFills({ url });
  expect(await layout()).toEqual(upgraded);
  expect(await sql(url, `SELECT pageId FROM "${TABLE}"`)).toEqual([{ pageId: 'p' }]);
  await expect((await open()).verifyPageFills()).resolves.toBeUndefined();
});

it('upgrades from two processes at once', async () => {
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
  await expect((await open()).verifyPageFills()).resolves.toBeUndefined();
});

it.each(INDEXES)('treats a table without the index %s as unsupported until the upgrade runs again', async index => {
  const knowledge = await open();
  await sql(url, `DROP INDEX "${index}"`);
  await expect(knowledge.verifyPageFills()).rejects.toThrow('migrateKnowledgePageFills');
  await open();
  await expect(knowledge.verifyPageFills()).rejects.toThrow('migrateKnowledgePageFills');
  await KnowledgeLibSQL.migrateKnowledgePageFills({ url });
  await expect(knowledge.verifyPageFills()).resolves.toBeUndefined();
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

it('refuses a table with other columns, and changes nothing in it', async () => {
  const knowledge = await open();
  await sql(url, `ALTER TABLE "${TABLE}" DROP COLUMN bodyHash`);
  const before = await layout();
  await expect(knowledge.verifyPageFills()).rejects.toThrow('bodyHash');
  await expect(KnowledgeLibSQL.migrateKnowledgePageFills({ url })).rejects.toThrow('bodyHash');
  expect(await layout()).toEqual(before);
});

it.each([
  ['the primary key', 'primary key', (ddl: string) => ddl.replace('PRIMARY KEY', 'NOT NULL')],
  ['the unique rule', INDEXES[0]!, (ddl: string) => ddl.replace('CREATE UNIQUE INDEX', 'CREATE INDEX')],
])('refuses a table without %s, and changes nothing in it', async (_, missing, change) => {
  await openExisting();
  // Without the last index, so the upgrade still has something to add.
  const changed = KnowledgeLibSQL.getPageFillsExportDDL().slice(0, 2).map(change);
  expect(changed).not.toEqual(KnowledgeLibSQL.getPageFillsExportDDL().slice(0, 2));
  await sql(url, ...changed);
  const before = await layout();
  await expect((await open()).verifyPageFills()).rejects.toThrow(missing);
  await expect(KnowledgeLibSQL.migrateKnowledgePageFills({ url })).rejects.toThrow(missing);
  expect(await layout()).toEqual(before);
});

it.each(['libsql://user:hunter2@db.example.com', 'libsql//db.example.com?authToken=hunter2'])(
  'refuses a URL it cannot use without repeating its login: %s',
  async badUrl => {
    const error = await KnowledgeLibSQL.migrateKnowledgePageFills({ url: badUrl }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain('LibSQL database URL');
    for (let e = error; e instanceof Error; e = e.cause) expect(`${e.message} ${e.stack}`).not.toContain('hunter2');
  },
);

it('works from the exported SQL alone, for an app that cannot change tables', async () => {
  await openExisting();
  for (let i = 0; i < 2; i++) await sql(url, ...KnowledgeLibSQL.getPageFillsExportDDL());
  const exported = await layout();
  const store = new LibSQLStore({ id: 'app', url, disableInit: true });
  await expect(((await store.getStore('knowledge')) as KnowledgeLibSQL).verifyPageFills()).resolves.toBeUndefined();
  expect(await layout()).toEqual(exported);
});

it('keeps the table out of the importer SQL people already run', () => {
  expect(KnowledgeLibSQL.getImportersExportDDL().join('\n')).not.toContain(TABLE);
});

it('runs existing importers the same before and after the upgrade', async () => {
  const never = newUrl();
  await openExisting(never);
  await openExisting();
  const first = [
    { sourceId: 'a', body: 'one' },
    { sourceId: 'b', body: 'two' },
  ];
  expect(await runImport(url, first)).toEqual(await runImport(never, first));

  await KnowledgeLibSQL.migrateKnowledgePageFills({ url });
  const second = [
    { sourceId: 'a', body: 'changed' },
    { sourceId: 'c', body: 'three' },
  ];
  const upgraded = await runImport(url, second);
  expect(upgraded).toEqual(await runImport(never, second));
  expect(upgraded).toMatchObject({ outcome: 'succeeded', counts: { created: 1, updated: 1 } });
});

it('offers tree-first imports only once the database is upgraded', async () => {
  await openExisting();
  const offered: boolean[] = [];
  class Notes extends KnowledgeImporter({ id: 'notes', label: 'Notes' }) {
    async import(ctx: KnowledgeImporterContext<Record<string, never>, never>) {
      offered.push(!!ctx.items.bodies);
    }
  }
  const binding = { id: 'b1', importer: 'notes', target: 'docs:acme#notes', settings: {}, credentials: {} };
  const start = () => {
    const knowledge = new Knowledge({
      scopes: { 'docs:$orgId': {} },
      storage: new LibSQLStore({ id: 'page-fills-tree', url }),
      importers: [new Notes({ id: 'b1', target: 'docs:acme#notes' })],
    });
    return { knowledge, host: createKnowledgeImporterHost(knowledge, { bindings: [binding] }) };
  };
  const { knowledge, host } = start();
  await knowledge.importers!.run('b1');

  // A client that sends the ops anyway is refused, and its seq stays free.
  const started = await host.startRun('b1');
  if (started.status !== 'started') throw new Error('not started');
  const { runId, generation } = started;
  const send = async (ops: KnowledgeImporterOp[]) =>
    host.flush({ runId, generation, seq: 1, digest: await knowledgeImporterFlushDigest({ ops }), ops });
  const item = { sourceId: 'a', title: 'A' };
  await expect(send([{ op: 'declareBody', item }])).rejects.toMatchObject({ code: 'unsupported' });
  await expect(host.listBodies!({ runId, generation })).rejects.toMatchObject({ code: 'unsupported' });
  await expect(send([{ op: 'declare', item }])).resolves.toMatchObject({ created: 1 });
  await host.finishRun({ runId, generation, outcome: 'succeeded', backlog: false, lastSeq: 1 });

  await KnowledgeLibSQL.migrateKnowledgePageFills({ url });
  await knowledge.importers!.run('b1');
  expect(offered).toEqual([false, true]);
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

/** Saves a page before its text, on a store opened before the upgrade ran. */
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
  await openExisting();
  const knowledge = await open();
  const { wait, fill } = await waitingPage(knowledge);
  await expect(wait('one')).rejects.toThrow('verifyPageFills()');
  await KnowledgeLibSQL.migrateKnowledgePageFills({ url });
  // The store opened before the upgrade sees the table without reopening.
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

it('saves and deletes pages as before on a database without the table', async () => {
  await openExisting();
  const knowledge = await open();
  const who = { author: 'ada' };
  const { scope } = await knowledge.materializeScope({
    address: 'docs:acme',
    declaration: 'docs:$orgId',
    name: 'Docs',
    provenance: who,
  });
  const page = await knowledge.createPage({ parentId: scope.id, name: 'Page', provenance: who });
  const saved = await knowledge.updatePage({ id: page.id, expectedVersion: 1, body: 'Text.', provenance: who });
  expect(saved.body).toBe('Text.');
  await knowledge.applyPageWrites({
    writes: [{ op: 'update', id: page.id, scopeId: page.scopeId, expectedVersion: 2, body: 'More.', provenance: who }],
  });
  await knowledge.deletePage({ id: page.id, expectedVersion: 3, deletedBy: 'ada' });
  expect((await knowledge.getPage({ id: page.id, read: 'all' }))?.deletedAt).toBeInstanceOf(Date);
});
