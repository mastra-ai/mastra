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
