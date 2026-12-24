import { fork } from 'node:child_process';
import { once } from 'node:events';

import {
  Knowledge,
  KnowledgeImporter,
  createKnowledgeImporterHost,
  knowledgeImporterFlushDigest,
} from '@mastra/core/knowledge';
import type { KnowledgeImporterContext, KnowledgeImporterOp } from '@mastra/core/knowledge';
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

it('gives a new database the table with its importer tables', async () => {
  const knowledge = await open();
  await expect(knowledge.verifyPageFills()).resolves.toBeUndefined();
  expect(tableNames(await layout())).toContain(TABLE);
});

it('leaves the schema of an existing database unchanged when a store opens', async () => {
  await openExisting();
  const before = await layout();
  await open();
  await open();
  expect(await layout()).toEqual(before);
  expect(tableNames(before)).not.toContain(TABLE);
});

it('names the store and the exact upgrade call when the table is missing', async () => {
  await openExisting();
  const knowledge = await open();
  const error = await knowledge.verifyPageFills().catch((e: Error) => e);
  expect(error).toBeInstanceOf(Error);
  const { message } = error as Error;
  expect(message).toContain(`KnowledgePG (schema "${schemaName}")`);
  expect(message).toContain(
    `await KnowledgePG.migrateKnowledgePageFills({ connectionString, schemaName: "${schemaName}" })`,
  );
  expect(message).toContain(`KnowledgePG.getPageFillsExportDDL("${schemaName}")`);
});

it('upgrades an existing database to the layout of a new one, and keeps its rows when run again', async () => {
  const fresh = await createSchema();
  await open(fresh);
  await openExisting();
  const before = await layout();

  await KnowledgePG.migrateKnowledgePageFills({ pool, schemaName });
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
  await KnowledgePG.migrateKnowledgePageFills({ pool, schemaName });
  expect(await layout()).toEqual(upgraded);
  expect((await pool.query(`SELECT page_id FROM "${schemaName}"."${TABLE}"`)).rows).toEqual([{ page_id: 'p' }]);
  await expect((await open()).verifyPageFills()).resolves.toBeUndefined();
});

it('upgrades from two processes at once', async () => {
  await openExisting();
  const workers = Array.from({ length: 2 }, () =>
    fork(new URL('./page-fills-upgrade.fixture.mts', import.meta.url), [schemaName], {
      execArgv: ['--import', 'tsx'],
      env: { ...process.env, KNOWLEDGE_PG_URL: connectionString },
    }),
  );
  await Promise.all(workers.map(worker => once(worker, 'message')));
  const results = workers.map(worker => once(worker, 'message'));
  // The upgrade closes the pool it opened, so each process ends by itself.
  const exits = workers.map(worker => once(worker, 'exit'));
  for (const worker of workers) worker.send('upgrade');
  expect((await Promise.all(results)).map(([message]) => message)).toEqual(['upgraded', 'upgraded']);
  expect((await Promise.all(exits)).map(([code]) => code)).toEqual([0, 0]);
  await expect((await open()).verifyPageFills()).resolves.toBeUndefined();
});

it('does not wait for open saves of pages or importer items', async () => {
  await openExisting();
  await runImport(schemaName, [{ sourceId: 'a', body: 'one' }]);
  const save = await pool.connect();
  try {
    await save.query('BEGIN');
    await save.query(`UPDATE "${schemaName}".mastra_knowledge_pages SET "version" = "version"`);
    await save.query(`UPDATE "${schemaName}".mastra_knowledge_importer_nodes SET stub = stub`);
    await KnowledgePG.migrateKnowledgePageFills({ pool, schemaName }, { lockTimeoutMs: 200 });
  } finally {
    await save.query('ROLLBACK');
    save.release();
  }
  await expect((await open()).verifyPageFills()).resolves.toBeUndefined();
});

