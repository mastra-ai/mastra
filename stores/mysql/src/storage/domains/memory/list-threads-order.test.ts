import type { MemoryStorage } from '@mastra/core/storage';
import { createPool } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MySQLStore } from '../../index';

const ROOT_CONFIG = {
  host: process.env.MYSQL_HOST || 'localhost',
  port: Number(process.env.MYSQL_PORT) || 3306,
  user: process.env.MYSQL_ROOT_USER || 'root',
  password: process.env.MYSQL_ROOT_PASSWORD || 'root',
  allowPublicKeyRetrieval: true,
};

const database = `list_threads_order_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;

// Memory places hidden branch rows against a page by (sort field, id), so the store must break
// sort-field ties by id in the same direction.
describe('MemoryMySQL.listThreads order', () => {
  let mysqlStore: MySQLStore;
  let store: MemoryStorage;
  const sameTime = new Date('2025-01-01T00:00:00.000Z');

  beforeAll(async () => {
    const admin = createPool({ ...ROOT_CONFIG, connectionLimit: 1 });
    await admin.query(`CREATE DATABASE \`${database}\``);
    await admin.end();
    mysqlStore = new MySQLStore({ ...ROOT_CONFIG, database, id: 'list-threads-order' });
    await mysqlStore.init();
    store = (await mysqlStore.getStore('memory'))!;
    // Saved out of id order so insertion order can't stand in for the tie-break.
    for (const id of ['tie-c', 'tie-a', 'tie-d', 'tie-b']) {
      await store.saveThread({
        thread: { id, resourceId: 'resource-1', title: id, metadata: {}, createdAt: sameTime, updatedAt: sameTime },
      });
    }
  });

  afterAll(async () => {
    await mysqlStore?.close().catch(() => {});
    const admin = createPool({ ...ROOT_CONFIG, connectionLimit: 1 });
    await admin.query(`DROP DATABASE IF EXISTS \`${database}\``);
    await admin.end();
  });

  it.each([
    ['ASC', ['tie-a', 'tie-b', 'tie-c', 'tie-d']],
    ['DESC', ['tie-d', 'tie-c', 'tie-b', 'tie-a']],
  ] as const)('breaks equal createdAt by id %s across pages', async (direction, expected) => {
    const ids = [];
    for (let page = 0; page < 2; page += 1) {
      const result = await store.listThreads({
        filter: { resourceId: 'resource-1' },
        orderBy: { field: 'createdAt', direction },
        page,
        perPage: 2,
      });
      ids.push(...result.threads.map(thread => thread.id));
    }
    expect(ids).toEqual(expected);
  });
});
