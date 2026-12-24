import { randomUUID } from 'node:crypto';

import {
  createKnowledgeImporterHostTests,
  createKnowledgeHostedImporterHostTests,
  createKnowledgeImporterReadbackTests,
  createKnowledgeHeldScopeTests,
  createKnowledgeKeepApartTests,
  createKnowledgeItemTypeTests,
  createKnowledgePersonaScopeTests,
  createKnowledgeHostWriteTests,
  createKnowledgeImporterExportDDLTests,
  createKnowledgeImportersStorageTests,
  createKnowledgeLegacyUpgradeTests,
  checkKnowledgeManifestUpgrade,
  checkKnowledgeRecordUpgrade,
  createKnowledgePageStoreTests,
  createKnowledgeSchemaDefinitionTests,
  createKnowledgeTypedPageTests,
  createKnowledgeSearchSnippetTests,
  createKnowledgeSequenceTests,
  createKnowledgeTransactionTests,
  createKnowledgeUnicodeCaseSearchTests,
  knowledgeStoreThroughTransactions,
} from '@internal/storage-test-utils';
import { Knowledge, KnowledgeImporter } from '@mastra/core/knowledge';
import type { KnowledgeImporterContext } from '@mastra/core/knowledge';
import { ConsoleLogger } from '@mastra/core/logger';
import { MastraCompositeStore, parseKnowledgeSequenceTime } from '@mastra/core/storage';
import type { KnowledgeStorage } from '@mastra/core/storage';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { PoolAdapter } from '../../client';
import type { DbClient } from '../../db';
import { PostgresStore } from '../../index';
import { connectionString as defaultConnectionString } from '../../test-utils';

import { getPgKnowledgeIsolationKey, KnowledgePG, pgKnowledgeTransactionClient } from './index';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const connectionString = process.env.KNOWLEDGE_PG_URL ?? defaultConnectionString;
const pool = new Pool({ connectionString });
afterAll(async () => {
  await pool.end();
});

