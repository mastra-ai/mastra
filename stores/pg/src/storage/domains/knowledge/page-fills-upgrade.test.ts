import { fork } from 'node:child_process';
import { once } from 'node:events';

import { Knowledge, KnowledgeImporter } from '@mastra/core/knowledge';
import type { KnowledgeImporterContext } from '@mastra/core/knowledge';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';

import { KnowledgePG, PostgresStore } from '../../index';
import { connectionString as defaultConnectionString } from '../../test-utils';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const connectionString = process.env.KNOWLEDGE_PG_URL ?? defaultConnectionString;
const pool = new Pool({ connectionString });
const TABLE = 'mastra_knowledge_importer_page_fills';
const INDEXES = [`${TABLE}_reported`, `${TABLE}_waiting`];

let schemaName: string;
let count = 0;
const created: string[] = [];
async function createSchema() {
  const name = `knowledge_page_fills_${process.pid}_${count++}`;
  created.push(name);
  await pool.query(`DROP SCHEMA IF EXISTS "${name}" CASCADE; CREATE SCHEMA "${name}"`);
  return name;
}
beforeEach(async () => {
  schemaName = await createSchema();
});
afterEach(async () => {
  for (const name of created.splice(0)) await pool.query(`DROP SCHEMA IF EXISTS "${name}" CASCADE`);
});
afterAll(() => pool.end());

/** Opens the schema the way an app does: storage init creates or upgrades what it may. */
async function open(schema = schemaName) {
  const store = new PostgresStore({ id: 'page-fills', pool, schemaName: schema });
  await store.initKnowledge();
  return (await store.getStore('knowledge')) as KnowledgePG;
}

/** A database from before the table: everything else is in place. */
async function openExisting(schema = schemaName) {
  await open(schema);
  await pool.query(`DROP TABLE IF EXISTS "${schema}"."${TABLE}"`);
}

async function layout(schema = schemaName) {
  const columns = await pool.query(
    `SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = $1 ORDER BY 1, 2`,
    [schema],
  );
  const indexes = await pool.query(
    `SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = $1 ORDER BY 2`,
    [schema],
  );
  const constraints = await pool.query(
    `SELECT conname, pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE connamespace = $1::regnamespace ORDER BY 1`,
    [`"${schema}"`],
  );
  return { columns: columns.rows, indexes: indexes.rows, constraints: constraints.rows };
}

const tableNames = (of: Awaited<ReturnType<typeof layout>>) => new Set(of.columns.map(row => row.table_name));

/** Runs one import over `schema` and returns what it reported and stored. */
async function runImport(schema: string, items: { sourceId: string; body: string }[]) {
  class Notes extends KnowledgeImporter({ id: 'notes', label: 'Notes' }) {
    async import(ctx: KnowledgeImporterContext<Record<string, never>, never>) {
      await ctx.items.declare({ sourceId: 'folder', title: 'Folder' });
      for (const item of items) await ctx.items.upsert({ ...item, title: item.sourceId, parent: 'folder' });
    }
  }
  const knowledge = new Knowledge({
    scopes: { 'docs:$orgId': {} },
    storage: new PostgresStore({ id: 'page-fills-import', pool, schemaName: schema }),
    importers: [new Notes({ id: 'b1', target: 'docs:acme#notes' })],
  });
  const { outcome, counts } = await knowledge.importers!.run('b1');
  const pages = await pool.query(
    `SELECT "name", "key", "body", "version", "depth" FROM "${schema}".mastra_knowledge_pages ORDER BY "depth", "name"`,
  );
  return { outcome, counts, pages: pages.rows };
}

it.each(['init', 'reset', 'export'])(
  'allows text saves and deletes after page %s without importer setup',
  async action => {
    if (action === 'reset') await openExisting();
    const knowledge = new PostgresStore({ id: 'pages', pool, schemaName, disableInit: true }).stores.knowledge!;
    if (action === 'reset') await knowledge.dangerouslyReset();
    else if (action === 'export') await pool.query(KnowledgePG.getExportDDL(schemaName).join('\n'));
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
    expect((await layout()).indexes.map(row => row.indexname)).toEqual(expect.arrayContaining(INDEXES));
  },
);

it.each(['clear', 'reset'])('can %s before setup adds the page fills table', async action => {
  await openExisting();
  const knowledge = new PostgresStore({ id: 'reset', pool, schemaName }).stores.knowledge!;
  if (action === 'clear') await knowledge.importers!.dangerouslyClearAll();
  else await knowledge.dangerouslyReset();
});

it('gives a new database the table with its importer tables', async () => {
  await open();
  expect(tableNames(await layout())).toContain(TABLE);
});

