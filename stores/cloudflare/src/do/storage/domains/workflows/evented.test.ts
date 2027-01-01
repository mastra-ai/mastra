import { afterAll, vi } from 'vitest';

import { describeEventedStoreCases } from '../../../../../../../packages/core/src/workflows/evented/test-utils/store-cases';
import { startDurableObject } from '../../__tests__/workerd';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const object = await startDurableObject();
afterAll(() => object.stop());

// The engine runs in Node and its storage in the object: these cases check the storage, not the engine in an object.
describeEventedStoreCases(name => {
  const tablePrefix = `${name}_`;
  let opened = 0;
  return {
    connect: async () => {
      const store = object.createStore(tablePrefix, `store-${opened++}`);
      await store.init();
      return store;
    },
    countV1Snapshots: async () => {
      const [row] = await object.query<{ n: number }>(
        `SELECT COUNT(*) AS n FROM ${tablePrefix}mastra_workflow_snapshot`,
      );
      return row!.n;
    },
  };
});
