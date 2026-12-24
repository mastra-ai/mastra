import { KNOWLEDGE_PAGES_TABLE_NAMES } from '@internal/core/knowledge-compat';
import {
  createKnowledgeKeepApartTests,
  checkKnowledgeManifestUpgrade,
  createKnowledgePageStoreTests,
  createKnowledgeSchemaDefinitionTests,
  createKnowledgeTypedPageTests,
  createKnowledgeSchemaResetTests,
} from '@internal/storage-test-utils';
import { ConsoleLogger } from '@mastra/core/logger';
import { KnowledgeConflictError } from '@mastra/core/storage';
import { expect, it, onTestFinished, vi } from 'vitest';

import { StoreOperationsMySQL } from '../operations';
import { useDisposableDatabase } from './test-database';
import { KnowledgeMySQL } from './index';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const { database, pool } = await useDisposableDatabase('knowledge_index');
const operations = new StoreOperationsMySQL({ pool, database });
const createStore = () => new KnowledgeMySQL({ pool, operations });

// A plain SELECT sees this snapshot even after another writer commits. A locking read sees the current version.
function afterSnapshot(count: number, resume: () => Promise<unknown>) {
  const acquire = pool.getConnection.bind(pool);
  const spy = vi.spyOn(pool, 'getConnection');
  onTestFinished(() => {
    spy.mockRestore();
  });
  for (let i = 0; i < count; i++) {
    spy.mockImplementationOnce(async () => {
      const connection = await acquire();
      vi.spyOn(connection, 'beginTransaction').mockImplementationOnce(async () => {
        await connection.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        await connection.query('START TRANSACTION WITH CONSISTENT SNAPSHOT');
        await resume();
      });
      return connection;
    });
  }
}

it('warns why creating definition storage failed', async () => {
  const store = createStore();
  await store.dangerouslyReset();
  await pool.query('DROP TABLE mastra_knowledge_schema_definitions');
  const connection = await pool.getConnection();
  const query = connection.query.bind(connection);
  const acquire = vi.spyOn(pool, 'getConnection').mockResolvedValueOnce(
    new Proxy(connection, {
      get(target, key) {
        if (key !== 'query') return Reflect.get(target, key);
        return (sql: string, values?: unknown[]) => {
          if (/^CREATE TABLE.*mastra_knowledge_schema_definitions/.test(sql))
            throw new Error('Disk full at mysql://app:private@example.org/db');
          return query(sql, values);
        };
      },
    }),
  );
  const warn = vi.spyOn(ConsoleLogger.prototype, 'warn');
  try {
    await store.init();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Disk full'));
    expect(JSON.stringify(warn.mock.calls)).not.toContain('example.org');
  } finally {
    warn.mockRestore();
    acquire.mockRestore();
  }
});

createKnowledgeSchemaDefinitionTests(createStore, () => pool.query('DROP TABLE mastra_knowledge_schema_definitions'));

createKnowledgeTypedPageTests(
  async () => {
    const store = createStore();
    await store.dangerouslyReset();
    return store;
  },
  () => {
    let started = 0;
    let release!: () => void;
    const ready = new Promise<void>(resolve => {
      release = resolve;
    });
    afterSnapshot(2, async () => {
      if (++started === 2) release();
      await ready;
    });
  },
);

it.each(['move', 'delete'])('rejects a %s from a stale snapshot', async op => {
  const store = createStore();
  await store.dangerouslyReset();
  const provenance = { author: 'host' };
  const { scope } = await store.materializeScope({
    address: 'docs:books',
    declaration: 'docs:$id',
    name: 'Books',
    provenance,
  });
  const destination = await store.createPage({ parentId: scope.id, name: 'Folder', provenance });
  const page = await store.createPage({ parentId: scope.id, name: 'Story', provenance });
  const edit = { id: page.id, expectedVersion: page.version };
  afterSnapshot(1, () => store.updatePage({ ...edit, name: 'New title', provenance }));
  const write =
    op === 'move'
      ? store.movePage({ ...edit, parentId: destination.id, provenance })
      : store.deletePage({ ...edit, deletedBy: 'host' });
  await expect(write).rejects.toBeInstanceOf(KnowledgeConflictError);
  expect(await store.getPage({ id: page.id, read: 'all' })).toMatchObject({
    parentId: scope.id,
    name: 'New title',
    version: page.version + 1,
  });
});

createKnowledgePageStoreTests(async () => {
  const store = createStore();
  await store.dangerouslyReset();
  return store;
});

createKnowledgeKeepApartTests(async () => {
  const store = createStore();
  await store.dangerouslyReset();
  return store;
});

createKnowledgeSchemaResetTests(async () => {
  const store = createStore();
  await store.dangerouslyReset();
  // A schema version this release doesn't know: init must refuse and only reset may replace it.
  await pool.query("UPDATE `mastra_knowledge_access_state` SET schemaVersion = 5 WHERE id = 'knowledge'");
  await pool.query('CREATE TABLE IF NOT EXISTS `existing_domain` (id VARCHAR(64) PRIMARY KEY)');
  await pool.query("INSERT IGNORE INTO `existing_domain` (id) VALUES ('preserved')");
  return {
    store,
    snapshot: async () => {
      const [tables] = await pool.query("SHOW TABLES LIKE 'mastra\\_knowledge\\_%'");
      const [state] = await pool.query('SELECT * FROM `mastra_knowledge_access_state`');
      return { tables, state };
    },
    assertResetResult: async () => {
      const [preserved] = await pool.query('SELECT id FROM `existing_domain`');
      expect(preserved).toEqual([{ id: 'preserved' }]);
      const [tables] = await pool.query(
        "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name LIKE 'mastra\\_knowledge\\_%'",
      );
      expect(new Set((tables as Array<{ name: string }>).map(row => row.name))).toEqual(
        new Set([
          ...KNOWLEDGE_PAGES_TABLE_NAMES,
          'mastra_knowledge_index_manifest',
          'mastra_knowledge_pin_audiences',
          'mastra_knowledge_page_links',
          'mastra_knowledge_schema_definitions',
        ]),
      );
    },
    cleanup: async () => {
      await pool.query('DROP TABLE IF EXISTS `existing_domain`');
    },
  };
});

it('adds the manifest to existing schema 4 without resetting pages', async () => {
  const store = createStore();
  await store.dangerouslyReset();
  await checkKnowledgeManifestUpgrade(store, () => pool.query('DROP TABLE mastra_knowledge_index_manifest'));
});
