import sql from 'mssql';
import { MSSQLStore } from './index';

const SERVER = {
  server: process.env.MSSQL_HOST || 'localhost',
  port: Number(process.env.MSSQL_PORT) || 1433,
  user: process.env.MSSQL_USER || 'sa',
  password: process.env.MSSQL_PASSWORD || 'Your_password123',
};

/**
 * Creates an empty database for one test file. `drop` closes its stores and removes it.
 * `rowVersioning` turns on READ_COMMITTED_SNAPSHOT, the default on Azure SQL Database, under which
 * plain reads take no locks.
 */
export async function createTestDatabase(prefix: string, { rowVersioning = false } = {}) {
  const options = { encrypt: true, trustServerCertificate: true };
  const database = `${prefix}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const admin = await new sql.ConnectionPool({ ...SERVER, database: 'master', options }).connect();
  try {
    await admin.request().query(`CREATE DATABASE [${database}]`);
    // Commits don't wait for the disk, which is slow in a container and no test here depends on.
    await admin.request().query(`ALTER DATABASE [${database}] SET DELAYED_DURABILITY = FORCED`);
    if (rowVersioning) await admin.request().query(`ALTER DATABASE [${database}] SET READ_COMMITTED_SNAPSHOT ON`);
  } catch (error) {
    await admin.close();
    throw error;
  }
  const stores: MSSQLStore[] = [];
  return {
    /** A store with its own pool, not initialized yet. */
    openStore(config: { schemaName?: string; skipDefaultIndexes?: boolean; options?: sql.IOptions } = {}) {
      const store = new MSSQLStore({
        ...SERVER,
        ...config,
        options: { ...options, ...config.options },
        id: `${prefix}-${stores.length}`,
        database,
      });
      stores.push(store);
      return store;
    },
    /**
     * An initialized store for the evented engine's shared cases, some of which race deliveries
     * within milliseconds or fire every pending timer. Its connections are open already, neither a
     * request nor taking a connection from the pool waits under a driver timeout, and a snapshot
     * fits one packet, since a request of several packets can wait about 40 ms for a delayed ACK.
     */
    async openEventedStore() {
      const poolConfig = {
        ...SERVER,
        database,
        options: { ...options, packetSize: 32_767 },
        requestTimeout: 0,
        validateConnection: 'socket',
      };
      const pool = new sql.ConnectionPool(poolConfig);
      const store = new MSSQLStore({ id: `${prefix}-${stores.length}`, pool });
      stores.push(store);
      await store.init();
      await Promise.all(Array.from({ length: 10 }, () => pool.request().query(`WAITFOR DELAY '00:00:00.100'`)));
      return store;
    },
    async drop() {
      await Promise.all(stores.map(store => store.close().catch(() => {})));
      try {
        await admin
          .request()
          .query(`ALTER DATABASE [${database}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${database}]`);
      } finally {
        await admin.close();
      }
    },
  };
}
