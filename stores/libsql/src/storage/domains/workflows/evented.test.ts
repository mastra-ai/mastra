import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from '@libsql/client';
import { afterAll } from 'vitest';
import { describeEventedStoreCases } from '../../../../../../packages/core/src/workflows/evented/test-utils/store-cases';
import { LibSQLStore } from '../../index';

describeEventedStoreCases(name => {
  const dir = mkdtempSync(join(tmpdir(), `mastra-${name}-`));
  const url = `file:${join(dir, 'runs.db')}`;
  const stores: LibSQLStore[] = [];
  afterAll(async () => {
    await Promise.all(stores.map(store => store.close()));
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  return {
    // Each store opens its own client on the same file, as separate pods share one database.
    connect: async () => {
      const store = new LibSQLStore({ id: name, url });
      stores.push(store);
      await store.init();
      return store;
    },
    countV1Snapshots: async () => {
      const client = createClient({ url });
      try {
        const { rows } = await client.execute('SELECT count(*) AS n FROM mastra_workflow_snapshot');
        return Number(rows[0]!.n);
      } finally {
        client.close();
      }
    },
  };
});
