import { InMemoryStore } from '@mastra/core/storage';
import { expect, it, vi } from 'vitest';

import { continueRunsParkedOnPlainEngine } from './engine-upgrade.js';

it('looks up parked runs without loading their snapshots', async () => {
  const storage = new InMemoryStore();
  const workflows = (await storage.getStore('workflows'))!;
  await workflows.persistWorkflowSnapshot({
    workflowName: 'agentic-loop',
    runId: 'run-1',
    snapshot: {
      runId: 'run-1',
      status: 'suspended',
      value: {},
      context: {},
      activePaths: [],
      suspendedPaths: {},
      resumeLabels: {},
      serializedStepGraph: [],
      waitingPaths: {},
      timestamp: 1,
    },
  });
  const list = vi.spyOn(workflows, 'listWorkflowRuns');
  const continueRun = vi.fn(async () => {});

  const result = await continueRunsParkedOnPlainEngine({
    storage,
    agent: {
      listSuspendedRuns: async () => ({
        runs: [{ runId: 'run-1', status: 'suspended', threadId: 'thread-1', suspendedAt: new Date(), toolCalls: [] }],
        total: 1,
      }),
    },
    continueRun,
  });

  expect(result).toEqual({ continued: 1, leftParked: 0 });
  expect(continueRun).toHaveBeenCalledWith({ runId: 'run-1', threadId: 'thread-1', resourceId: undefined });
  expect(list.mock.calls.map(([args]) => args?.summary)).toEqual([true]);
});
