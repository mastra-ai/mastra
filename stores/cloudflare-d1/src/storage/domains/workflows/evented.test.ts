import { Miniflare } from 'miniflare';
import { afterAll, describe, vi } from 'vitest';

import { describeFinishedOccurrenceCases } from '../../../../../../packages/core/src/workflows/evented/test-utils/finished-occurrence-cases';
import { describeLoopCallbackFailures } from '../../../../../../packages/core/src/workflows/evented/test-utils/loop-callback-failure-cases';
import { describeNestedStateRedeliveryCases } from '../../../../../../packages/core/src/workflows/evented/test-utils/nested-state-redelivery-cases';
import { describeOccurrenceReplayCases } from '../../../../../../packages/core/src/workflows/evented/test-utils/occurrence-replay-cases';
import { describeResumeOccurrenceCases } from '../../../../../../packages/core/src/workflows/evented/test-utils/resume-occurrence-cases';
import { describeStepClaimCases } from '../../../../../../packages/core/src/workflows/evented/test-utils/step-claim-cases';
import { D1Store } from '../../index';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const mf = new Miniflare({ modules: true, script: 'export default {};', d1Databases: { TEST_DB: ':memory:' } });
const binding = await mf.getD1Database('TEST_DB');
afterAll(() => mf.dispose());

async function createStore(tablePrefix: string) {
  const store = new D1Store({ id: tablePrefix, binding, tablePrefix });
  await store.init();
  return store;
}

// The evented engine with step guards, which only let one delivery of an event write a step.
describe('evented workflows on D1', async () => {
  const storage = await createStore('evented_');
  const getStorage = () => storage;

  describeStepClaimCases({ getStorage, stepGuards: true });
  describeLoopCallbackFailures({ getStorage });
  describeFinishedOccurrenceCases({ getStorage, stepGuards: true, connect: () => createStore('evented_') });
  describeNestedStateRedeliveryCases({ getStorage });
});

describe.each([1, 2] as const)('evented occurrence replay on D1, storage v%i', async storageVersion => {
  const tablePrefix = `replay_v${storageVersion}_`;
  const storage = await createStore(tablePrefix);
  const getStorage = () => storage;
  const countV1Snapshots = async () => {
    const row = await binding
      .prepare(`SELECT COUNT(*) AS n FROM ${tablePrefix}mastra_workflow_snapshot`)
      .first<{ n: number }>();
    return row!.n;
  };

  describeOccurrenceReplayCases({ getStorage, storageVersion, countV1Snapshots });
  describeResumeOccurrenceCases({ getStorage, storageVersion, countV1Snapshots });
});