describe('KnowledgePG storage isolation', () => {
  it('adds nullable record columns without changing existing pages or notes', async () => {
    const schemaName = `knowledge_records_${process.pid}`;
    const create = () => new KnowledgePG({ pool, schemaName });
    const columns = async () =>
      (
        await pool.query(
          `SELECT table_name,column_name,data_type,is_nullable,column_default FROM information_schema.columns WHERE table_schema=$1 AND column_name IN ('pageRecord','noteRecord') ORDER BY table_name`,
          [schemaName],
        )
      ).rows;
    try {
      await pool.query(`CREATE SCHEMA "${schemaName}"`);
      await pool.query(KnowledgePG.getExportDDL(schemaName).join('\n'));
      const exported = await columns();
      await checkKnowledgeRecordUpgrade(
        create,
        async () => {
          expect(await columns()).toEqual([
            {
              table_name: 'mastra_knowledge_notes',
              column_name: 'noteRecord',
              data_type: 'text',
              is_nullable: 'YES',
              column_default: null,
            },
            {
              table_name: 'mastra_knowledge_pages',
              column_name: 'pageRecord',
              data_type: 'text',
              is_nullable: 'YES',
              column_default: null,
            },
          ]);
          expect(await columns()).toEqual(exported);
        },
        async () => {
          await pool.query(
            `ALTER TABLE "${schemaName}".mastra_knowledge_pages DROP COLUMN "pageRecord"; ALTER TABLE "${schemaName}".mastra_knowledge_notes DROP COLUMN "noteRecord"`,
          );
        },
      );
      for (const [table, column] of [
        ['pages', 'pageRecord'],
        ['notes', 'noteRecord'],
      ]) {
        expect(
          (await pool.query(`SELECT 1 FROM "${schemaName}".mastra_knowledge_${table} WHERE "${column}" IS NOT NULL`))
            .rows,
        ).toEqual([]);
      }
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    }
  });

  it('clears sequences and pages together, so a failed page clear keeps every sequence', async () => {
    const schemaName = 'knowledge_clear_atomic_test';
    await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    try {
      const store = new PostgresStore({ id: 'clear-atomic', pool, schemaName });
      const knowledge = (await store.getStore('knowledge'))!;
      const { scope } = await knowledge.materializeScope({
        address: 'org:acme',
        declaration: 'org:$orgId',
        name: 'Acme',
        provenance: { author: 'host' },
      });
      const page = await knowledge.createPage({ parentId: scope.id, name: 'Events', provenance: { author: 'host' } });
      await knowledge.sequences!.markSequence({ pageId: page.id });
      await knowledge.sequences!.upsertItem({
        resolvedSchema: null,
        sequenceId: page.id,
        externalId: '1',
        body: 'Kept',
        occurredAt: new Date(0),
        writtenBy: 'importer:slack',
      });
      await pool.query(
        `CREATE FUNCTION "${schemaName}".refuse_clear() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'page clear refused'; END $$`,
      );
      await pool.query(
        `CREATE TRIGGER refuse_clear BEFORE TRUNCATE ON "${schemaName}".mastra_knowledge_pages EXECUTE FUNCTION "${schemaName}".refuse_clear()`,
      );
      await expect(knowledge.dangerouslyClearAll()).rejects.toThrow('page clear refused');
      expect(await knowledge.sequences!.getSequence({ pageId: page.id })).not.toBeNull();
      const items = await knowledge.sequences!.listItems({ sequenceId: page.id, read: 'all', limit: 10 });
      expect(items.items.map(item => item.body)).toEqual(['Kept']);
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    }
  });

  it('keeps ordinary page writes working on a database provisioned before sequences existed', async () => {
    const schemaName = 'knowledge_pre_sequence_export_test';
    await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    await pool.query(`CREATE SCHEMA "${schemaName}"`);
    try {
      await pool.query(KnowledgePG.getExportDDL(schemaName).join('\n'));
      // The previous export had no sequence tables.
      await pool.query(
        `ALTER TABLE "${schemaName}".mastra_knowledge_access_state DROP COLUMN "linkLimits";
         DROP TABLE "${schemaName}".mastra_knowledge_sequence_item_links, "${schemaName}".mastra_knowledge_sequence_items, "${schemaName}".mastra_knowledge_sequences`,
      );
      const store = new PostgresStore({ id: 'pre-sequence-export', pool, schemaName, disableInit: true });
      const knowledge = (await store.getStore('knowledge'))!;
      const host = { author: 'host' };
      const { scope } = await knowledge.materializeScope({
        address: 'org:acme',
        declaration: 'org:$orgId',
        name: 'Acme',
        provenance: host,
      });
      const parent = await knowledge.createPage({ parentId: scope.id, name: 'Parent', provenance: host });
      const other = await knowledge.createPage({ parentId: scope.id, name: 'Other', provenance: host });
      const child = await knowledge.createPage({ parentId: parent.id, name: 'Child', provenance: host });
      const moved = await knowledge.movePage({
        id: child.id,
        parentId: other.id,
        expectedVersion: child.version,
        provenance: host,
      });
      await knowledge.deletePage({ id: moved.id, expectedVersion: moved.version, deletedBy: 'host' });
      expect((await knowledge.listChildPages({ parentId: other.id, read: 'all', limit: 10 })).pages).toEqual([]);
      await knowledge.replacePageBodyLinks({
        pageId: parent.id,
        links: [{ ref: 'Other', toPageId: other.id, count: 1 }],
      });
      expect(await knowledge.listPageLinks({ pageIds: [other.id], read: 'all' })).toEqual([
        { fromPageId: parent.id, toPageId: other.id, kind: 'body', count: 1 },
      ]);
      expect(await knowledge.countPageLinks({ pageIds: [other.id], read: 'all' })).toEqual({
        [other.id]: { in: 1, out: 0 },
      });
      expect(await knowledge.listItemLinkWindow({ pageId: other.id, itemIds: ['missing'], read: 'all' })).toEqual([]);
      // Page, tree and graph reads ask for sequence metadata; without the tables every page is a plain page.
      expect(await knowledge.sequences!.getSequence({ pageId: parent.id })).toBeNull();
      expect(await knowledge.sequences!.listSequenceSummaries({ read: 'all', pageIds: [parent.id, other.id] })).toEqual(
        [],
      );
      // Page writes refresh the items linking a page; with no item tables none link it.
      expect(
        await knowledge.sequences!.listItemLinkSources({
          refs: ['other'],
          toPageIds: [other.id],
          sequenceIds: [other.id],
        }),
      ).toEqual([]);
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    }
  });

  it('creates, renames and imports pages on a database provisioned before sequences existed', async () => {
    const schemaName = 'knowledge_pre_sequence_host_test';
    await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    await pool.query(`CREATE SCHEMA "${schemaName}"`);
    try {
      await pool.query(
        [...KnowledgePG.getExportDDL(schemaName), ...KnowledgePG.getImportersExportDDL(schemaName)].join('\n'),
      );
      await pool.query(
        `ALTER TABLE "${schemaName}".mastra_knowledge_access_state DROP COLUMN "linkLimits";
         DROP TABLE "${schemaName}".mastra_knowledge_sequence_item_links, "${schemaName}".mastra_knowledge_sequence_items, "${schemaName}".mastra_knowledge_sequences`,
      );
      await hostWritesWithoutSequenceTables(
        new PostgresStore({ id: 'pre-sequence-host', pool, schemaName, disableInit: true }),
      );
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    }
  });

  it('enables extended limits and link migration from exported DDL alone', async () => {
    const schemaName = `knowledge_limits_export_${process.pid}`;
    await pool.query(`CREATE SCHEMA "${schemaName}"`);
    try {
      const ddl = KnowledgePG.getExportDDL(schemaName).join('\n');
      await pool.query(ddl);
      const store = new PostgresStore({ id: 'limits-export', pool, schemaName, disableInit: true });
      const knowledge = await store.getStore('knowledge');
      expect.soft(knowledge!.knowledgeLimits).toEqual({ pageDepth: 100, linkRefLength: 8192 });
      await expect(
        KnowledgePG.migrateKnowledgeLinkIndexes({ pool, schemaName }, { activate: true }),
      ).resolves.toBeUndefined();
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    }
  });

  it('exports schema definitions both with all tables and on their own', async () => {
    const schemaName = `knowledge_definitions_export_${process.pid}`;
    await pool.query(`CREATE SCHEMA "${schemaName}"`);
    try {
      const ddl = KnowledgePG.getExportDDL(schemaName).join('\n');
      expect(ddl).toContain('mastra_knowledge_schema_definitions');
      await pool.query(ddl);
      const store = new PostgresStore({ id: 'definitions-export', pool, schemaName, disableInit: true });
      const knowledge = (await store.getStore('knowledge'))!;
      const saved = { name: 'tickets', fingerprint: 'f1', definition: { types: {} } };
      expect(await knowledge.saveSchemaDefinition!(saved)).toBe(true);
      await pool.query(`DROP TABLE "${schemaName}".mastra_knowledge_schema_definitions`);
      for (let run = 0; run < 2; run++)
        await pool.query(KnowledgePG.getSchemaDefinitionsExportDDL(schemaName).join('\n'));
      expect(await knowledge.saveSchemaDefinition!(saved)).toBe(true);
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    }
  });

  it('provisions sequence tables and indexes from exported DDL with init disabled', async () => {
    const schemaName = 'knowledge_sequence_export_test';
    await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    await pool.query(`CREATE SCHEMA "${schemaName}"`);
    try {
      const ddl = KnowledgePG.getExportDDL(schemaName).join('\n');
      expect(ddl).toContain('mastra_knowledge_sequences');
      expect(ddl).toContain('mastra_knowledge_sequence_items_order');
      expect(ddl).not.toContain('mastra_knowledge_sequence_items_parent');
      await pool.query(ddl);
      const store = new PostgresStore({ id: 'sequence-export', pool, schemaName, disableInit: true });
      const knowledge = await store.getStore('knowledge');
      const { scope } = await knowledge!.materializeScope({
        address: 'org:acme',
        declaration: 'org:$orgId',
        name: 'Acme',
        provenance: { author: 'host' },
      });
      const page = await knowledge!.createPage({ parentId: scope.id, name: 'Events', provenance: { author: 'host' } });
      await knowledge!.sequences!.markSequence({ pageId: page.id });
      const occurredAt = parseKnowledgeSequenceTime('2024-02-29T23:30:00.123-02:00')!;
      const editedAt = parseKnowledgeSequenceTime('2024-03-01T02:00:00+00:00')!;
      const written = await knowledge!.sequences!.upsertItem({
        resolvedSchema: null,
        sequenceId: page.id,
        externalId: '1',
        body: 'Leap day',
        occurredAt,
        editedAt,
        writtenBy: 'importer:slack',
      });
      const reopened = new PostgresStore({ id: 'sequence-reopened', pool, schemaName, disableInit: true });
      const read = await (await reopened.getStore('knowledge'))!.sequences!.listItems({
        sequenceId: page.id,
        read: 'all',
        limit: 10,
      });
      expect(read.items).toHaveLength(1);
      expect(read.items[0]).toMatchObject({
        id: written.item.id,
        body: 'Leap day',
        occurredAt: new Date('2024-03-01T01:30:00.123Z'),
        editedAt,
      });
    } finally {
      await pool.query(`DROP SCHEMA "${schemaName}" CASCADE`);
    }
  });
  it('lets PostgresStore callers override the isolation key', () => {
    const derived = new PostgresStore({ id: 'derived', pool, schemaName: 'shared' });
    const overridden = new PostgresStore({
      id: 'overridden',
      pool,
      schemaName: 'shared',
      storageIsolationKey: 'tenant-a',
    });

    expect(overridden.stores.knowledge!.getStorageIsolationKey()).toBe('tenant-a');
    expect(derived.stores.knowledge!.getStorageIsolationKey()).toBe(
      new KnowledgePG({ pool, schemaName: 'shared' }).getStorageIsolationKey(),
    );
  });

  it('identifies domains using the same pool and schema as one physical backend', () => {
    expect(new KnowledgePG({ pool, schemaName: 'shared' }).getStorageIsolationKey()).toBe(
      new KnowledgePG({ pool, schemaName: 'shared' }).getStorageIsolationKey(),
    );
    expect(new KnowledgePG({ pool, schemaName: 'first' }).getStorageIsolationKey()).not.toBe(
      new KnowledgePG({ pool, schemaName: 'second' }).getStorageIsolationKey(),
    );
  });

  it('canonicalizes equivalent connection forms', () => {
    expect(
      getPgKnowledgeIsolationKey({
        connectionString: 'postgresql://first:secret@EXAMPLE.com/knowledge?sslmode=require',
        schemaName: 'shared',
      }),
    ).toBe(
      getPgKnowledgeIsolationKey({
        host: 'example.com',
        port: 5432,
        database: 'knowledge',
        schemaName: 'shared',
      }),
    );
  });

  it('identifies pools that reach the same database through PG environment defaults', () => {
    const saved = { PGHOST: process.env.PGHOST, PGPORT: process.env.PGPORT, PGDATABASE: process.env.PGDATABASE };
    Object.assign(process.env, { PGHOST: 'db.internal', PGPORT: '6543', PGDATABASE: 'knowledge' });
    const first = new Pool();
    const second = new Pool();
    try {
      const key = getPgKnowledgeIsolationKey({ pool: first, schemaName: 'shared' });
      expect(key).toBe('pg:db.internal:6543/knowledge:schema:shared');
      expect(getPgKnowledgeIsolationKey({ pool: second, schemaName: 'shared' })).toBe(key);
      expect(
        getPgKnowledgeIsolationKey({ host: 'DB.internal', port: 6543, database: 'knowledge', schemaName: 'shared' }),
      ).toBe(key);
      expect(getPgKnowledgeIsolationKey({ pool: second, schemaName: 'other' })).not.toBe(key);
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      void first.end();
      void second.end();
    }
  });

  it('treats stores whose database cannot be determined as possibly shared', () => {
    const first = { query: async () => ({ rows: [] }) } as unknown as DbClient;
    const second = { query: async () => ({ rows: [] }) } as unknown as DbClient;
    expect(getPgKnowledgeIsolationKey({ client: first, schemaName: 'shared' })).toBe(
      getPgKnowledgeIsolationKey({ client: second, schemaName: 'shared' }),
    );
    expect(getPgKnowledgeIsolationKey({ client: first, schemaName: 'first' })).not.toBe(
      getPgKnowledgeIsolationKey({ client: second, schemaName: 'second' }),
    );
  });

  it('resolves separate client wrappers around the same pool', () => {
    expect(new KnowledgePG({ client: new PoolAdapter(pool), schemaName: 'shared' }).getStorageIsolationKey()).toBe(
      new KnowledgePG({ client: new PoolAdapter(pool), schemaName: 'shared' }).getStorageIsolationKey(),
    );
  });
});

