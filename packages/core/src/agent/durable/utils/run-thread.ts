import type { RequestContext } from '../../../request-context';
import type { DurableAgenticWorkflowInput } from '../types';

type RunThreadInput = Pick<DurableAgenticWorkflowInput, 'state' | 'messageListState'>;

/** The thread and resource a durable run is bound to: its state, else the memory info its transcript recorded. */
export function readRunThread(workflowInput: RunThreadInput): { threadId?: string; resourceId?: string } {
  const memoryInfo = (
    workflowInput.messageListState as { memoryInfo?: { threadId?: string; resourceId?: string } } | undefined
  )?.memoryInfo;
  return {
    threadId: workflowInput.state?.threadId ?? memoryInfo?.threadId,
    resourceId: workflowInput.state?.resourceId ?? memoryInfo?.resourceId,
  };
}

/**
 * `requestContextEntries` holds caller state captured before preparation installed the run's
 * framework-managed memory context. Rebuild that entry from persisted run state so a run rebuilt
 * from storage never inherits a caller's or parent's thread.
 */
export function restoreRunMemoryContext(
  requestContext: RequestContext,
  workflowInput: RunThreadInput,
  { threadId, resourceId }: { threadId?: string; resourceId?: string },
): void {
  if (threadId && resourceId) {
    requestContext.set('MastraMemory', {
      thread: { id: threadId },
      resourceId,
      memoryConfig: workflowInput.state?.memoryConfig,
    });
  } else {
    requestContext.delete('MastraMemory');
  }
}
