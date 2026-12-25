// Shortens the workflow run leases too, so it can't share a file with cases that expect none to lapse.
vi.hoisted(() => {
  process.env.MASTRA_AGENT_THREAD_LEASE_TTL_MS = '600';
});

import { beforeAll, describe, vi } from 'vitest';
import { describeRecoveryExitCases } from '../../../../../../packages/core/src/mastra/test-utils/recovery-exit-cases';
import { useStoreDatabase } from '../../test-utils';

// Instances on one database, as pods share one (#28712).
describe('MySQL workflow recovery passes', async () => {
  const { open } = await useStoreDatabase('recovery_pass');
  const storage = open('recovery-pass');
  beforeAll(() => storage.init());

  describeRecoveryExitCases({
    getStorage: () => storage,
    // Each instance opens its own connection pool, as separate pods do.
    connect: async () => {
      const instance = open('recovery-pass');
      await instance.init();
      return instance;
    },
    cases: [
      { pubsub: 'broker', exit: 'crashes' },
      { pubsub: 'broker', exit: 'shuts down' },
    ],
  });
});