it('opens an existing database and brings it to the layout of a new one, and keeps its rows when run again', async () => {
  const fresh = await createSchema();
  await open(fresh);
  await openExisting();
  const before = await layout();

  await open();
  const upgraded = await layout();
  const rows = (of: Awaited<ReturnType<typeof layout>>) => Object.values(of).flat();
  const isTable = (row: unknown) => JSON.stringify(row).includes(TABLE);
  const table = (of: Awaited<ReturnType<typeof layout>>, name: string) =>
    JSON.stringify(rows(of).filter(isTable)).replaceAll(name, 'schema');
  expect(table(upgraded, schemaName)).toBe(table(await layout(fresh), fresh));
  expect(rows(upgraded).filter(row => !isTable(row))).toEqual(rows(before));

  await pool.query(
    `INSERT INTO "${schemaName}"."${TABLE}" (page_id, owner, binding_id, source_id, token, body_hash, state) VALUES ('p', 'core', 'b', 's', 't', 'h', 'waiting')`,
  );
  await open();
  expect(await layout()).toEqual(upgraded);
  expect((await pool.query(`SELECT page_id FROM "${schemaName}"."${TABLE}"`)).rows).toEqual([{ page_id: 'p' }]);
  expect(tableNames(await layout())).toContain(TABLE);
});

it('opens from two processes at once', async () => {
  await openExisting();
  const workers = Array.from({ length: 2 }, () =>
    fork(new URL('./page-fills-upgrade.fixture.mts', import.meta.url), [schemaName], {
      execArgv: ['--import', 'tsx'],
      env: { ...process.env, KNOWLEDGE_PG_URL: connectionString },
    }),
  );
  await Promise.all(workers.map(worker => once(worker, 'message')));
  const results = workers.map(worker => once(worker, 'message'));
  const exits = workers.map(worker => once(worker, 'exit'));
  for (const worker of workers) worker.send('upgrade');
  expect((await Promise.all(results)).map(([message]) => message)).toEqual(['upgraded', 'upgraded']);
  expect((await Promise.all(exits)).map(([code]) => code)).toEqual([0, 0]);
  expect(tableNames(await layout())).toContain(TABLE);
});

it('adds the table while writes to every existing Knowledge table are uncommitted', async () => {
  await openExisting();
  const writer = await pool.connect();
  try {
    await writer.query('BEGIN');
    const { rows } = await writer.query(
      `SELECT format('DELETE FROM %I.%I WHERE false', schemaname, tablename) AS sql FROM pg_tables WHERE schemaname=$1 AND starts_with(tablename,'mastra_knowledge_')`,
      [schemaName],
    );
    expect(rows.length).toBeGreaterThan(1);
    for (const { sql } of rows) await writer.query(sql);
    const store = new PostgresStore({ id: 'opening', pool, schemaName, knowledgeSetupLockTimeoutMs: 200 });
    await store.initKnowledge();
    expect(tableNames(await layout())).toContain(TABLE);
    for (const { sql } of rows) await writer.query(sql);
  } finally {
    await writer.query('ROLLBACK');
    writer.release();
  }
});

it.each(INDEXES)('creates the missing index %s on open', async index => {
  await open();
  await pool.query(`DROP INDEX "${schemaName}"."${index}"`);
  await open();
  expect((await layout()).indexes.map(row => row.indexname)).toContain(index);
});

it('takes one waiting page for each source item, whatever happened to its earlier pages', async () => {
  await open();
  const add = (page: string, state: string) =>
    pool.query(
      `INSERT INTO "${schemaName}"."${TABLE}" (page_id, owner, binding_id, source_id, token, body_hash, state) VALUES ($1, 'core', 'b', 's', $1, 'h', $2)`,
      [page, state],
    );
  await add('edited', 'edited');
  await add('gone', 'unavailable');
  await add('current', 'waiting');
  await expect(add('second', 'waiting')).rejects.toThrow('unique');
});

it('includes the table in the exported importer SQL', () => {
  expect(KnowledgePG.getImportersExportDDL(schemaName).join('\n')).toContain(TABLE);
});

it('runs existing importers the same after a reopen', async () => {
  const control = await createSchema();
  await openExisting(control);
  await openExisting();
  const first = [
    { sourceId: 'a', body: 'one' },
    { sourceId: 'b', body: 'two' },
  ];
  expect(await runImport(schemaName, first)).toEqual(await runImport(control, first));

  await open();
  const second = [
    { sourceId: 'a', body: 'changed' },
    { sourceId: 'c', body: 'three' },
  ];
  const upgraded = await runImport(schemaName, second);
  expect(upgraded).toEqual(await runImport(control, second));
  expect(upgraded).toMatchObject({ outcome: 'succeeded', counts: { created: 1, updated: 1 } });
});

it('empties the table when Knowledge is reset or its importers are cleared', async () => {
  const knowledge = await open();
  const add = () =>
    pool.query(
      `INSERT INTO "${schemaName}"."${TABLE}" (page_id, owner, binding_id, source_id, token, body_hash, state) VALUES ('p', 'core', 'b', 's', 't', 'h', 'waiting')`,
    );
  const rows = async () => (await pool.query(`SELECT 1 FROM "${schemaName}"."${TABLE}"`)).rowCount;
  await add();
  await knowledge.importers!.dangerouslyClearAll();
  expect(await rows()).toBe(0);
  await add();
  await knowledge.dangerouslyReset();
  expect(await rows()).toBe(0);
});
