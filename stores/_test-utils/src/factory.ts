import type { MastraStorage } from '@mastra/core/storage';
import { describe, beforeAll, afterAll } from 'vitest';
import { createAgentsTests } from './domains/agents';
import { createBackgroundTasksTests } from './domains/background-tasks';
import { createChannelsTests } from './domains/channels';
import { createDatasetsTests } from './domains/datasets';
import { createExperimentsTests } from './domains/experiments';
import { createFavoritesTests } from './domains/favorites';
import { createMemoryTest } from './domains/memory';
import { createNotificationsTests } from './domains/notifications';
import { createObservabilityTests } from './domains/observability';
import { createRunFencingTests } from './domains/run-fencing';
import { createSchedulesTests } from './domains/schedules';
import { createScoresTest } from './domains/scores';
import { createSkillsTests } from './domains/skills';
import { createToolProviderConnectionsTests } from './domains/tool-provider-connections';
import { createVaultTests } from './domains/vault';
import { createWorkflowDefinitionsTests } from './domains/workflow-definitions';
import { createWorkflowStepGuardTests } from './domains/workflow-step-guards';
import { createWorkflowsTests } from './domains/workflows';
export * from './domains/memory/data';
export * from './domains/workflows/data';
export * from './domains/scores/data';
export * from './domains/observability/data';
export * from './domains/agents/data';
export * from './domains/datasets/data';
export * from './domains/experiments/data';
export * from './domains/background-tasks/data';
export * from './domains/schedules/data';
export * from './domains/channels/data';
export * from './domains/tool-provider-connections/data';

/**
 * Test-specific feature flags for conditionally enabling test scenarios.
 * Unlike storage domain availability (checked via storage.stores), these flags
 * control whether specific operations within a domain are tested.
 */
export type TestCapabilities = {
  /** Whether the adapter supports listing scores by span (defaults to true) */
  listScoresBySpan?: boolean;
  /** Whether scorer-based pagination is guaranteed to be ordered newest-first. */
  deterministicScorePagination?: boolean;
  /**
   * Whether the adapter persists item-level tool mocks and experiment tool mock
   * reports (defaults to true). Adapters that reject them (e.g. MySQL) set this
   * to false so the round-trip suite asserts rejection instead of persistence.
   */
  toolMocks?: boolean;
  /** Whether identity-aware dataset item insertion is supported (defaults to true). */
  datasetItemIdentity?: boolean;
  /** Whether the test database can check the item version atomically when saving. */
  datasetItemVersionCheck?: boolean;
  /** Whether permanent dataset item purge is supported by the test topology (defaults to true). */
  datasetItemPurge?: boolean;
  /**
   * Whether late workflow-result writes preserve a deleted run. Concurrent adapters default to true;
   * adapters pending alignment under COR-1448 set this to false.
   */
  workflowResultsNoopWhenRunMissing?: boolean;
  /**
   * Whether batchDeleteTraces supports tenant-scoped deletion via
   * organizationId/resourceId (defaults to false). Adapters without tenant
   * columns must reject scoped calls; the suite asserts that rejection.
   */
  scopedTraceDeletion?: boolean;
  /**
   * Whether skills list/listResolved apply the `metadata` filter against the
   * resolved version (defaults to true). Pending adapters: MongoDB, MySQL, Spanner.
   */
  skillsMetadataFilter?: boolean;
  /**
   * Whether `saveThread` on a stored thread refuses another owner and keeps `createdAt` (defaults to
   * true). A store that inherits core's `updateThreadResourceId` can't, since it moves a thread
   * through `saveThread`.
   */
  threadOwnerCheck?: boolean;
  /** Whether `updateThreadResourceId` moves a thread and its messages as one write (defaults to true). */
  atomicThreadMove?: boolean;
  /** Whether concurrent `updateThread` calls keep each other's metadata keys (defaults to true). */
  atomicThreadUpdates?: boolean;
  /** Whether a message saved again keeps its stored `createdAt` (defaults to true). */
  savedMessagesKeepCreatedAt?: boolean;
  /**
   * Whether `saveMessages` returns the stored `createdAt` of a message saved again (defaults to
   * false: it returns the given one). Published versions of `@mastra/memory` reject a save whose
   * returned date differs from the given one, so a store should not start to return the stored one.
   */
  saveMessagesReturnsStoredDate?: boolean;
  /**
   * Whether `updateResource` with one field leaves the other alone when another write changes it at
   * the same time (defaults to true).
   */
  atomicResourceUpdates?: boolean;
  /**
   * Set to false when the test database can't store pending signals. Without it, a suite that gets a
   * peer fails when the store doesn't support them, so that they are not skipped by mistake.
   */
  pendingSignals?: boolean;
  /** The same for `mergeResourceWorkingMemory`: false when the store has no atomic merge. */
  workingMemoryMerge?: boolean;
};

