import { afterAll, beforeEach, describe, vi } from 'vitest';

import { describeFinishedOccurrenceCases } from '../../../../../../../packages/core/src/workflows/evented/test-utils/finished-occurrence-cases';
import { describeLoopCallbackFailures } from '../../../../../../../packages/core/src/workflows/evented/test-utils/loop-callback-failure-cases';
import { describeNestedStateRedeliveryCases } from '../../../../../../../packages/core/src/workflows/evented/test-utils/nested-state-redelivery-cases';
import { describeOccurrenceReplayCases } from '../../../../../../../packages/core/src/workflows/evented/test-utils/occurrence-replay-cases';
import { describeResumeOccurrenceCases } from '../../../../../../../packages/core/src/workflows/evented/test-utils/resume-occurrence-cases';
import { describeStepClaimCases } from '../../../../../../../packages/core/src/workflows/evented/test-utils/step-claim-cases';
import { startDurableObject } from '../../__tests__/workerd';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const object = await startDurableObject();
afterAll(() => object.stop());

// Fails in some runs, on any store whose calls take a few milliseconds: LibSQL fails it too with a 10 ms delay. The
// restart can run the suspended branch once more, as the case's own comment says, and that can overlap the resume.
const NONDETERMINISTIC =
  'conditional: suspends a run restarted after one branch finished and the other suspended, then finishes it on resume';
beforeEach(({ task, skip }) => skip(task.name === NONDETERMINISTIC, 'races in the evented engine on a slower store'));

async function createStore(tablePrefix: string, name?: string) {
  const store = object.createStore(tablePrefix, name);
  await store.init();
  return store;
}

// The engine runs in Node and its storage in the object: these cases check the storage, not the engine in an object.
describe('evented workflows on a Durable Object', async () => {
  const storage = await createStore('evented_');
  const getStorage = () => storage;

  describeStepClaimCases({ getStorage, stepGuards: true });
  describeLoopCallbackFailures({ getStorage });
  describeFinishedOccurrenceCases({ getStorage, stepGuards: true, connect: () => createStore('evented_', 'replica') });
  describeNestedStateRedeliveryCases({ getStorage });
});

describe.each([1, 2] as const)('evented occurrence replay on a Durable Object, storage v%i', async storageVersion => {
  const tablePrefix = `replay_v${storageVersion}_`;
  const storage = await createStore(tablePrefix);
  const getStorage = () => storage;
  const countV1Snapshots = async () => {
    const [row] = await object.query<{ n: number }>(`SELECT COUNT(*) AS n FROM ${tablePrefix}mastra_workflow_snapshot`);
    return row!.n;
  };

  describeOccurrenceReplayCases({ getStorage, storageVersion, countV1Snapshots });
  describeResumeOccurrenceCases({ getStorage, storageVersion, countV1Snapshots });
});
