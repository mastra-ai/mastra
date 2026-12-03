import { afterEach, describe, expect, it } from 'vitest';

import type { PostgresStoreConfig } from '../shared/config';
import { connectionString, TEST_CONFIG } from './test-utils';
import { PostgresStore } from '.';

const host = TEST_CONFIG as PostgresStoreConfig & { host: string; port: number; database: string; user: string };

const stores: PostgresStore[] = [];
afterEach(async () => {
  await Promise.all(stores.splice(0).map(store => store.close()));
});

async function checkedOutPipeline(config: PostgresStoreConfig): Promise<boolean> {
  const store = new PostgresStore({ ...config, disableInit: true });
  stores.push(store);
  const client = await store.pool.connect();
  try {
    await client.query('SELECT 1');
    return client.pipeline;
  } finally {
    client.release();
  }
}

describe('the pipeline option of PostgresStore', () => {
  it('pipelines the connections of a pool built from a connection string', async () => {
    expect(await checkedOutPipeline({ id: 'pipeline-url', connectionString, pipeline: true })).toBe(true);
    expect(await checkedOutPipeline({ id: 'plain-url', connectionString })).toBe(false);
  });

  it('pipelines the connections of a pool built from host settings', async () => {
    expect(await checkedOutPipeline({ ...host, id: 'pipeline-host', pipeline: true })).toBe(true);
    expect(await checkedOutPipeline({ ...host, id: 'plain-host' })).toBe(false);
  });

  // A password function without `host` takes the Cloud SQL connector branch, which passes the whole config to `pg`.
  it('pipelines the connections of a Cloud SQL connector config', async () => {
    const connector = {
      id: 'pipeline-connector',
      port: host.port,
      database: host.database,
      user: host.user,
      password: async () => (TEST_CONFIG as { password: string }).password,
      pipeline: true,
    } as PostgresStoreConfig;
    expect(await checkedOutPipeline(connector)).toBe(true);
  });
});
