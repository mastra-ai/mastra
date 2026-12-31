/**
 * Every shared case of the evented engine on a store whose workflow step guards decide which
 * delivery of an event wins. A storage package calls this once; add a new group of cases here.
 */
import { beforeAll, describe, expect } from 'vitest';
import type { MastraStorage } from '../../../storage';
import { describeFinishedOccurrenceCases } from './finished-occurrence-cases';
import { describeLoopCallbackFailures } from './loop-callback-failure-cases';
import { describeNestedStateRedeliveryCases } from './nested-state-redelivery-cases';
import { describeOccurrenceReplayCases } from './occurrence-replay-cases';
import { describeResumeOccurrenceCases } from './resume-occurrence-cases';
import { describeStepClaimCases } from './step-claim-cases';

export interface EventedCasesDatabase {
  /** Opens an initialized store with connections of its own, as another process would. */
  connect: () => Promise<MastraStorage>;
  /** Counts the rows of the v1 snapshot table, which a storage v2 run must not write to. */
  countV1Snapshots: () => Promise<number>;
}

/**
 * `useDatabase` creates an empty database, or a namespace in one, called `name`. It runs while the
 * tests are collected, so it can register the `afterAll` that closes its stores and removes it.
 */
export function describeEventedStoreCases(
  useDatabase: (name: string) => EventedCasesDatabase | Promise<EventedCasesDatabase>,
) {
  const describeOnDatabase = (
    title: string,
    name: string,
    cases: (database: EventedCasesDatabase & { getStorage: () => MastraStorage }) => void,
  ) =>
    describe(title, async () => {
      const database = await useDatabase(name);
      let storage: MastraStorage;
      beforeAll(async () => {
        storage = await database.connect();
        expect((await storage.getStore('workflows'))!.supportsWorkflowStepGuards()).toBe(true);
      });
      cases({ ...database, getStorage: () => storage });
    });

  describeOnDatabase('evented step deliveries', 'evented', ({ getStorage, connect }) => {
    describeStepClaimCases({ getStorage, stepGuards: true });
    describeLoopCallbackFailures({ getStorage });
    describeFinishedOccurrenceCases({ getStorage, stepGuards: true, connect });
    describeNestedStateRedeliveryCases({ getStorage });
  });

  // One database per version, for the count of v1 snapshots.
  for (const storageVersion of [1, 2] as const) {
    describeOnDatabase(
      `evented occurrences on storage v${storageVersion}`,
      `evented_v${storageVersion}`,
      ({ getStorage, countV1Snapshots }) => {
        describeOccurrenceReplayCases({ getStorage, storageVersion, countV1Snapshots });
        describeResumeOccurrenceCases({ getStorage, storageVersion, countV1Snapshots });
      },
    );
  }
}
