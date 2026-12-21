import { DurableStepIds } from '@mastra/core/agent/durable';
import type { MastraCompositeStore } from '@mastra/core/storage';
import type { WorkflowRunState, WorkflowRunStatus } from '@mastra/core/workflows';

/**
 * What a durable run leaves in storage on a session's own thread, written through the stores as core writes it:
 * the thread names the run as its signal run, the run's agentic loop carries its status, and the execution that
 * runs it holds a claim on it until it stops. A run that holds no claim is one whose process stopped.
 */
export async function storeSessionRun(
  storage: Pick<MastraCompositeStore, 'getStore'>,
  {
    sessionId,
    resourceId,
    status,
    claimed,
  }: { sessionId: string; resourceId: string; status: WorkflowRunStatus; claimed: boolean },
): Promise<string> {
  const runId = `run-${sessionId}`;
  const memory = await storage.getStore('memory');
  const workflows = await storage.getStore('workflows');
  if (!memory || !workflows) throw new Error('The storage keeps no memory or workflows');
  if (!(await memory.getThreadById({ threadId: sessionId }))) {
    const now = new Date();
    await memory.saveThread({ thread: { id: sessionId, resourceId, title: '', createdAt: now, updatedAt: now } });
  }
  await memory.setSignalRun({ threadId: sessionId, runId });
  await workflows.persistWorkflowSnapshot({
    workflowName: DurableStepIds.AGENTIC_LOOP,
    runId,
    resourceId,
    snapshot: { runId, status, context: {}, value: {}, timestamp: Date.now() } as unknown as WorkflowRunState,
  });
  if (claimed) await workflows.claimRunOwnership({ runId, ownerId: `execution-${sessionId}`, leaseMs: 60_000 });
  return runId;
}
