import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PoolAdapter } from './client';

const direct = 'postgresql://postgres:postgres@localhost:5437/postgres';
const pooled = 'postgresql://postgres:postgres@localhost:6433/postgres';

describe('noneWithLockTimeout', () => {
  const table = `lock_timeout_probe_${Date.now()}`;

  // PgBouncer reaches Postgres through this Toxiproxy proxy.
  beforeAll(async () => {
    const proxies = 'http://localhost:8475/proxies';
    await fetch(`${proxies}/pg`, { method: 'DELETE' });
    const created = await fetch(proxies, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'pg', listen: '0.0.0.0:5432', upstream: 'db:5432', enabled: true }),
    });
    if (!created.ok) throw new Error(`toxiproxy create failed: ${created.status} ${await created.text()}`);
  });

  afterAll(async () => {
    const pool = new Pool({ connectionString: direct });
    await pool.query(`DROP TABLE IF EXISTS ${table}_direct, ${table}_pooled`);
    await pool.end();
  });

  // The test server's own lock_timeout is 500ms, so use a shorter limit to see it applied.
  it.each([
    { name: 'direct', connectionString: direct, during: '200ms' },
    { name: 'pooled', connectionString: pooled, during: '500ms' },
  ])('never leaves the limit on a $name session', async ({ name, connectionString, during }) => {
    const pool = new Pool({ connectionString, max: 1 });
    try {
      // The table records the limit that was in force while the statement ran.
      await new PoolAdapter(pool).noneWithLockTimeout(
        `CREATE TABLE ${table}_${name} AS SELECT current_setting('lock_timeout') AS value`,
        200,
      );
      expect((await pool.query(`SELECT value FROM ${table}_${name}`)).rows).toEqual([{ value: during }]);
      expect((await pool.query('SHOW lock_timeout')).rows).toEqual([{ lock_timeout: '500ms' }]);
    } finally {
      await pool.end();
    }
  });
});