beforeAll(async () => {
  await pool.query('CREATE SCHEMA IF NOT EXISTS knowledge_contract_test');
});

it('warns why creating definition storage failed', async () => {
  const schemaName = `definitions_failure_${process.pid}`;
  const store = new KnowledgePG({ pool, schemaName });
  await pool.query(`CREATE SCHEMA "${schemaName}"`);
  const warn = vi.spyOn(ConsoleLogger.prototype, 'warn');
  try {
    await store.init();
    const name = `"${schemaName}".mastra_knowledge_schema_definitions`;
    await pool.query(`DROP TABLE ${name}; CREATE TYPE ${name} AS (value text)`);
    await store.init();
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/Could not create mastra_knowledge_schema_definitions.*already exists/i),
    );
  } finally {
    warn.mockRestore();
    await pool.query(`DROP SCHEMA "${schemaName}" CASCADE`);
  }
});

createKnowledgeSchemaDefinitionTests(
  () => new KnowledgePG({ pool, schemaName: 'knowledge_contract_test' }),
  () => pool.query('DROP TABLE knowledge_contract_test.mastra_knowledge_schema_definitions'),
);
it('saves definitions only when the connected role can use the table another role added', async () => {
  const schemaName = `definitions_role_${randomUUID().slice(0, 8)}`;
  const definitions = `"${schemaName}".mastra_knowledge_schema_definitions`;
  await pool.query(`CREATE ROLE "${schemaName}" LOGIN PASSWORD 'definitions'`);
  const url = new URL(connectionString);
  url.username = schemaName;
  url.password = 'definitions';
  const appPool = new Pool({ connectionString: url.toString(), max: 2 });
  try {
    await pool.query(`CREATE SCHEMA "${schemaName}" AUTHORIZATION "${schemaName}"`);
    const open = async () => {
      const store = new KnowledgePG({ pool: appPool, schemaName });
      await store.init();
      return store;
    };
    const save = async (store: KnowledgePG, path: string) => {
      const books = { types: { book: { propertiesSchema: { type: 'object' as const, properties: {} } } } };
      const knowledge = new Knowledge({
        storage: new MastraCompositeStore({ id: 'definitions-role', disableInit: true, domains: { knowledge: store } }),
        scopes: { 'docs:$id': {} },
        propertySchemas: { books },
      });
      const { page } = await knowledge.upsertPage({
        scope: 'docs:acme',
        path,
        name: path,
        schema: 'books',
        type: 'book',
        properties: {},
      });
      const { name, fingerprint } = page.schemaBinding!;
      return store.getSchemaDefinition({ name, fingerprint });
    };
    await open();
    await pool.query(`DROP TABLE ${definitions}`);
    await pool.query(`ALTER SCHEMA "${schemaName}" OWNER TO CURRENT_USER`);
    await pool.query(`GRANT USAGE ON SCHEMA "${schemaName}" TO "${schemaName}"`);
    await pool.query(`REVOKE CREATE ON SCHEMA "${schemaName}" FROM "${schemaName}"`);
    const warn = vi.spyOn(ConsoleLogger.prototype, 'warn');
    try {
      const restricted = await open();
      expect(await save(restricted, 'without-table')).toBeNull();
      expect(await save(restricted, 'still-without-table')).toBeNull();
      expect(
        warn.mock.calls.filter(([message]) => String(message).includes('mastra_knowledge_schema_definitions')),
      ).toHaveLength(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('getSchemaDefinitionsExportDDL'));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('no CREATE'));
    } finally {
      warn.mockRestore();
    }
    await pool.query(KnowledgePG.getSchemaDefinitionsExportDDL(schemaName).join('\n'));

    const refused = await open();
    expect(await save(refused, 'one')).toBeNull();
    await refused.dangerouslyClearAll();

    await pool.query(`GRANT SELECT, INSERT, DELETE ON ${definitions} TO "${schemaName}"`);
    const granted = await open();
    expect(await save(granted, 'two')).not.toBeNull();
    await granted.dangerouslyClearAll();
    expect((await pool.query(`SELECT 1 FROM ${definitions}`)).rows).toEqual([]);
  } finally {
    await appPool.end();
    await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    await pool.query(`DROP ROLE "${schemaName}"`);
  }
});
it('commits the other writes when a caller catches a failed definition save', async () => {
  const schemaName = `definitions_failure_${randomUUID().slice(0, 8)}`;
  await pool.query(`CREATE SCHEMA "${schemaName}"`);
  try {
    const store = new KnowledgePG({ pool, schemaName });
    await store.init();
    await pool.query(
      `ALTER TABLE "${schemaName}".mastra_knowledge_schema_definitions ADD CONSTRAINT refuse_bad CHECK ("name" <> 'bad')`,
    );
    const { scope } = await store.materializeScope({
      address: 'docs:acme',
      name: 'Acme',
      declaration: 'docs:$id',
      provenance: { author: 'host' },
    });
    const create = (tx: KnowledgeStorage, name: string) =>
      tx.createPage({ parentId: scope.id, name, provenance: { author: 'host' } });
    const pages = await store.transaction(async tx => {
      const before = await create(tx, 'before');
      await expect(tx.saveSchemaDefinition!({ name: 'bad', fingerprint: 'f1', definition: {} })).rejects.toThrow(
        /refuse_bad/,
      );
      expect(await tx.saveSchemaDefinition!({ name: 'good', fingerprint: 'f1', definition: {} })).toBe(true);
      return [before, await create(tx, 'after')];
    });
    for (const page of pages) expect(await store.getPage({ id: page.id, read: 'all' })).toMatchObject({ id: page.id });
    expect(await store.getSchemaDefinition({ name: 'good', fingerprint: 'f1' })).toEqual({});
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
  }
});
createKnowledgeTypedPageTests(() => new KnowledgePG({ pool, schemaName: 'knowledge_contract_test' }));
createKnowledgePageStoreTests(() => new KnowledgePG({ pool, schemaName: 'knowledge_contract_test' }));
createKnowledgeHostWriteTests(() => new KnowledgePG({ pool, schemaName: 'knowledge_contract_test' }));
createKnowledgeHeldScopeTests(() => new KnowledgePG({ pool, schemaName: 'knowledge_contract_test' }));
createKnowledgeKeepApartTests(() => new KnowledgePG({ pool, schemaName: 'knowledge_contract_test' }));
createKnowledgeItemTypeTests(() => new KnowledgePG({ pool, schemaName: 'knowledge_contract_test' }));
createKnowledgePersonaScopeTests(() => new KnowledgePG({ pool, schemaName: 'knowledge_contract_test' }));
createKnowledgeUnicodeCaseSearchTests(() => new KnowledgePG({ pool, schemaName: 'knowledge_contract_test' }));

