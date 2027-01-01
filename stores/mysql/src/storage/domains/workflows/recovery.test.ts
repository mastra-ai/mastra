import { afterEach, beforeAll, describe } from 'vitest';
import { describeNestedRestartCases } from '../../../../../../packages/core/src/workflows/test-utils/nested-restart-cases';
import { describeStaleDriverCases } from '../../../../../../packages/core/src/workflows/test-utils/stale-driver-cases';
import type { MySQLStore } from '../../index';
import { useStoreDatabase } from '../../test-utils';

describe('MySQL runs taken over or restarted by another process', async () => {
  const { open } = await useStoreDatabase('recovery');
  const storage = open('recovery');
  const opened: MySQLStore[] = [];
  beforeAll(() => storage.init());
  afterEach(() => Promise.allSettled(opened.splice(0).map(store => store.close())));

  describeStaleDriverCases({ getStorage: () => storage });
  describeNestedRestartCases({
    createStorage: async () => {
      const store = open('recovery');
      opened.push(store);
      await store.init();
      return store;
    },
  });
});
