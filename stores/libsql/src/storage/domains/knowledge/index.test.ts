import { mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';

import * as knowledgeCompat from '@internal/core/knowledge-compat';
import { KNOWLEDGE_PAGES_TABLE_NAMES } from '@internal/core/knowledge-compat';
import {
  createKnowledgeImporterExportDDLTests,
  createKnowledgeImporterHostTests,
  createKnowledgeHostedImporterHostTests,
  createKnowledgeImporterReadbackTests,
  createKnowledgeImportersStorageTests,
  createKnowledgeLegacyUpgradeTests,
  createKnowledgeSchemaResetTests,
  createKnowledgeHeldScopeTests,
  createKnowledgeKeepApartTests,
  createKnowledgeItemTypeTests,
  createKnowledgePersonaScopeTests,
  createKnowledgeHostWriteTests,
  checkKnowledgeManifestUpgrade,
  createKnowledgePageStoreTests,
  createKnowledgeSchemaDefinitionTests,
  createKnowledgePageAccessTests,
  createKnowledgeTypedPageTests,
  createKnowledgeSequenceTests,
  createKnowledgeTransactionTests,
  createKnowledgeUnicodeCaseSearchTests,
  knowledgeStoreThroughTransactions,
} from '@internal/storage-test-utils';
import { createClient } from '@libsql/client';
import { Knowledge, KnowledgeImporter } from '@mastra/core/knowledge';
import type { KnowledgeImporterContext } from '@mastra/core/knowledge';
import { ConsoleLogger } from '@mastra/core/logger';
import {
  KNOWLEDGE_TABLE_NAMES,
  KnowledgeSchemaResetRequiredError,
  TABLE_KNOWLEDGE_ACCESS_STATE,
  TABLE_KNOWLEDGE_RECORDS,
} from '@mastra/core/storage';
import * as coreStorage from '@mastra/core/storage';
import type { MastraCompositeStore } from '@mastra/core/storage';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

import { withClientWriteLock } from '../../db/write-lock';
import { LibSQLStore } from '../../index';
import { pageRecordProbe } from './pages';
import { LIBSQL_KNOWLEDGE_SEQUENCE_TABLES } from './sequences';
import { getLibSQLKnowledgeIsolationKey, KnowledgeLibSQL, libsqlKnowledgeTransaction } from './index';

const COMPAT_CONSTANTS = [
  'KNOWLEDGE_STORAGE_CONTRACT_VERSION',
  'KNOWLEDGE_STORAGE_SCHEMA_VERSION',
  'KNOWLEDGE_TABLE_NAMES',
  'TABLE_KNOWLEDGE_ACCESS_STATE',
  'TABLE_KNOWLEDGE_IMPORT_RUNS',
  'TABLE_KNOWLEDGE_IMPORT_STATE',
  'TABLE_KNOWLEDGE_NODE_ADDRESSES',
  'TABLE_KNOWLEDGE_NODE_SCOPES',
  'TABLE_KNOWLEDGE_PROPOSALS',
  'TABLE_KNOWLEDGE_RECORD_SCOPES',
  'TABLE_KNOWLEDGE_SCOPE_ADDRESSES',
  'TABLE_KNOWLEDGE_SCOPE_GRANTS',
] as const;

describe('Knowledge Core compatibility', () => {
  it('keeps bundled constants byte-for-byte compatible with current Core', () => {
    for (const name of COMPAT_CONSTANTS) {
      expect(knowledgeCompat[name]).toEqual(coreStorage[name]);
    }
  });
});

it('skips counting frequencies for one distinct word while keeping field priority', async () => {
  const client = createClient({ url: 'file::memory:' });
  try {
    const store = new KnowledgeLibSQL({ client });
    await store.init();
    const provenance = { author: 'host' };
    const { scope } = await store.materializeScope({
      address: 'docs:acme',
      declaration: 'docs:$id',
      name: 'Acme',
      provenance,
    });
    const description = await store.createPage({
      parentId: scope.id,
      name: 'First',
      description: 'Zebra',
      body: '',
      provenance,
    });
    const body = await store.createPage({ parentId: scope.id, name: 'Second', body: 'zebra', provenance });
    const execute = vi.spyOn(client, 'execute');
    const hits = await store.searchPages({ query: 'ZEBRA zebra', read: 'all' });
    expect(hits.map(hit => hit.page.id)).toEqual([description.id, body.id]);
    expect(execute).toHaveBeenCalledTimes(2);
  } finally {
    client.close();
  }
});

it('propagates a failed definitions CREATE like other startup failures', async () => {
  const client = createClient({ url: 'file::memory:' });
  try {
    await new KnowledgeLibSQL({ client }).init();
    await client.execute('DROP TABLE mastra_knowledge_schema_definitions');
    await client.execute('CREATE INDEX mastra_knowledge_schema_definitions ON mastra_knowledge_pages(id)');
    await expect(new KnowledgeLibSQL({ client }).init()).rejects.toThrow(/index/i);
  } finally {
    client.close();
  }
});

it('keeps pages if clearing definitions fails', async () => {
  const client = createClient({ url: 'file::memory:' });
  try {
    const store = new KnowledgeLibSQL({ client });
    await store.init();
    const { scope } = await store.materializeScope({
      address: 'docs:acme',
      name: 'Acme',
      declaration: 'docs:$id',
      provenance: { author: 'host' },
    });
    const page = await store.createPage({ parentId: scope.id, name: 'Book', provenance: { author: 'host' } });
    await client.execute('DROP TABLE mastra_knowledge_schema_definitions');
    await expect(store.dangerouslyClearAll()).rejects.toThrow(/mastra_knowledge_schema_definitions/);
    expect(await store.getPage({ id: page.id, read: 'all' })).toMatchObject({ name: 'Book' });
  } finally {
    client.close();
  }
});

createKnowledgeSchemaDefinitionTests(
  () => new KnowledgeLibSQL({ url: 'file::memory:?cache=shared' }),
  () => createClient({ url: 'file::memory:?cache=shared' }).execute('DROP TABLE mastra_knowledge_schema_definitions'),
);
const probeClient = createClient({ url: 'file::memory:' });
afterAll(() => probeClient.close());
// Let Node drain native statement finalizers between cases instead of during a later transaction.
afterEach(() => setImmediate());

createKnowledgePageAccessTests(
  () => new KnowledgeLibSQL({ client: probeClient }),
  async () => JSON.stringify((await probeClient.execute(`EXPLAIN QUERY PLAN ${pageRecordProbe}`)).rows),
);
createKnowledgeTypedPageTests(() => new KnowledgeLibSQL({ url: 'file::memory:?cache=shared' }));
createKnowledgePageStoreTests(() => new KnowledgeLibSQL({ url: 'file::memory:?cache=shared' }));
createKnowledgeHostWriteTests(() => new KnowledgeLibSQL({ url: 'file::memory:?cache=shared' }));
createKnowledgeHeldScopeTests(() => new KnowledgeLibSQL({ url: 'file::memory:?cache=shared' }));
createKnowledgeKeepApartTests(() => new KnowledgeLibSQL({ url: 'file::memory:?cache=shared' }));
createKnowledgePersonaScopeTests(() => new KnowledgeLibSQL({ url: 'file::memory:?cache=shared' }));

// One shared database, emptied before each case by the reset that must also empty the sequence tables.
createKnowledgeSequenceTests(async () => {
  const store = new KnowledgeLibSQL({ url: 'file::memory:?cache=shared' });
  await store.init();
  await store.dangerouslyReset();
  return store;
});

createKnowledgeUnicodeCaseSearchTests(() => new KnowledgeLibSQL({ url: 'file::memory:?cache=shared' }));

describe('through transaction views', () => {
  createKnowledgePageStoreTests(() =>
    knowledgeStoreThroughTransactions(new KnowledgeLibSQL({ url: 'file::memory:?cache=shared' })),
  );
  createKnowledgeUnicodeCaseSearchTests(() =>
    knowledgeStoreThroughTransactions(new KnowledgeLibSQL({ url: 'file::memory:?cache=shared' })),
  );
});

createKnowledgeTransactionTests(async () => {
  // A file database, so the reader is a real second connection.
  const dir = mkdtempSync(join(tmpdir(), 'knowledge-tx-'));
  const url = `file:${join(dir, 'knowledge.db')}`;
  const writer = createClient({ url });
  const readerClient = createClient({ url });
  const store = new KnowledgeLibSQL({ client: writer });
  await store.init();
  const sql = (tx: Parameters<typeof libsqlKnowledgeTransaction>[0]) => libsqlKnowledgeTransaction(tx);
  return {
    store,
    reader: new KnowledgeLibSQL({ client: readerClient }),
    rows: {
      reset: async () => {
        await writer.executeMultiple(`
          CREATE TABLE IF NOT EXISTS tx_nodes (source_id TEXT PRIMARY KEY, page_id TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS tx_state (binding_id TEXT PRIMARY KEY, cursor TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS tx_receipts (run_id TEXT, seq INTEGER, digest TEXT NOT NULL, applied INTEGER NOT NULL, PRIMARY KEY (run_id, seq));
          CREATE TABLE IF NOT EXISTS tx_runs (run_id TEXT PRIMARY KEY, last_seq INTEGER NOT NULL);
          DELETE FROM tx_nodes; DELETE FROM tx_state; DELETE FROM tx_receipts; DELETE FROM tx_runs;`);
      },
      startRun: async runId => {
        await writer.execute({ sql: 'INSERT INTO tx_runs VALUES (?, 0)', args: [runId] });
      },
      receipt: async (tx, runId, seq) => {
        const { rows } = await sql(tx).execute({
          sql: 'SELECT digest, applied FROM tx_receipts WHERE run_id = ? AND seq = ?',
          args: [runId, seq],
        });
        return rows[0] ? { digest: String(rows[0].digest), applied: Number(rows[0].applied) } : null;
      },
      // SQLite's write transaction already holds the database lock.
      lastSeq: async (tx, runId) =>
        Number(
          (await sql(tx).execute({ sql: 'SELECT last_seq FROM tx_runs WHERE run_id = ?', args: [runId] })).rows[0]!
            .last_seq,
        ),
      addNode: async (tx, sourceId, pageId) => {
        await sql(tx).execute({ sql: 'INSERT INTO tx_nodes VALUES (?, ?)', args: [sourceId, pageId] });
      },
      setCursor: async (tx, cursor) => {
        await sql(tx).execute({
          sql: "INSERT INTO tx_state VALUES ('b1', ?) ON CONFLICT (binding_id) DO UPDATE SET cursor = excluded.cursor",
          args: [cursor],
        });
      },
      addReceipt: async (tx, runId, seq, digest, applied) => {
        await sql(tx).execute({
          sql: 'INSERT INTO tx_receipts VALUES (?, ?, ?, ?)',
          args: [runId, seq, digest, applied],
        });
      },
      setLastSeq: async (tx, runId, seq) => {
        await sql(tx).execute({ sql: 'UPDATE tx_runs SET last_seq = ? WHERE run_id = ?', args: [seq, runId] });
      },
      observe: async runId => {
        const nodes = await readerClient.execute('SELECT source_id FROM tx_nodes ORDER BY source_id');
        const state = await readerClient.execute("SELECT cursor FROM tx_state WHERE binding_id = 'b1'");
        const receipts = await readerClient.execute({
          sql: 'SELECT seq FROM tx_receipts WHERE run_id = ? ORDER BY seq',
          args: [runId],
        });
        const run = await readerClient.execute({ sql: 'SELECT last_seq FROM tx_runs WHERE run_id = ?', args: [runId] });
        return {
          nodes: nodes.rows.map(row => String(row.source_id)),
          cursor: state.rows[0] ? String(state.rows[0].cursor) : null,
          receipts: receipts.rows.map(row => Number(row.seq)),
          lastSeq: run.rows[0] ? Number(run.rows[0].last_seq) : null,
        };
      },
    },
    cleanup: async () => {
      writer.close();
      readerClient.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
});

async function seedPublishedKnowledgeV1(client: ReturnType<typeof createClient>): Promise<void> {
  const sql = await readFile(new URL('./fixtures/published-1.21.1.sql', import.meta.url), 'utf8');
  await client.batch(
    sql
      .split(';')
      .map(statement => statement.trim())
      .filter(Boolean),
    'write',
  );
}

describe('KnowledgeLibSQL storage isolation', () => {
  it('identifies domains configured for the same URL as one physical backend', () => {
    expect(new KnowledgeLibSQL({ url: 'file:shared.db' }).getStorageIsolationKey()).toBe(
      new KnowledgeLibSQL({ url: 'file:./shared.db' }).getStorageIsolationKey(),
    );
    expect(getLibSQLKnowledgeIsolationKey({ url: 'file:///tmp/shared.db' })).toBe(
      getLibSQLKnowledgeIsolationKey({ url: 'file://localhost/tmp/shared.db' }),
    );
    expect(getLibSQLKnowledgeIsolationKey({ url: 'libsql://EXAMPLE.com/db?mode=ro' })).toBe(
      getLibSQLKnowledgeIsolationKey({ url: 'libsql://example.com:443/db' }),
    );
    expect(new KnowledgeLibSQL({ url: 'file:first.db' }).getStorageIsolationKey()).not.toBe(
      new KnowledgeLibSQL({ url: 'file:second.db' }).getStorageIsolationKey(),
    );
    expect(new KnowledgeLibSQL({ url: 'file::memory:?cache=shared' }).getStorageIsolationKey()).toBe(
      new KnowledgeLibSQL({ url: 'file::memory:?cache=shared' }).getStorageIsolationKey(),
    );
    expect(new KnowledgeLibSQL({ url: ':memory:' }).getStorageIsolationKey()).not.toBe(
      new KnowledgeLibSQL({ url: ':memory:' }).getStorageIsolationKey(),
    );

    const firstClient = createClient({ url: 'file:first-client.db' });
    const secondClient = createClient({ url: 'file:second-client.db' });
    try {
      expect(getLibSQLKnowledgeIsolationKey({ client: firstClient })).toBe(
        getLibSQLKnowledgeIsolationKey({ client: secondClient }),
      );
      expect(getLibSQLKnowledgeIsolationKey({ client: firstClient, storageIsolationKey: 'first' })).not.toBe(
        getLibSQLKnowledgeIsolationKey({ client: secondClient, storageIsolationKey: 'second' }),
      );
    } finally {
      firstClient.close();
      secondClient.close();
    }
  });

  it('lets LibSQLStore callers override the isolation key', () => {
    const derived = new LibSQLStore({ id: 'derived', url: 'file:shared.db' });
    const overridden = new LibSQLStore({ id: 'overridden', url: 'file:shared.db', storageIsolationKey: 'tenant-a' });

    expect(overridden.stores.knowledge!.getStorageIsolationKey()).toBe('tenant-a');
    expect(derived.stores.knowledge!.getStorageIsolationKey()).toBe(
      new KnowledgeLibSQL({ url: 'file:shared.db' }).getStorageIsolationKey(),
    );
  });
});

createKnowledgeSchemaResetTests(async () => {
  const client = createClient({ url: ':memory:' });
  const store = new KnowledgeLibSQL({ client });
  await store.init();
  // A schema version this release doesn't know: init must refuse and only reset may replace it.
  await client.execute(`UPDATE "${TABLE_KNOWLEDGE_ACCESS_STATE}" SET schemaVersion = 5 WHERE id = 'knowledge'`);
  await client.execute('CREATE TABLE existing_domain (id TEXT PRIMARY KEY)');
  await client.execute("INSERT INTO existing_domain (id) VALUES ('preserved')");
  return {
    store,
    snapshot: async () => ({
      schema: (await client.execute('SELECT * FROM sqlite_master ORDER BY type, name')).rows,
      state: (await client.execute(`SELECT * FROM "${TABLE_KNOWLEDGE_ACCESS_STATE}"`)).rows,
    }),
    assertResetResult: async () => {
      expect((await client.execute('SELECT id FROM existing_domain')).rows[0]?.id).toBe('preserved');
      const tables = await client.execute(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'mastra\\_knowledge\\_%' ESCAPE '\\'",
      );
      const names = new Set(tables.rows.map(row => String(row.name)));
      expect(names).toEqual(
        new Set([
          ...KNOWLEDGE_PAGES_TABLE_NAMES,
          'mastra_knowledge_index_manifest',
          'mastra_knowledge_pin_audiences',
          'mastra_knowledge_page_links',
          'mastra_knowledge_importer_page_fills',
          'mastra_knowledge_schema_definitions',
          'mastra_knowledge_page_routes',
          'mastra_knowledge_coordination',
          ...Object.values(LIBSQL_KNOWLEDGE_SEQUENCE_TABLES),
        ]),
      );
    },
    cleanup: async () => client.close(),
  };
});

const legacyDir = mkdtempSync(join(tmpdir(), 'knowledge-legacy-'));
const legacyClient = createClient({ url: `file:${join(legacyDir, 'legacy.db')}` });
afterAll(() => {
  legacyClient.close();
  rmSync(legacyDir, { recursive: true, force: true });
});
const knowledgeTableNames = async () =>
  (
    await legacyClient.execute(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'mastra\\_knowledge\\_%' ESCAPE '\\'",
    )
  ).rows.map(row => String(row.name));

createKnowledgeLegacyUpgradeTests({
  createStore: () => new KnowledgeLibSQL({ client: legacyClient }),
  clear: async () => {
    for (const name of await knowledgeTableNames()) await legacyClient.execute(`DROP TABLE "${name}"`);
    await legacyClient.execute('DROP TABLE IF EXISTS existing_domain');
    await legacyClient.execute('CREATE TABLE existing_domain (id TEXT PRIMARY KEY)');
    await legacyClient.execute("INSERT INTO existing_domain (id) VALUES ('preserved')");
  },
  createPublishedLayout: async ({ rows }) => {
    await seedPublishedKnowledgeV1(legacyClient);
    await legacyClient.execute(
      `CREATE TABLE "${TABLE_KNOWLEDGE_ACCESS_STATE}" (id TEXT PRIMARY KEY, epoch INTEGER NOT NULL, schemaVersion INTEGER NOT NULL)`,
    );
    if (!rows) return;
    await legacyClient.execute(`INSERT INTO "${TABLE_KNOWLEDGE_ACCESS_STATE}" VALUES ('knowledge', 1, 2)`);
    await legacyClient.execute({
      sql: `INSERT INTO "mastra_knowledge_nodes" (id,type,name,canonicalName,kind,content,scope,scopeKey,version,mergedInto,createdAt,updatedAt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      args: ['01LEGACY', 'node', 'Legacy', 'legacy', 'task', 'body', '["org:acme"]', 'org:acme', 1, null, 'x', 'x'],
    });
  },
  recreateLegacyTables: async () => {
    await legacyClient.execute('CREATE TABLE IF NOT EXISTS mastra_knowledge_nodes (id TEXT PRIMARY KEY, name TEXT)');
    await legacyClient.execute('CREATE TABLE IF NOT EXISTS mastra_knowledge_records (id TEXT PRIMARY KEY)');
    await legacyClient.execute('CREATE TABLE IF NOT EXISTS mastra_knowledge_semantic_outbox (id TEXT PRIMARY KEY)');
    await legacyClient.execute("INSERT INTO mastra_knowledge_nodes (id, name) VALUES ('01OLD', 'Old')");
  },
  knowledgeTables: knowledgeTableNames,
  otherTableRows: async () =>
    Number((await legacyClient.execute('SELECT COUNT(*) AS n FROM existing_domain')).rows[0]!.n),
});

createKnowledgeImportersStorageTests(async () => {
  // File databases, so the reader is a real second connection.
  const dir = mkdtempSync(join(tmpdir(), 'knowledge-importers-'));
  const url = `file:${join(dir, 'knowledge.db')}`;
  const writer = createClient({ url });
  const readerClient = createClient({ url });
  const store = new KnowledgeLibSQL({ client: writer });
  await store.init();
  await store.importers!.init();
  const unprovisionedClient = createClient({ url: `file:${join(dir, 'unprovisioned.db')}` });
  return {
    store,
    reader: new KnowledgeLibSQL({ client: readerClient }),
    unprovisioned: {
      store: new KnowledgeLibSQL({ client: unprovisionedClient }),
      dropRefusals: async () => {
        await unprovisionedClient.execute('DROP TABLE mastra_knowledge_importer_refusals');
      },
      importerTablesExist: async () =>
        Number(
          (
            await unprovisionedClient.execute(
              "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name LIKE 'mastra\\_knowledge\\_importer\\_%' ESCAPE '\\'",
            )
          ).rows[0]!.n,
        ) === 10,
    },
    // One client's write transactions are serialized, which is what the lock tests observe.
    concurrentTransactions: true,
    cleanup: async () => {
      writer.close();
      readerClient.close();
      unprovisionedClient.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
});

const importerHostFixture = async () => {
  const dir = mkdtempSync(join(tmpdir(), 'knowledge-importer-host-'));
  const storage = new LibSQLStore({ id: 'importer-host', url: `file:${join(dir, 'knowledge.db')}` });
  return {
    storage,
    cleanup: async () => {
      await storage.close?.();
      rmSync(dir, { recursive: true, force: true });
    },
  };
};
createKnowledgeImporterHostTests(importerHostFixture);
createKnowledgeHostedImporterHostTests(importerHostFixture);
createKnowledgeImporterReadbackTests(importerHostFixture);

createKnowledgeImporterExportDDLTests(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'knowledge-importer-export-'));
  const url = `file:${join(dir, 'knowledge.db')}`;
  // LibSQL exports no page DDL: the pages domain provisions itself, the importer tables come from the export.
  const client = createClient({ url });
  await new KnowledgeLibSQL({ client }).init();
  for (const statement of KnowledgeLibSQL.getImportersExportDDL()) await client.execute(statement);
  client.close();
  const storage = new LibSQLStore({ id: 'importer-export', url, disableInit: true });
  return {
    storage,
    cleanup: async () => {
      await storage.close?.();
      rmSync(dir, { recursive: true, force: true });
    },
  };
});

describe('KnowledgeLibSQL before sequence tables', () => {
  it('creates, renames and imports pages when the sequence tables are missing and init is disabled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'knowledge-pre-sequence-host-'));
    const url = `file:${join(dir, 'knowledge.db')}`;
    const seeded = new LibSQLStore({ id: 'pre-sequence-host-seed', url });
    await seeded.getStore('knowledge');
    await seeded.init();
    await seeded.close?.();
    const client = createClient({ url });
    await client.execute('DROP TABLE IF EXISTS "mastra_knowledge_sequence_item_links"');
    await client.execute('DROP TABLE IF EXISTS "mastra_knowledge_sequence_items"');
    await client.execute('DROP TABLE IF EXISTS "mastra_knowledge_sequences"');
    client.close();
    const storage = new LibSQLStore({ id: 'pre-sequence-host', url, disableInit: true });
    try {
      await hostWritesWithoutSequenceTables(storage);
    } finally {
      await storage.close?.();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads every page as a plain page when the sequence tables are missing and init is disabled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'knowledge-pre-sequence-'));
    const url = `file:${join(dir, 'knowledge.db')}`;
    const seeded = new LibSQLStore({ id: 'pre-sequence-seed', url });
    const host = { author: 'host' };
    const seedKnowledge = (await seeded.getStore('knowledge'))!;
    const { scope } = await seedKnowledge.materializeScope({
      address: 'org:acme',
      declaration: 'org:$orgId',
      name: 'Acme',
      provenance: host,
    });
    const page = await seedKnowledge.createPage({ parentId: scope.id, name: 'Plain', provenance: host });
    const source = await seedKnowledge.createPage({ parentId: scope.id, name: 'Source', provenance: host });
    await seedKnowledge.replacePageBodyLinks({
      pageId: source.id,
      links: [{ ref: 'Plain', toPageId: page.id, count: 1 }],
    });
    await seeded.close?.();
    // A database from before sequences has no sequence tables.
    const client = createClient({ url });
    await client.execute('DROP TABLE IF EXISTS "mastra_knowledge_sequence_item_links"');
    await client.execute('DROP TABLE IF EXISTS "mastra_knowledge_sequence_items"');
    await client.execute('DROP TABLE IF EXISTS "mastra_knowledge_sequences"');
    client.close();
    const storage = new LibSQLStore({ id: 'pre-sequence', url, disableInit: true });
    try {
      const knowledge = (await storage.getStore('knowledge'))!;
      expect(await knowledge.sequences!.getSequence({ pageId: page.id })).toBeNull();
      expect(await knowledge.sequences!.listSequenceSummaries({ read: 'all', pageIds: [page.id] })).toEqual([]);
      expect(await knowledge.listPageLinks({ pageIds: [page.id], read: 'all' })).toEqual([
        { fromPageId: source.id, toPageId: page.id, kind: 'body', count: 1 },
      ]);
      expect(await knowledge.countPageLinks({ pageIds: [page.id], read: 'all' })).toEqual({
        [page.id]: { in: 1, out: 0 },
      });
      expect(await knowledge.listItemLinkWindow({ pageId: page.id, itemIds: ['missing'], read: 'all' })).toEqual([]);
      // Page writes refresh the items linking a page; with no item tables none link it.
      expect(
        await knowledge.sequences!.listItemLinkSources({
          refs: ['plain'],
          toPageIds: [page.id],
          sequenceIds: [page.id],
        }),
      ).toEqual([]);
    } finally {
      await storage.close?.();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('KnowledgeLibSQL clear-all', () => {
  it('clears sequences and pages together, so a failed page clear keeps every sequence', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'knowledge-clear-atomic-'));
    const url = `file:${join(dir, 'knowledge.db')}`;
    const storage = new LibSQLStore({ id: 'clear-atomic', url });
    const client = createClient({ url });
    try {
      const knowledge = (await storage.getStore('knowledge'))!;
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
      await client.execute(
        `CREATE TRIGGER refuse_clear BEFORE DELETE ON mastra_knowledge_pages BEGIN SELECT RAISE(ABORT, 'page clear refused'); END`,
      );
      await expect(knowledge.dangerouslyClearAll()).rejects.toThrow('page clear refused');
      expect(await knowledge.sequences!.getSequence({ pageId: page.id })).not.toBeNull();
      const items = await knowledge.sequences!.listItems({ sequenceId: page.id, read: 'all', limit: 10 });
      expect(items.items.map(item => item.body)).toEqual(['Kept']);
    } finally {
      client.close();
      await storage.close?.();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('KnowledgeLibSQL stamp scope lifecycle', () => {
  it('counts and links only items stamped to live scopes', async () => {
    const client = createClient({ url: 'file::memory:' });
    try {
      const knowledge = new KnowledgeLibSQL({ client });
      await knowledge.init();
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
      await client.execute({
        sql: 'UPDATE mastra_knowledge_pages SET deletedAt = ? WHERE id = ?',
        args: [new Date().toISOString(), stamp.id],
      });
      expect(await count()).toBe(1);
      expect(await linkers()).toEqual([]);
    } finally {
      client.close();
    }
  });
});

describe('KnowledgeLibSQL item link window', () => {
  it('returns no links of an item hidden between the visibility read and the edge reads', async () => {
    const raw = createClient({ url: 'file::memory:' });
    let hideAfterCheck: (() => Promise<unknown>) | undefined;
    // Runs the hide right after the window confirms the item is visible, before it reads the edges.
    const client = new Proxy(raw, {
      get(target, key) {
        if (key !== 'execute') {
          const value = Reflect.get(target, key, target);
          return typeof value === 'function' ? value.bind(target) : value;
        }
        return async (...args: Parameters<typeof raw.execute>) => {
          const result = await raw.execute(...args);
          const sql = typeof args[0] === 'string' ? args[0] : args[0].sql;
          if (hideAfterCheck && sql.includes('AS ok')) {
            const hide = hideAfterCheck;
            hideAfterCheck = undefined;
            await hide();
          }
          return result;
        };
      },
    });
    try {
      const knowledge = new KnowledgeLibSQL({ client });
      await knowledge.init();
      const provenance = { author: 'host' };
      const { scope } = await knowledge.materializeScope({
        address: 'org:window',
        declaration: 'org:$orgId',
        name: 'Window',
        provenance,
      });
      const page = await knowledge.createPage({ parentId: scope.id, name: 'Timeline', provenance });
      const runbook = await knowledge.createPage({ parentId: scope.id, name: 'Runbook', provenance });
      const sequences = knowledge.sequences!;
      await sequences.markSequence({ pageId: page.id });
      const { item } = await sequences.upsertItem({
        sequenceId: page.id,
        externalId: 'src',
        title: 'Links out',
        occurredAt: new Date(0),
        bodyLinks: [{ ref: 'Runbook', toPageId: runbook.id, toItemId: null, count: 1 }],
        resolvedSchema: null,
        writtenBy: 'importer:test',
      });
      const window = async () =>
        (await knowledge.listItemLinkWindow({ pageId: page.id, itemIds: [item.id], read: 'all' }))[0]?.out.edges ?? [];
      expect(await window()).toHaveLength(1);
      hideAfterCheck = () =>
        raw.execute({
          sql: 'UPDATE mastra_knowledge_sequence_items SET deletedAt = ? WHERE id = ?',
          args: [new Date().toISOString(), item.id],
        });
      expect(await window()).toEqual([]);
    } finally {
      raw.close();
    }
  });
});

describe('KnowledgeLibSQL stored sequence item count', () => {
  const provenance = { author: 'host' };
  const seed = async (client: ReturnType<typeof createClient>) => {
    const knowledge = new KnowledgeLibSQL({ client });
    await knowledge.init();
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
    return { page, count };
  };

  it('reads unstamped items from the stored count instead of counting them', async () => {
    const client = createClient({ url: 'file::memory:' });
    try {
      const { page, count } = await seed(client);
      const stored = await client.execute({
        sql: 'SELECT unstampedItemCount FROM mastra_knowledge_sequences WHERE pageId = ?',
        args: [page.id],
      });
      expect(Number(stored.rows[0]!.unstampedItemCount)).toBe(2);
      expect(await count()).toBe(2);
      // A count the summary takes from the column, not from the rows.
      await client.execute({
        sql: 'UPDATE mastra_knowledge_sequences SET unstampedItemCount = 40 WHERE pageId = ?',
        args: [page.id],
      });
      expect(await count()).toBe(40);
    } finally {
      client.close();
    }
  });

  it('counts the existing items of a database from before the stored count, once', async () => {
    const client = createClient({ url: 'file::memory:' });
    try {
      const { page, count } = await seed(client);
      for (const event of ['insert', 'update', 'delete']) {
        await client.execute(`DROP TRIGGER trg_kseq_items_count_${event}`);
      }
      await client.execute('ALTER TABLE mastra_knowledge_sequences DROP COLUMN unstampedItemCount');
      const upgraded = new KnowledgeLibSQL({ client });
      await upgraded.init();
      expect(await count()).toBe(2);
      await upgraded.init();
      expect(await count()).toBe(2);
      await upgraded.sequences!.upsertItem({
        sequenceId: page.id,
        externalId: 'd',
        title: 'd',
        occurredAt: new Date(0),
        resolvedSchema: null,
        writtenBy: 'importer:test',
      });
      expect(await count()).toBe(3);
    } finally {
      client.close();
    }
  });
});
createKnowledgeItemTypeTests(() => new KnowledgeLibSQL({ url: 'file::memory:?cache=shared' }));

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
  const client = createClient({ url: 'file::memory:?cache=shared' });
  try {
    await checkKnowledgeManifestUpgrade(new KnowledgeLibSQL({ client }), () =>
      client.execute('DROP TABLE mastra_knowledge_index_manifest'),
    );
  } finally {
    client.close();
  }
});