beforeAll(async () => {
  await pool.query('CREATE SCHEMA IF NOT EXISTS knowledge_snippet_test');
});
const snippetStorage = new PostgresStore({ id: 'knowledge-snippets', pool, schemaName: 'knowledge_snippet_test' });
createKnowledgeSearchSnippetTests(() => snippetStorage);

// Reset before each case: the reset must also drop and recreate the sequence tables.
createKnowledgeSequenceTests(async () => {
  const store = new KnowledgePG({ pool, schemaName: 'knowledge_sequence_test' });
  await pool.query('CREATE SCHEMA IF NOT EXISTS "knowledge_sequence_test"');
  await store.init();
  await store.dangerouslyReset();
  return store;
});

describe('through transaction views', () => {
  beforeAll(async () => {
    await pool.query('CREATE SCHEMA IF NOT EXISTS knowledge_contract_tx_test');
  });
  createKnowledgePageStoreTests(() =>
    knowledgeStoreThroughTransactions(new KnowledgePG({ pool, schemaName: 'knowledge_contract_tx_test' })),
  );
  createKnowledgeUnicodeCaseSearchTests(() =>
    knowledgeStoreThroughTransactions(new KnowledgePG({ pool, schemaName: 'knowledge_contract_tx_test' })),
  );
});

