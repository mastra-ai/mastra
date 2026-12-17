import type { WorkflowRunState } from '@mastra/core/workflows';

/**
 * An agent run parked on a tool approval, as the agentic loop stores it: the suspended step's payload
 * carries the run's stream state, and core reads the run's thread from its message list.
 */
export function parkedRunSnapshot(runId: string, thread: { threadId: string; resourceId: string }): WorkflowRunState {
  return {
    runId,
    status: 'suspended',
    value: {},
    context: {
      'tool-call-step': {
        status: 'suspended',
        payload: {},
        suspendPayload: { __streamState: { messageList: { memoryInfo: thread } } },
        startedAt: 0,
        suspendedAt: 0,
      },
    },
    serializedStepGraph: [],
    activePaths: [],
    activeStepsPath: {},
    suspendedPaths: {},
    resumeLabels: {},
    waitingPaths: {},
    timestamp: 0,
  };
}
