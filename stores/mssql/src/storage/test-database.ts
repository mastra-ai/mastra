import sql from 'mssql';
import { MSSQLStore } from './index';

const SERVER = {
  server: process.env.MSSQL_HOST || 'localhost',
  port: Number(process.env.MSSQL_PORT) || 1433,
  user: process.env.MSSQL_USER || 'sa',
  password: process.env.MSSQL_PASSWORD || 'Your_password123',
};

/** Creates an empty database for one test file. `drop` closes its stores and removes it. */
export async function createTestDatabase(prefix: string) {
  const options = { encrypt: true, trustServerCertificate: true };
  const database = `${prefix}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const admin = await new sql.ConnectionPool({ ...SERVER, database: 'master', options }).connect();
  try {
    await admin.request().query(`CREATE DATABASE [${database}]`);
  } catch (error) {
    await admin.close();
    throw error;
  }
  const stores: MSSQLStore[] = [];
  return {
    /** A store with its own pool, not initialized yet. */
    openStore(config: { schemaName?: string } = {}) {
      const store = new MSSQLStore({ ...SERVER, ...config, id: `${prefix}-${stores.length}`, database });
      stores.push(store);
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
