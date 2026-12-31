import { randomUUID } from 'node:crypto';
import type { RowDataPacket } from 'mysql2/promise';
import { beforeEach, expect } from 'vitest';
import { describeEventedStoreCases } from '../../../../../../packages/core/src/workflows/evented/test-utils/store-cases';
import { useStoreDatabase } from '../../test-utils';

beforeEach(() => {
  // Some cases name their runs after the test, and MySQL run ids hold at most 191 characters.
  expect.setState({ currentTestName: randomUUID() });
});

describeEventedStoreCases(async name => {
  const { open, pool } = await useStoreDatabase(name);
  return {
    connect: async () => {
      const store = open(name);
      await store.init();
      return store;
    },
    countV1Snapshots: async () => {
      const [rows] = await pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM mastra_workflow_snapshot');
      return Number(rows[0]!.n);
    },
  };
});
