import { createWorkflowStepGuardTests } from '@internal/storage-test-utils';
import { beforeAll, describe, expect } from 'vitest';
import { useStoreDatabase } from '../../test-utils';

// COR-1469: independent workers must not replace a committed occurrence with a stale delivery.
describe('MySQL workflow occurrence guards', async () => {
  const { open } = await useStoreDatabase('step_guard');
  const stores = ['a', 'b'].map(id => open(`step-guard-${id}`));

  beforeAll(async () => {
    for (const store of stores) {
      await store.init();
      expect((await store.getStore('workflows'))!.supportsWorkflowStepGuards()).toBe(true);
    }
  });

  createWorkflowStepGuardTests({ storage: stores[0]!, peerStorage: stores[1]! });
});
