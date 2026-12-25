import { beforeAll, describe, expect } from 'vitest';
import { describeOccurrenceReplayCases } from '../../../../../../packages/core/src/workflows/evented/test-utils/occurrence-replay-cases';
import { describeResumeOccurrenceCases } from '../../../../../../packages/core/src/workflows/evented/test-utils/resume-occurrence-cases';
import { useStoreDatabase } from '../../test-utils';

// The evented engine's redelivery cases against MySQL, whose step guards decide which delivery wins.
describe('MySQL evented workflows', async () => {
  const { open } = await useStoreDatabase('evented');
  const storage = open('evented');
  const getStorage = () => storage;

  beforeAll(async () => {
    await storage.init();
    expect((await storage.getStore('workflows'))!.supportsWorkflowStepGuards()).toBe(true);
  });

  describeOccurrenceReplayCases({ getStorage, storageVersion: 1 });
  describeResumeOccurrenceCases({ getStorage, storageVersion: 1 });
});