const TX_SCHEMA = 'knowledge_transaction_test';
const txTable = (name: string) => `"${TX_SCHEMA}"."${name}"`;
createKnowledgeTransactionTests(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS "${TX_SCHEMA}" CASCADE`);
  await pool.query(`CREATE SCHEMA "${TX_SCHEMA}"`);
  const store = new KnowledgePG({ pool, schemaName: TX_SCHEMA });
  await store.init();
  // Its own pool, so the reader never borrows the writer's connection.
  const readerPool = new Pool({ connectionString });
  const sql = (tx: Parameters<typeof pgKnowledgeTransactionClient>[0]) => pgKnowledgeTransactionClient(tx);
  return {
    store,
    reader: new KnowledgePG({ pool: readerPool, schemaName: TX_SCHEMA }),
    rows: {
      reset: async () => {
        await pool.query(
          `CREATE TABLE IF NOT EXISTS ${txTable('nodes')} (source_id text PRIMARY KEY, page_id text NOT NULL)`,
        );
        await pool.query(
          `CREATE TABLE IF NOT EXISTS ${txTable('state')} (binding_id text PRIMARY KEY, cursor text NOT NULL)`,
        );
        await pool.query(
          `CREATE TABLE IF NOT EXISTS ${txTable('receipts')} (run_id text, seq int, digest text NOT NULL, applied int NOT NULL, PRIMARY KEY (run_id, seq))`,
        );
        await pool.query(
          `CREATE TABLE IF NOT EXISTS ${txTable('runs')} (run_id text PRIMARY KEY, last_seq int NOT NULL)`,
        );
        await pool.query(
          `TRUNCATE ${txTable('nodes')}, ${txTable('state')}, ${txTable('receipts')}, ${txTable('runs')}`,
        );
      },
      startRun: async runId => {
        await pool.query(`INSERT INTO ${txTable('runs')} VALUES ($1, 0)`, [runId]);
      },
      receipt: (tx, runId, seq) =>
        sql(tx).oneOrNone(`SELECT digest, applied FROM ${txTable('receipts')} WHERE run_id = $1 AND seq = $2`, [
          runId,
          seq,
        ]),
      lastSeq: async (tx, runId) =>
        (await sql(tx).one(`SELECT last_seq FROM ${txTable('runs')} WHERE run_id = $1 FOR UPDATE`, [runId])).last_seq,
      addNode: async (tx, sourceId, pageId) => {
        await sql(tx).none(`INSERT INTO ${txTable('nodes')} VALUES ($1, $2)`, [sourceId, pageId]);
      },
      setCursor: async (tx, cursor) => {
        await sql(tx).none(
          `INSERT INTO ${txTable('state')} VALUES ('b1', $1) ON CONFLICT (binding_id) DO UPDATE SET cursor = EXCLUDED.cursor`,
          [cursor],
        );
      },
      addReceipt: async (tx, runId, seq, digest, applied) => {
        await sql(tx).none(`INSERT INTO ${txTable('receipts')} VALUES ($1, $2, $3, $4)`, [runId, seq, digest, applied]);
      },
      setLastSeq: async (tx, runId, seq) => {
        await sql(tx).none(`UPDATE ${txTable('runs')} SET last_seq = $2 WHERE run_id = $1`, [runId, seq]);
      },
      observe: async runId => {
        const [nodes, state, receipts, run] = await Promise.all([
          readerPool.query(`SELECT source_id FROM ${txTable('nodes')} ORDER BY source_id`),
          readerPool.query(`SELECT cursor FROM ${txTable('state')} WHERE binding_id = 'b1'`),
          readerPool.query(`SELECT seq FROM ${txTable('receipts')} WHERE run_id = $1 ORDER BY seq`, [runId]),
          readerPool.query(`SELECT last_seq FROM ${txTable('runs')} WHERE run_id = $1`, [runId]),
        ]);
        return {
          nodes: nodes.rows.map(row => String(row.source_id)),
          cursor: state.rows[0]?.cursor ?? null,
          receipts: receipts.rows.map(row => Number(row.seq)),
          lastSeq: run.rows[0] ? Number(run.rows[0].last_seq) : null,
        };
      },
    },
    cleanup: async () => {
      await pool.query(`DROP SCHEMA IF EXISTS "${TX_SCHEMA}" CASCADE`);
      await readerPool.end();
    },
  };
});

const LEGACY_SCHEMA = 'knowledge_legacy_test';
const legacyTable = (name: string) => `"${LEGACY_SCHEMA}"."${name}"`;
const legacyKnowledgeTables = async () =>
  (
    await pool.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_name LIKE 'mastra\\_knowledge\\_%'`,
      [LEGACY_SCHEMA],
    )
  ).rows.map(row => String(row.table_name));

