import { createPool } from 'mysql2/promise';
import { afterAll } from 'vitest';

const ROOT_CONFIG = {
  host: process.env.MYSQL_HOST || 'localhost',
  port: Number(process.env.MYSQL_PORT) || 3306,
  user: process.env.MYSQL_ROOT_USER || 'root',
  password: process.env.MYSQL_ROOT_PASSWORD || 'root',
  allowPublicKeyRetrieval: true,
};

/**
 * Knowledge tests drop and alter Knowledge tables, so each test file gets its own disposable database
 * (created with the test container's root account) instead of racing the other files on the shared one.
 */
export async function useDisposableDatabase(prefix: string) {
  const database = `${prefix}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const admin = createPool({ ...ROOT_CONFIG, connectionLimit: 1 });
  try {
    await admin.query(`CREATE DATABASE \`${database}\``);
  } catch (error) {
    await admin.end();
    throw error;
  }
  const pool = createPool({ ...ROOT_CONFIG, database, connectionLimit: 10 });
  afterAll(async () => {
    try {
      await pool.end();
    } finally {
      try {
        await admin.query(`DROP DATABASE IF EXISTS \`${database}\``);
      } finally {
        await admin.end();
      }
    }
  });
  return { database, pool };
}