it.each(INDEXES)('treats a table without the index %s as unsupported until the upgrade runs again', async index => {
  const knowledge = await open();
  await pool.query(`DROP INDEX "${schemaName}"."${index}"`);
  await expect(knowledge.verifyPageFills()).rejects.toThrow('migrateKnowledgePageFills');
  await open();
  await expect(knowledge.verifyPageFills()).rejects.toThrow('migrateKnowledgePageFills');
  await KnowledgePG.migrateKnowledgePageFills({ pool, schemaName });
  await expect(knowledge.verifyPageFills()).resolves.toBeUndefined();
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

it('refuses a table with other columns, and changes nothing in it', async () => {
  const knowledge = await open();
  await pool.query(`ALTER TABLE "${schemaName}"."${TABLE}" DROP COLUMN body_hash`);
  const before = await layout();
  await expect(knowledge.verifyPageFills()).rejects.toThrow('body_hash');
  await expect(KnowledgePG.migrateKnowledgePageFills({ pool, schemaName })).rejects.toThrow('body_hash');
  expect(await layout()).toEqual(before);
});

it('works from the exported SQL alone, for an app that cannot change tables', async () => {
  await openExisting();
  const role = `${schemaName}_app`;
  await pool.query(`CREATE ROLE "${role}" LOGIN PASSWORD 'app'`);
  const url = new URL(connectionString);
  url.username = role;
  url.password = 'app';
  const app = new Pool({ connectionString: url.toString() });
  try {
    await pool.query(`GRANT USAGE ON SCHEMA "${schemaName}" TO "${role}"`);
    // The app owns everything older; only the new table belongs to someone else.
    for (const name of tableNames(await layout())) {
      await pool.query(`ALTER TABLE "${schemaName}"."${name}" OWNER TO "${role}"`);
    }
    const functions = await pool.query(
      `SELECT oid::regprocedure::text AS name FROM pg_proc WHERE pronamespace = $1::regnamespace`,
      [`"${schemaName}"`],
    );
    for (const { name } of functions.rows) await pool.query(`ALTER FUNCTION ${name} OWNER TO "${role}"`);
    const store = new PostgresStore({ id: 'app', pool: app, schemaName, disableInit: true });
    const knowledge = (await store.getStore('knowledge')) as KnowledgePG;
    await expect(KnowledgePG.migrateKnowledgePageFills({ pool: app, schemaName })).rejects.toThrow('permission denied');

    for (let i = 0; i < 2; i++) {
      for (const statement of KnowledgePG.getPageFillsExportDDL(schemaName)) await pool.query(statement);
    }
    await expect(knowledge.verifyPageFills()).rejects.toThrow('GRANT SELECT, INSERT, UPDATE, DELETE');
    await pool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON "${schemaName}"."${TABLE}" TO "${role}"`);
    await expect(knowledge.verifyPageFills()).resolves.toBeUndefined();

    // A reset creates the page tables again, so it always needed this.
    await pool.query(`GRANT CREATE ON SCHEMA "${schemaName}" TO "${role}"`);
    for (const clear of [() => knowledge.importers!.dangerouslyClearAll(), () => knowledge.dangerouslyReset()]) {
      await pool.query(
        `INSERT INTO "${schemaName}"."${TABLE}" (page_id, owner, binding_id, source_id, token, body_hash, state) VALUES ('p', 'core', 'b', 's', 't', 'h', 'waiting')`,
      );
      await clear();
      expect((await pool.query(`SELECT * FROM "${schemaName}"."${TABLE}"`)).rows).toEqual([]);
    }
  } finally {
    await app.end();
    await pool.query(`DROP OWNED BY "${role}"; DROP ROLE "${role}"`);
  }
});

it('keeps the table out of the importer SQL people already run', () => {
  expect(KnowledgePG.getImportersExportDDL(schemaName).join('\n')).not.toContain(TABLE);
});

it('runs existing importers the same before and after the upgrade', async () => {
  const never = await createSchema();
  await openExisting(never);
  await openExisting();
  const first = [
    { sourceId: 'a', body: 'one' },
    { sourceId: 'b', body: 'two' },
  ];
  expect(await runImport(schemaName, first)).toEqual(await runImport(never, first));

  await KnowledgePG.migrateKnowledgePageFills({ pool, schemaName });
  const second = [
    { sourceId: 'a', body: 'changed' },
    { sourceId: 'c', body: 'three' },
  ];
  const upgraded = await runImport(schemaName, second);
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
      storage: new PostgresStore({ id: 'page-fills-tree', pool, schemaName }),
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

  await KnowledgePG.migrateKnowledgePageFills({ pool, schemaName });
  await knowledge.importers!.run('b1');
  expect(offered).toEqual([false, true]);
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

/** Saves a page before its text, on a store opened before the upgrade ran. */
async function waitingPage(knowledge: KnowledgePG) {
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
  await KnowledgePG.migrateKnowledgePageFills({ pool, schemaName });
  // The store opened before the upgrade sees the table without reopening.
  const page = await wait('one');
  // That version writes the page and leaves the waiting row as it is.
  await pool.query(
    `UPDATE "${schemaName}"."mastra_knowledge_pages" SET "body" = 'Saved by an older version.', "version" = "version" + 1 WHERE "id" = $1`,
    [page.id],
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
  await pool.query(`UPDATE "${schemaName}"."mastra_knowledge_pages" SET "deletedAt" = now() WHERE "id" = $1`, [
    page.id,
  ]);
  expect((await knowledge.importers!.listPageFills!({ owner: 'core', bindingId: 'b1' })).items).toEqual([]);
  const again = await wait('two');
  expect(await fill(page.id, 'one')).toBe('stale');
  expect(await fill(again.id, 'two')).toBe('filled');
});

it('retires a binding while a batch saves the text of its waiting pages', async () => {
  const knowledge = await open();
  const who = { author: 'ada' };
  const { scope } = await knowledge.materializeScope({
    address: 'docs:acme',
    declaration: 'docs:$orgId',
    name: 'Docs',
    provenance: who,
  });
  const queue = { owner: 'core', bindingId: 'b1' };
  const pages = await knowledge.transaction(async tx => {
    const made = [];
    for (const name of ['one', 'two', 'three'])
      made.push(await tx.createPage({ parentId: scope.id, name, body: '', provenance: who }));
    made.sort((a, b) => (a.id < b.id ? -1 : 1));
    // Stored last to first, so a table scan meets the rows in the opposite order to the primary key.
    for (const page of [...made].reverse())
      await tx.importers!.declarePageFills!({
        ...queue,
        pages: [{ pageId: page.id, sourceId: page.name, token: page.name }],
      });
    return made;
  });

  // The save goes through the primary key, as it would on a large table. The retirement notices a
  // deadlock first, because a batch save retries one and would hide it.
  const connect = (name: string, options: string) =>
    new Pool({ connectionString, application_name: `${schemaName}_${name}`, options });
  const saving = connect('save', '-c enable_seqscan=off -c enable_bitmapscan=off -c deadlock_timeout=20s');
  const retiring = connect('retire', '-c deadlock_timeout=100ms');
  const blocker = await pool.connect();
  const waits = (name: string) =>
    vi.waitFor(
      async () => {
        const { rows } = await pool.query(
          `SELECT 1 FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'`,
          [`${schemaName}_${name}`],
        );
        expect(rows).toHaveLength(1);
      },
      { timeout: 10_000, interval: 20 },
    );
  try {
    const saver = new KnowledgePG({ pool: saving, schemaName });
    const retirer = new KnowledgePG({ pool: retiring, schemaName });
    await blocker.query('BEGIN');
    await blocker.query(`SELECT 1 FROM "${schemaName}"."${TABLE}" WHERE page_id = $1 FOR UPDATE`, [pages[1]!.id]);
    const retired = retirer.importers!.retireBinding('b1');
    retired.catch(() => {});
    await waits('retire');
    const saved = saver.applyPageWrites({
      writes: pages.map(page => ({
        op: 'update' as const,
        id: page.id,
        scopeId: page.scopeId,
        expectedVersion: page.version,
        body: 'Saved.',
        provenance: who,
      })),
    });
    saved.catch(() => {});
    await waits('save');
    await blocker.query('COMMIT');
    await Promise.allSettled([retired, saved]);
    await retired;
    await saved;
    for (const page of pages) expect((await knowledge.getPage({ id: page.id, read: 'all' }))!.body).toBe('Saved.');
    expect((await pool.query(`SELECT 1 FROM "${schemaName}"."${TABLE}"`)).rows).toEqual([]);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
    await Promise.all([saving.end(), retiring.end()]);
  }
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
