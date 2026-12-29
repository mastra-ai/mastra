import type { MastraStorage } from '@mastra/core/storage';
import { afterAll, describe, vi } from 'vitest';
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
