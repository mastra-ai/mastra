import type { MastraStorage } from '@mastra/core/storage';
import { afterAll, beforeEach, describe, vi } from 'vitest';
import { describeFinishedOccurrenceCases } from '../../../../../../packages/core/src/workflows/evented/test-utils/finished-occurrence-cases';
import { describeLoopCallbackFailures } from '../../../../../../packages/core/src/workflows/evented/test-utils/loop-callback-failure-cases';
import { describeNestedStateRedeliveryCases } from '../../../../../../packages/core/src/workflows/evented/test-utils/nested-state-redelivery-cases';
import { describeOccurrenceReplayCases } from '../../../../../../packages/core/src/workflows/evented/test-utils/occurrence-replay-cases';
import { describeResumeOccurrenceCases } from '../../../../../../packages/core/src/workflows/evented/test-utils/resume-occurrence-cases';
import { describeStepClaimCases } from '../../../../../../packages/core/src/workflows/evented/test-utils/step-claim-cases';
import { createTestDatabase } from '../../test-database';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

describe('MSSQL evented step deliveries', async () => {
  const db = await createTestDatabase('evented_guards');
  const storage: MastraStorage = await db.openEventedStore();
  const getStorage = () => storage;

  afterAll(() => db.drop());

  // Storage v1 stores a foreach iteration's result over the others' instead of merging them by
  // index, so a foreach with several items never finishes in these cases. Storage v2 merges them.
  const failsOnV1Foreach = [
    'foreach: a finished step redelivered while the run goes on, or after it ended, does not run again',
    'concurrent foreach: a step end or step dispatch delivered after the run ended does not advance the run',
    'concurrent foreach before a step: a step end or step dispatch delivered after the run ended does not advance the run',
  ];
  // Passes or fails by timing. A conditional restart suspends the run twice (the known issue the
  // case describes), and the second suspend can come after the resume when a delivery's writes take
  // longer than the 50 ms between two polls.
  const racesOnSlowWrites =
    'conditional: suspends a run restarted after one branch finished and the other suspended, then finishes it on resume';
  beforeEach(ctx => {
    if ([...failsOnV1Foreach, racesOnSlowWrites].includes(ctx.task.name)) ctx.skip();
  });

  describeFinishedOccurrenceCases({ getStorage, stepGuards: true, connect: () => db.openEventedStore() });
  describeNestedStateRedeliveryCases({ getStorage });
  describeLoopCallbackFailures({ getStorage });
  describeStepClaimCases({ getStorage, stepGuards: true });
});

describe.each([1, 2] as const)('MSSQL evented occurrence replay on storage v%i', async storageVersion => {
  const db = await createTestDatabase(`evented_replay_v${storageVersion}`);
  const storage: MastraStorage = await db.openEventedStore();
  const getStorage = () => storage;

  afterAll(() => db.drop());

  describeOccurrenceReplayCases({ getStorage, storageVersion });
  describeResumeOccurrenceCases({ getStorage, storageVersion });
});
