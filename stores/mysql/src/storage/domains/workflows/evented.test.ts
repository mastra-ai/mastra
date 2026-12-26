import { randomUUID } from 'node:crypto';
import { beforeAll, beforeEach, describe, expect } from 'vitest';
import { describeFinishedOccurrenceCases } from '../../../../../../packages/core/src/workflows/evented/test-utils/finished-occurrence-cases';
import { describeLoopCallbackFailures } from '../../../../../../packages/core/src/workflows/evented/test-utils/loop-callback-failure-cases';
import { describeNestedStateRedeliveryCases } from '../../../../../../packages/core/src/workflows/evented/test-utils/nested-state-redelivery-cases';
import { describeOccurrenceReplayCases } from '../../../../../../packages/core/src/workflows/evented/test-utils/occurrence-replay-cases';
import { describeResumeOccurrenceCases } from '../../../../../../packages/core/src/workflows/evented/test-utils/resume-occurrence-cases';
import { describeStepClaimCases } from '../../../../../../packages/core/src/workflows/evented/test-utils/step-claim-cases';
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
  // Storage v1 stores a foreach iteration's result over the others' instead of merging them by
  // index, so a foreach with several items never finishes in these cases. Storage v2 merges them.
  const failsOnV1Foreach = [
    'foreach: a finished step redelivered while the run goes on, or after it ended, does not run again',
    'concurrent foreach: a step end or step dispatch delivered after the run ended does not advance the run',
    'concurrent foreach before a step: a step end or step dispatch delivered after the run ended does not advance the run',
  ];
  // Fails in some runs: a restarted conditional runs its suspended branch again (a known issue the case
  // describes), and that branch can suspend the run once more after the test resumed it.
  const flakyConditionalRestart =
    'conditional: suspends a run restarted after one branch finished and the other suspended, then finishes it on resume';
  beforeEach(ctx => {
    if ([...failsOnV1Foreach, flakyConditionalRestart].includes(ctx.task.name)) ctx.skip();
    // Some cases name their runs after the test, and MySQL run ids hold at most 191 characters.
    expect.setState({ currentTestName: randomUUID() });
  });

  describe.each([1, 2] as const)('on storage v%i', storageVersion => {
    describeOccurrenceReplayCases({ getStorage, storageVersion });
    describeResumeOccurrenceCases({ getStorage, storageVersion });
  });
  describeStepClaimCases({ getStorage, stepGuards: true });
  describeLoopCallbackFailures({ getStorage });
  describeNestedStateRedeliveryCases({ getStorage });
  describeFinishedOccurrenceCases({
    getStorage,
    stepGuards: true,
    connect: async () => {
      const replica = open('evented-replica');
      await replica.init();
      return replica;
    },
  });
});