createKnowledgeLegacyUpgradeTests({
  createStore: () => new KnowledgePG({ pool, schemaName: LEGACY_SCHEMA }),
  clear: async () => {
    await pool.query(`DROP SCHEMA IF EXISTS "${LEGACY_SCHEMA}" CASCADE`);
    await pool.query(`CREATE SCHEMA "${LEGACY_SCHEMA}"`);
    await pool.query(`CREATE TABLE ${legacyTable('existing_domain')} (id text PRIMARY KEY)`);
    await pool.query(`INSERT INTO ${legacyTable('existing_domain')} VALUES ('preserved')`);
  },
  // The shape @mastra/pg 1.33.0 created, reduced to the columns, keys and references that matter here.
  createPublishedLayout: async ({ rows }) => {
    await pool.query(`CREATE TABLE ${legacyTable('mastra_knowledge_nodes')} (id text PRIMARY KEY, name text)`);
    await pool.query(
      `CREATE TABLE ${legacyTable('mastra_knowledge_records')} (id text PRIMARY KEY, node text REFERENCES ${legacyTable('mastra_knowledge_nodes')} (id))`,
    );
    await pool.query(`CREATE TABLE ${legacyTable('mastra_knowledge_semantic_outbox')} (id text PRIMARY KEY)`);
    await pool.query(
      `CREATE TABLE ${legacyTable('mastra_knowledge_mentions')} ("sourceType" text, "sourceId" text, "recordId" text, PRIMARY KEY ("recordId", "sourceId"))`,
    );
    await pool.query(
      `CREATE TABLE ${legacyTable('mastra_knowledge_activity')} (id text PRIMARY KEY, action text, "recordType" text, "recordId" text)`,
    );
    await pool.query(
      `CREATE TABLE ${legacyTable('mastra_knowledge_access_state')} (id text PRIMARY KEY, epoch integer NOT NULL, "schemaVersion" integer NOT NULL)`,
    );
    if (!rows) return;
    await pool.query(`INSERT INTO ${legacyTable('mastra_knowledge_access_state')} VALUES ('knowledge', 1, 2)`);
    await pool.query(`INSERT INTO ${legacyTable('mastra_knowledge_nodes')} VALUES ('01LEGACY', 'Legacy')`);
    await pool.query(`INSERT INTO ${legacyTable('mastra_knowledge_records')} VALUES ('01REC', '01LEGACY')`);
    await pool.query(`INSERT INTO ${legacyTable('mastra_knowledge_mentions')} VALUES ('record', '01REC', '01REC')`);
    await pool.query(
      `INSERT INTO ${legacyTable('mastra_knowledge_activity')} VALUES ('01ACT', 'create', 'node', '01LEGACY')`,
    );
  },
  recreateLegacyTables: async () => {
    await pool.query(
      `CREATE TABLE IF NOT EXISTS ${legacyTable('mastra_knowledge_nodes')} (id text PRIMARY KEY, name text)`,
    );
    await pool.query(`CREATE TABLE IF NOT EXISTS ${legacyTable('mastra_knowledge_records')} (id text PRIMARY KEY)`);
    await pool.query(
      `CREATE TABLE IF NOT EXISTS ${legacyTable('mastra_knowledge_semantic_outbox')} (id text PRIMARY KEY)`,
    );
    await pool.query(
      `INSERT INTO ${legacyTable('mastra_knowledge_nodes')} VALUES ('01OLD', 'Old') ON CONFLICT DO NOTHING`,
    );
  },
  knowledgeTables: legacyKnowledgeTables,
  otherTableRows: async () =>
    Number((await pool.query(`SELECT COUNT(*) AS n FROM ${legacyTable('existing_domain')}`)).rows[0].n),
});

