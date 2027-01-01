import { afterAll, vi } from 'vitest';
import { describeEventedStoreCases } from '../../../../../../packages/core/src/workflows/evented/test-utils/store-cases';
import { createTestDatabase } from '../../test-database';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

describeEventedStoreCases(async name => {
  const db = await createTestDatabase(name);
  afterAll(() => db.drop());
  const reader = db.openStore();
  return {
    connect: () => db.openEventedStore(),
    countV1Snapshots: async () => {
      await reader.init();
      const { recordset } = await reader.pool.request().query('SELECT COUNT(*) AS n FROM mastra_workflow_snapshot');
      return recordset[0].n;
    },
  };
});
