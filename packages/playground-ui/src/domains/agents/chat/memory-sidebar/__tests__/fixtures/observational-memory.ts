import type { GetMemoryConfigResponse, GetObservationalMemoryResponse } from '@mastra/client-js';

type ObservationalMemoryRecord = NonNullable<GetObservationalMemoryResponse['record']>;
export type ObservationalMemoryConfig = NonNullable<
  NonNullable<GetMemoryConfigResponse['config']>['observationalMemory']
>;

/** A thread's observational memory record; `config` is what the OM processor stored on it. */
export function observationalMemoryRecord(config: ObservationalMemoryRecord['config']): ObservationalMemoryRecord {
  return {
    id: 'om-active',
    scope: 'thread',
    resourceId: 'chef-agent',
    threadId: 'real-thread',
    activeObservations: '## Recent\n🟡 [10:01] User asked about onboarding',
    originType: 'observation',
    generationCount: 2,
    lastObservedAt: '2026-06-01T10:05:00.000Z',
    totalTokensObserved: 18700,
    observationTokenCount: 4500,
    pendingMessageTokens: 14200,
    isObserving: false,
    isReflecting: false,
    config,
    createdAt: '2026-06-01T10:00:00.000Z',
    updatedAt: '2026-06-01T10:05:00.000Z',
  };
}