const IMPORTERS_SCHEMA = 'knowledge_importers_test';
const IMPORTERS_OTHER_SCHEMA = 'knowledge_importers_other_test';
const IMPORTERS_UNPROVISIONED_SCHEMA = 'knowledge_importers_unprovisioned_test';
createKnowledgeImportersStorageTests(async () => {
  for (const schema of [IMPORTERS_SCHEMA, IMPORTERS_OTHER_SCHEMA, IMPORTERS_UNPROVISIONED_SCHEMA]) {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool.query(`CREATE SCHEMA "${schema}"`);
  }
  const provision = async (schemaName: string) => {
    const store = new KnowledgePG({ pool, schemaName });
    await store.init();
    await store.importers!.init();
    return store;
  };
  const store = await provision(IMPORTERS_SCHEMA);
  const otherNamespace = await provision(IMPORTERS_OTHER_SCHEMA);
  // Its own pool, so the reader never borrows the writer's connection.
  const readerPool = new Pool({ connectionString });
  return {
    store,
    reader: new KnowledgePG({ pool: readerPool, schemaName: IMPORTERS_SCHEMA }),
    otherNamespace,
    locks: {
      sessionOf: async tx => Number((await pgKnowledgeTransactionClient(tx).one('SELECT pg_backend_pid() AS pid')).pid),
      blockedBy: async session =>
        Number(
          (
            await readerPool.query(`SELECT count(*) AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))`, [
              session,
            ])
          ).rows[0].n,
        ),
    },
    unprovisioned: {
      store: new KnowledgePG({ pool, schemaName: IMPORTERS_UNPROVISIONED_SCHEMA }),
      dropRefusals: async () => {
        await pool.query(`DROP TABLE "${IMPORTERS_UNPROVISIONED_SCHEMA}".mastra_knowledge_importer_refusals`);
      },
      importerTablesExist: async () =>
        Number(
          (
            await pool.query(
              `SELECT count(*) AS n FROM information_schema.tables WHERE table_schema = $1 AND table_name LIKE 'mastra\\_knowledge\\_importer\\_%'`,
              [IMPORTERS_UNPROVISIONED_SCHEMA],
            )
          ).rows[0].n,
        ) === 9,
    },
    concurrentTransactions: true,
    cleanup: async () => {
      for (const schema of [IMPORTERS_SCHEMA, IMPORTERS_OTHER_SCHEMA, IMPORTERS_UNPROVISIONED_SCHEMA]) {
        await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      }
      await readerPool.end();
    },
  };
});

const GATE_SCHEMA = 'knowledge_tx_gate_test';
describe('KnowledgePG transaction: a failure caught outside a savepoint', () => {
  it('rejects the transaction instead of reporting a commit PostgreSQL turned into a rollback', async () => {
    await pool.query(`DROP SCHEMA IF EXISTS "${GATE_SCHEMA}" CASCADE`);
    await pool.query(`CREATE SCHEMA "${GATE_SCHEMA}"`);
    try {
      const store = new KnowledgePG({ pool, schemaName: GATE_SCHEMA });
      await store.init();
      const who = { author: 'importer:test' };
      const { scope } = await store.materializeScope({
        address: 'org:acme',
        declaration: 'org:$orgId',
        name: 'Acme',
        provenance: who,
      });
      const outcome = store.transaction(async tx => {
        await tx.createPage({ parentId: scope.id, name: 'Written first', provenance: who });
        // A statement on the transaction itself, not in a savepoint: PostgreSQL aborts the transaction.
        await pgKnowledgeTransactionClient(tx)
          .query('SELECT 1 / 0')
          .catch(() => undefined);
        // The next store call drains that failure before its savepoint; the caller swallows it too.
        await tx.createPage({ parentId: scope.id, name: 'Written after', provenance: who }).catch(() => undefined);
        return 'looks fine';
      });
      await expect(outcome).rejects.toThrow();
      expect(await store.getPageByPath({ scopeId: scope.id, path: ['Written first'], read: 'all' })).toBeNull();
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS "${GATE_SCHEMA}" CASCADE`);
    }
  });
});

let importerHostSchemas = 0;
const importerHostFixture = async () => {
  const schemaName = `knowledge_importer_host_${process.pid}_${++importerHostSchemas}`;
  await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
  await pool.query(`CREATE SCHEMA "${schemaName}"`);
  return {
    storage: new PostgresStore({ id: 'importer-host', pool, schemaName }),
    cleanup: async () => {
      await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    },
  };
};
createKnowledgeImporterHostTests(importerHostFixture);
createKnowledgeHostedImporterHostTests(importerHostFixture);
createKnowledgeImporterReadbackTests(importerHostFixture);

createKnowledgeImporterExportDDLTests(async () => {
  const schemaName = `knowledge_importer_export_${process.pid}`;
  await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
  await pool.query(`CREATE SCHEMA "${schemaName}"`);
  for (const statement of [...KnowledgePG.getExportDDL(schemaName), ...KnowledgePG.getImportersExportDDL(schemaName)]) {
    await pool.query(statement);
  }
  return {
    storage: new PostgresStore({ id: 'importer-export', pool, schemaName, disableInit: true }),
    cleanup: async () => {
      await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    },
  };
});

describe('KnowledgePG stamp scope lifecycle', () => {
  it('counts and links only items stamped to live scopes', async () => {
    const schemaName = 'knowledge_summary_stamp_test';
    await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    try {
      const storage = new PostgresStore({ id: 'summary-stamp', pool, schemaName });
      const knowledge = (await storage.getStore('knowledge'))!;
      const provenance = { author: 'host' };
      const { scope } = await knowledge.materializeScope({
        address: 'org:summary',
        declaration: 'org:$orgId',
        name: 'Summary',
        provenance,
      });
      const { scope: stamp } = await knowledge.materializeScope({
        address: 'team:summary',
        declaration: 'team:$teamId',
        name: 'Team',
        provenance,
      });
      const page = await knowledge.createPage({ parentId: scope.id, name: 'Timeline', provenance });
      const sequences = knowledge.sequences!;
      await sequences.markSequence({ pageId: page.id });
      const target = await sequences.upsertItem({
        sequenceId: page.id,
        externalId: 'target',
        title: 'Linked item',
        occurredAt: new Date(0),
        stampScopeIds: [scope.id],
        resolvedSchema: null,
        writtenBy: 'importer:test',
      });
      await sequences.upsertItem({
        sequenceId: page.id,
        externalId: 'one',
        title: 'Stamped item',
        occurredAt: new Date(0),
        stampScopeIds: [stamp.id],
        bodyLinks: [{ ref: `#timeline@${target.item.id}`, toPageId: page.id, toItemId: target.item.id, count: 1 }],
        resolvedSchema: null,
        writtenBy: 'importer:test',
      });
      const read = { addresses: ['org:summary', 'team:summary'], prefixes: [], children: [] };
      const count = async () => (await sequences.listSequenceSummaries({ pageIds: [page.id], read }))[0]!.itemCount;
      const linkers = async () =>
        (await knowledge.listItemLinkWindow({ pageId: page.id, itemIds: [target.item.id], read }))[0]!.in.edges.map(
          link => link.from.itemId,
        );
      expect(await count()).toBe(2);
      expect(await linkers()).toHaveLength(1);
      // Model a tombstoned scope retained by the host.
      await pool.query(`UPDATE "${schemaName}".mastra_knowledge_pages SET "deletedAt" = NOW() WHERE id = $1`, [
        stamp.id,
      ]);
      expect(await count()).toBe(1);
      expect(await linkers()).toEqual([]);
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    }
  });
});

