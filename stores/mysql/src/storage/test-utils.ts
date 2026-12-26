import { afterAll } from 'vitest';
import { useDisposableDatabase } from './domains/knowledge/test-database';
import { MySQLStore } from './index';

/**
 * A disposable database and a way to open stores on it. Each store has its own pool, so two stores
 * stand in for two processes. `pool` is for raw reads and writes in a test.
 */
export async function useStoreDatabase(prefix: string) {
  const { database, pool } = await useDisposableDatabase(prefix);
  const stores: MySQLStore[] = [];
  // Runs before the database is dropped: vitest runs afterAll hooks in reverse order.
  afterAll(() => Promise.allSettled(stores.map(store => store.close())));

  const open = (id: string, config: { skipDefaultIndexes?: boolean } = {}) => {
    const store = new MySQLStore({
      ...config,
      id,
      host: process.env.MYSQL_HOST || 'localhost',
      port: Number(process.env.MYSQL_PORT) || 3306,
      user: process.env.MYSQL_ROOT_USER || 'root',
      password: process.env.MYSQL_ROOT_PASSWORD || 'root',
      allowPublicKeyRetrieval: true,
      database,
      // Test files run in parallel and share the server's connection limit.
      max: 5,
    });
    stores.push(store);
    return store;
  };
  return { pool, open };
}
