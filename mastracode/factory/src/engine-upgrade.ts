import type { Agent } from '@mastra/core/agent';
import type { MastraStorage } from '@mastra/core/storage';

/** The workflow a plain (non-evented) agent run is stored under. */
const PLAIN_AGENT_LOOP = 'agentic-loop';
const PAGE_SIZE = 100;

/** What a session is told when its run, parked on a tool approval, could not carry over. */
export const ENGINE_UPGRADE_CONTINUE =
  'Factory moved this session onto a new run engine. Your last run was waiting for approval of a ' +
  'tool call, and that wait could not carry over, so the call was not run. Continue the work from ' +
  'where you left off, and make that tool call again if it is still needed so it can be approved.';

export interface PlainParkedRun {
  runId: string;
  threadId: string;
  resourceId?: string;
}

/**
 * Factory used to run its coding agent on the plain engine. A run of it parked on a tool approval
 * is stored as a plain agent loop, which the evented agent Factory runs now cannot resume, so the
 * approval would wait forever. Ends each such run of `agent` and hands it to `continueRun`, which
 * starts the session again so the call parks anew, on the evented engine.
 *
 * Every process runs this at boot; a run is ended by one of them only, and only that one
 * continues it. Answers how many runs this process continued, and how many it left parked because
 * their continuation failed or is not sure to be sent yet, for a later pass to try again.
 */
export async function continueRunsParkedOnPlainEngine({
  storage,
  agent,
  continueRun,
}: {
  storage: Pick<MastraStorage, 'getStore'> | undefined;
  agent: Pick<Agent, 'listSuspendedRuns'>;
  continueRun: (run: PlainParkedRun) => Promise<void>;
}): Promise<{ continued: number; leftParked: number }> {
  const workflows = await storage?.getStore('workflows');
  if (!workflows) return { continued: 0, leftParked: 0 };
  const plain = new Set<string>();
  for (let page = 0; ; page++) {
    const { runs } = await workflows.listWorkflowRuns({
      workflowName: PLAIN_AGENT_LOOP,
      status: 'suspended',
      perPage: PAGE_SIZE,
      page,
      // Only the ids are needed, and a page of full snapshots can be larger than the heap.
      summary: true,
    });
    for (const run of runs) plain.add(run.runId);
    if (runs.length < PAGE_SIZE) break;
  }
  if (plain.size === 0) return { continued: 0, leftParked: 0 };

  // The agent lists only its own runs, with the thread each parked on.
  const { runs } = await agent.listSuspendedRuns();
  let continued = 0;
  let leftParked = 0;
  for (const run of runs) {
    if (!plain.has(run.runId) || !run.threadId) continue;
    try {
      // Continue first, then end the run: a continuation that fails leaves the run parked, so the
      // next boot tries again. The continuation is keyed on the run, so a process that continues it
      // again (another replica, or a boot after the end failed) wakes the session only once.
      await continueRun({ runId: run.runId, threadId: run.threadId, resourceId: run.resourceId });
      const ended = await workflows.updateWorkflowState({
        workflowName: PLAIN_AGENT_LOOP,
        runId: run.runId,
        opts: { status: 'canceled', expectedStatus: 'suspended' },
      });
      // Another process ended it first.
      if (ended) continued += 1;
    } catch (error) {
      leftParked += 1;
      console.warn(
        `[factory] could not continue run ${run.runId}, parked on an approval before the engine upgrade:`,
        error instanceof Error ? error.message : error,
      );
    }
  }
  return { continued, leftParked };
}

/** How long a continuation may sit stored but unsent before a later pass schedules it itself. */
export const UNSENT_GRACE_MS = 60_000;

/**
 * Whether the continuation already stored under `id` on `threadId` reaches its session: it was sent
 * or is scheduled. One that never went out (stored by a process that stopped before sending it,
 * older than a minute, or failed, discarded or dismissed undelivered) is queued again for now, so
 * the notification dispatcher sends it. A younger unsent one may still be on its way from another
 * process, and the run waits for a later pass.
 */
export async function continuationOnItsWay({
  storage,
  threadId,
  id,
  now = new Date(),
}: {
  storage: Pick<MastraStorage, 'getStore'> | undefined;
  threadId: string;
  id: string;
  now?: Date;
}): Promise<boolean> {
  const notifications = await storage?.getStore('notifications');
  const record = await notifications?.getNotification({ threadId, id });
  if (!notifications || !record) return false;
  if (record.deliveredAt || record.deliveredSignalId) return true;
  if (record.status === 'pending') {
    if (record.deliverAt || record.summaryAt) return true;
    if (now.getTime() - record.createdAt.getTime() < UNSENT_GRACE_MS) return false;
  }
  // Stored and never sent: stopped before its send, or failed, discarded or dismissed undelivered.
  // The run must not end without it, so it goes back in the queue, due now.
  await notifications.updateNotification({ id, threadId, status: 'pending', deliverAt: now });
  return true;
}