export type TestSuiteOptions = {
  /**
   * A second storage instance on the same database, standing in for another
   * process in the tests that race calls across instances.
   */
  peerStorage?: MastraStorage;
};

export function createTestSuite(
  storage: MastraStorage,
  capabilities: TestCapabilities = {},
  { peerStorage }: TestSuiteOptions = {},
) {
  describe(storage.constructor.name, () => {
    beforeAll(async () => {
      const start = Date.now();
      console.log('Initializing storage...');
      await storage.init();
      const end = Date.now();
      console.log(`Storage initialized in ${end - start}ms`);
    });

    afterAll(async () => {
      const clearList: Promise<void>[] = [];

      const workflowStorage = await storage.getStore('workflows');
      const memoryStorage = await storage.getStore('memory');
      const scoresStorage = await storage.getStore('scores');
      const observabilityStorage = await storage.getStore('observability');
      const agentsStorage = await storage.getStore('agents');

      if (workflowStorage) {
        clearList.push(workflowStorage.dangerouslyClearAll());
      }
      if (memoryStorage) {
        clearList.push(memoryStorage.dangerouslyClearAll());
      }
      if (scoresStorage) {
        clearList.push(scoresStorage.dangerouslyClearAll());
      }
      if (observabilityStorage) {
        clearList.push(observabilityStorage.dangerouslyClearAll());
      }
      if (agentsStorage) {
        clearList.push(agentsStorage.dangerouslyClearAll());
      }

      const datasetsStorage = await storage.getStore('datasets');
      const experimentsStorage = await storage.getStore('experiments');

      if (datasetsStorage) {
        clearList.push(datasetsStorage.dangerouslyClearAll());
      }
      if (experimentsStorage) {
        clearList.push(experimentsStorage.dangerouslyClearAll());
      }

      const backgroundTasksStorage = await storage.getStore('backgroundTasks');
      if (backgroundTasksStorage) {
        clearList.push(backgroundTasksStorage.dangerouslyClearAll());
      }

      const favoritesStorage = await storage.getStore('favorites');
      if (favoritesStorage) {
        clearList.push(favoritesStorage.dangerouslyClearAll());
      }

      const schedulesStorage = await storage.getStore('schedules');
      if (schedulesStorage) {
        clearList.push(schedulesStorage.dangerouslyClearAll());
      }

      const channelsStorage = await storage.getStore('channels');
      if (channelsStorage) {
        clearList.push(channelsStorage.dangerouslyClearAll());
      }

      const toolProviderConnectionsStorage = await storage.getStore('toolProviderConnections');
      if (toolProviderConnectionsStorage) {
        clearList.push(toolProviderConnectionsStorage.dangerouslyClearAll());
      }

      const workflowDefinitionsStorage = await storage.getStore('workflowDefinitions');
      if (workflowDefinitionsStorage) {
        clearList.push(workflowDefinitionsStorage.dangerouslyClearAll());
      }

      // Clear all domain data after tests
      await Promise.all(clearList);
    });

    // Tests are registered unconditionally - each test internally handles
    // checking if the storage domain is available.
    // The comments name the column of the storage compatibility table a suite stands for.

    // "Durable agents & workflows", with the pending signals in `createMemoryTest`.
    // Call separately: `createSignalAdmissionTest`, and `describeEventedStoreCases` from core.
    createWorkflowsTests({
      storage,
      peerStorage,
      workflowResultsNoopWhenRunMissing: capabilities.workflowResultsNoopWhenRunMissing,
    });
    createWorkflowStepGuardTests({ storage, peerStorage });
    createRunFencingTests({ storage });
    createWorkflowDefinitionsTests({ storage });
    createBackgroundTasksTests({ storage });

    // "Schedules"
    createSchedulesTests({ storage });

    // "Memory", and "Observational Memory" through `createObservationalMemoryTest`.
    // Call separately: `createThreadMoveTest`, and `createObservationalMemoryConcurrencyTests`.
    createMemoryTest({ storage, peerStorage, capabilities });

    // "Traces": saving and listing them. Call separately: `createObservabilityVNextTests` for trace
    // queries, which is also the suite of "Metrics & logs".
    createObservabilityTests({ storage, capabilities });

    // No column
    createScoresTest({ storage, capabilities });
    createAgentsTests({ storage });
    createDatasetsTests({ storage, capabilities });
    createExperimentsTests({ storage, capabilities });
    createFavoritesTests({ storage });
    createSkillsTests({ storage, metadataFilter: capabilities.skillsMetadataFilter ?? true });
    createChannelsTests({ storage });
    createToolProviderConnectionsTests({ storage });
    createVaultTests({ storage });
    createNotificationsTests({ storage, peerStorage });
  });
}
