import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgresStore } from '../index';
import { TEST_CONFIG } from '../test-utils';

const { host, port, user, password, database } = TEST_CONFIG as any;
const configFor = (db: string) => ({ host, port, user, password, database: db });

describe('schema setup across databases', () => {
  const suffix = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const databaseA = `schema_setup_a_${suffix}`;
  const databaseB = `schema_setup_b_${suffix}`;
  const admin = new Pool(configFor(database));
  const stores: PostgresStore[] = [];

  beforeAll(async () => {
    await admin.query(`CREATE DATABASE ${databaseA}`);
    await admin.query(`CREATE DATABASE ${databaseB}`);
  });

  // DROP DATABASE waits for a server-wide checkpoint. While the other workers write, that means
  // first finishing any checkpoint already in progress, then flushing their dirty buffers and
  // fsyncing ~180k files: about 6 s on a normal runner, over 10 s on a slower disk.
  afterAll(async () => {
    await Promise.all(stores.map(store => store.close()));
    await admin.query(`DROP DATABASE IF EXISTS ${databaseA} WITH (FORCE)`);
    await admin.query(`DROP DATABASE IF EXISTS ${databaseB} WITH (FORCE)`);
    await admin.end();
  }, 60_000);

  it('creates the schema in a second database that shares the schema name', async () => {
    const schemaName = 'tenant_schema';
    const storeA = new PostgresStore({ id: 'schema-setup-a', ...configFor(databaseA), schemaName });
    const storeB = new PostgresStore({ id: 'schema-setup-b', ...configFor(databaseB), schemaName });
    stores.push(storeA, storeB);

    await storeA.init();
    await expect(storeB.init()).resolves.toBeUndefined();

    for (const db of [databaseA, databaseB]) {
      const probe = new Pool(configFor(db));
      try {
        const { rows } = await probe.query(
          `SELECT count(*)::int AS count FROM information_schema.tables WHERE table_schema = $1`,
          [schemaName],
        );
        expect(rows[0].count).toBeGreaterThan(0);
      } finally {
        await probe.end();
      }
    }
  });
});
