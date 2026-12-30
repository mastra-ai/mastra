import { describe } from 'vitest';
import { describeSiblingInstanceCases } from '../../../../packages/core/src/agent/durable/test-utils/sibling-instance-cases';
import { useStoreDatabase } from './test-utils';

// MySQL guards workflow steps, so durable-agent steps go to the shared broker topic rather than
// staying process-local: a sibling instance in the same process receives them too.
describe('MySQL sibling Mastra instances', async () => {
  const { open } = await useStoreDatabase('siblings');
  describeSiblingInstanceCases({
    createStorage: async () => {
      const store = open('siblings');
      await store.init();
      // The cases reuse thread ids, so each starts from an empty store.
      await (await store.getStore('memory'))!.dangerouslyClearAll();
      await (await store.getStore('workflows'))!.dangerouslyClearAll();
      return store;
    },
  });
});
