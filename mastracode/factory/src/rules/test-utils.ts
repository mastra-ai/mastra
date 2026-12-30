import type { RequestContext } from '@mastra/core/request-context';

import type { BoardRegistry } from '../boards/index.js';
import type { WorkItemsStorage } from '../storage/domains/work-items/base.js';
import { FactoryPhaseStateProcessor } from './processor.js';

/** Hands a finished tool call's result to the session's processor, the way a step that ran it does. */
export async function ingestToolResult(options: {
  storage: WorkItemsStorage;
  boards: BoardRegistry;
  requestContext: RequestContext;
  toolCallId: string;
  toolName: string;
  result: unknown;
}): Promise<void> {
  const { storage, boards, requestContext, toolCallId, toolName, result } = options;
  const processor = new FactoryPhaseStateProcessor({ configVersion: 'rules-v1', boards, storage });
  await processor.processInputStep({
    requestContext,
    messages: [
      {
        id: `assistant-${toolCallId}`,
        role: 'assistant',
        createdAt: new Date(),
        threadId: 'thread-1',
        resourceId: 'resource-1',
        content: {
          format: 2,
          parts: [
            { type: 'tool-invocation', toolInvocation: { toolCallId, toolName, args: {}, state: 'result', result } },
          ],
        },
      },
    ],
    messageList: {},
    steps: [{ toolResults: [{ toolCallId }] }],
    stepNumber: 1,
    state: {},
    retryCount: 0,
    abort: () => {
      throw new Error('abort');
    },
  } as never);
}