describe('KnowledgePG stored sequence item count', () => {
  // A schema per test: a store remembers the schemas it already created on this pool.
  let schemaName = '';
  let run = 0;
  const table = (name: string) => `"${schemaName}"."${name}"`;
  const provenance = { author: 'host' };
  const seed = async () => {
    const storage = new PostgresStore({ id: 'item-count', pool, schemaName });
    const knowledge = (await storage.getStore('knowledge'))!;
    const { scope } = await knowledge.materializeScope({
      address: 'org:count',
      declaration: 'org:$orgId',
      name: 'Count',
      provenance,
    });
    const page = await knowledge.createPage({ parentId: scope.id, name: 'Timeline', provenance });
    const sequences = knowledge.sequences!;
    await sequences.markSequence({ pageId: page.id });
    await sequences.upsertItems({
      sequenceId: page.id,
      items: ['a', 'b', 'c'].map((externalId, minute) => ({
        externalId,
        title: externalId,
        occurredAt: new Date(minute * 60_000),
        resolvedSchema: null,
        writtenBy: 'importer:test',
      })),
    });
    await sequences.removeItem({ sequenceId: page.id, externalId: 'c', writtenBy: 'importer:test' });
    const count = async () =>
      (await sequences.listSequenceSummaries({ pageIds: [page.id], read: 'all' }))[0]!.itemCount;
    return { storage, page, count };
  };

  beforeEach(async () => {
    schemaName = `knowledge_item_count_test_${++run}`;
    await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
  });
  afterEach(() => pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`));

  it('reads unstamped items from the stored count instead of counting them', async () => {
    const { page, count } = await seed();
    const stored = await pool.query(
      `SELECT "unstampedItemCount" FROM ${table('mastra_knowledge_sequences')} WHERE "pageId" = $1`,
      [page.id],
    );
    expect(stored.rows[0].unstampedItemCount).toBe(2);
    expect(await count()).toBe(2);
    // A count the summary takes from the column, not from the rows.
    await pool.query(
      `UPDATE ${table('mastra_knowledge_sequences')} SET "unstampedItemCount" = 40 WHERE "pageId" = $1`,
      [page.id],
    );
    expect(await count()).toBe(40);
  });

  it('counts the existing items of a database from before the stored count, once', async () => {
    const { page, count } = await seed();
    await pool.query(`ALTER TABLE ${table('mastra_knowledge_sequences')} DROP COLUMN "unstampedItemCount"`);
    for (const event of ['insert', 'update', 'delete']) {
      await pool.query(
        `DROP TRIGGER mastra_knowledge_sequence_items_count_${event} ON ${table('mastra_knowledge_sequence_items')}`,
      );
    }
    const upgraded = new PostgresStore({ id: 'item-count-upgrade', pool, schemaName });
    const knowledge = (await upgraded.getStore('knowledge'))!;
    await knowledge.init();
    expect(await count()).toBe(2);
    await knowledge.init();
    expect(await count()).toBe(2);
    await knowledge.sequences!.upsertItem({
      sequenceId: page.id,
      externalId: 'd',
      title: 'd',
      occurredAt: new Date(0),
      resolvedSchema: null,
      writtenBy: 'importer:test',
    });
    expect(await count()).toBe(3);
  });
});

/**
 * The host writes a pre-sequence database still takes: a page create, a rename, and an importer flush.
 * Each asks for the timeline items linking the page; with no item tables none do, and nothing warns.
 */
async function hostWritesWithoutSequenceTables(storage: MastraCompositeStore) {
  const warn = vi.spyOn(ConsoleLogger.prototype, 'warn');
  try {
    class Notes extends KnowledgeImporter({ id: 'notes', label: 'Notes' }) {
      async import(ctx: KnowledgeImporterContext<Record<string, never>, never>) {
        await ctx.items.upsert({ sourceId: 'n1', title: 'Note', body: 'see [[Guide v2]]' });
      }
    }
    const knowledge = new Knowledge({
      scopes: { 'docs:$orgId': {} },
      storage,
      importers: [new Notes({ id: 'b1', target: 'docs:acme#notes' })],
    });
    expect(await knowledge.upsertPage({ scope: 'docs:acme', path: 'guide', name: 'Guide' })).toMatchObject({
      status: 'created',
    });
    expect(await knowledge.upsertPage({ scope: 'docs:acme', path: 'guide', name: 'Guide v2' })).toMatchObject({
      status: 'updated',
    });
    expect(await knowledge.importers!.run('b1')).toMatchObject({ outcome: 'succeeded', counts: { created: 1 } });
    expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
}

it('adds the manifest to existing schema 4 without resetting pages', async () => {
  expect(KnowledgePG.getExportDDL('knowledge_contract_test').join(' ')).toContain(
    '"knowledge_contract_test"."mastra_knowledge_index_manifest"',
  );
  await checkKnowledgeManifestUpgrade(new KnowledgePG({ pool, schemaName: 'knowledge_contract_test' }), () =>
    pool.query('DROP TABLE knowledge_contract_test.mastra_knowledge_index_manifest'),
  );
});
