vi.hoisted(() => {
  process.env.MASTRA_AGENT_THREAD_LEASE_TTL_MS = '600';
});

import { beforeAll, describe, vi } from 'vitest';
import { describeRecoveryExitCases } from '../../../../../../packages/core/src/mastra/test-utils/recovery-exit-cases';
import { describeNestedRestartCases } from '../../../../../../packages/core/src/workflows/test-utils/nested-restart-cases';
import { describeStaleDriverCases } from '../../../../../../packages/core/src/workflows/test-utils/stale-driver-cases';
import { useStoreDatabase } from '../../test-utils';

// Runs taken over, restarted or shared between Mastra instances on one MySQL database.
describe('MySQL runs across instances', async () => {
  const { open } = await useStoreDatabase('recovery');
  const storage = open('recovery');
  // Each instance opens its own connection pool, as separate pods do.
  const connect = async () => {
    const instance = open('recovery');
    await instance.init();
    return instance;
  };
  beforeAll(() => storage.init());

  describeStaleDriverCases({ getStorage: () => storage });
  describeNestedRestartCases({ createStorage: connect });
  describeRecoveryExitCases({
    getStorage: () => storage,
    connect,
    cases: [
      { pubsub: 'broker', exit: 'crashes' },
      { pubsub: 'broker', exit: 'shuts down' },
    ],
  });
});
