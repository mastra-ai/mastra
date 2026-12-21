import { DurableStepIds } from '@mastra/core/agent/durable';
import { isQueueThreadId } from '@mastra/core/storage';
import type { MastraCompositeStore } from '@mastra/core/storage';
import type { WorkflowRunStatus } from '@mastra/core/workflows';

/**
 * A run storage holds on a session's own thread, told as a process tells the runs it holds: a run waiting on
 * a person still holds its thread.
 */
export interface StoredSessionRun {
  /** The session's own thread, which has the session's id. */
  threadId: string;
  /** The resource the thread belongs to. */
  resourceId: string;
  /** Whether the run waits on a person's answer to one of its tool calls. */
  parked: boolean;
}

/** Reads the {@link StoredSessionRun}s of the sessions asked about, by their ids. */
export type StoredSessionRunReader = (sessionIds: ReadonlySet<string>) => Promise<readonly StoredSessionRun[]>;

/** Statuses of a run that has not ended and does not wait on a person. */
const IN_FLIGHT: ReadonlySet<WorkflowRunStatus> = new Set(['running', 'pending', 'waiting', 'paused']);
const STATUS_READ_CONCURRENCY = 8;

/**
 * The runs on sessions' own threads, as core stores them for a durable run that holds its thread: the run
 * a thread holds is its signal run, and that run's agentic loop carries its status. Any process that shares
 * the storage reads the same answer, whichever process runs the session.
 *
 * - A thread without a signal run has no run: core closes it before the run's end goes out.
 * - A signal run stored `suspended` waits on a person, and still holds its thread.
 * - A signal run still in flight runs while an execution holds a live claim on it. On a store without run
 *   fencing its status alone says so. A run whose process died stops counting once its claim lapses.
 * - A signal run that ended (a close that failed leaves it named) has no run.
 *
 * A session's own thread has the session's id. Threads it opened later, and runs that don't hold their thread
 * (read-only runs, runs off the durable engine), are not read: the process running them knows of them.
 */
export function storedSessionRuns(storage: Pick<MastraCompositeStore, 'getStore'>): StoredSessionRunReader {
  return async sessionIds => {
    const memory = await storage.getStore('memory');
    if (!memory?.supportsPendingSignals) return [];
    // A reserved id names no session's thread, and the read rejects it.
    const threadIds = [...sessionIds].filter(sessionId => !isQueueThreadId(sessionId));
    if (threadIds.length === 0) return [];
    const held = await memory.getSignalRuns({ threadIds });
    if (held.size === 0) return [];
    const workflows = await storage.getStore('workflows');
    if (!workflows) return [];

    const statuses = await readAll([...held], STATUS_READ_CONCURRENCY, async ([sessionId, runId]) => ({
      sessionId,
      runId,
      // A read can find no status while a step's result is being saved; the claim decides then.
      status: await workflows.loadWorkflowRunStatus({ workflowName: DurableStepIds.AGENTIC_LOOP, runId }),
    }));
    const unsettled = statuses.filter(({ status }) => status === null || IN_FLIGHT.has(status));
    const claims =
      unsettled.length > 0 && (await workflows.supportsRunFencing())
        ? await workflows.getRunOwnerships({ runIds: unsettled.map(({ runId }) => runId) })
        : undefined;

    const going = statuses.flatMap(({ sessionId, runId, status }) => {
      if (status === 'suspended') return [{ sessionId, parked: true }];
      if (status !== null && !IN_FLIGHT.has(status)) return [];
      return (claims ? claims.get(runId)?.live : status !== null) ? [{ sessionId, parked: false }] : [];
    });
    // The thread's resource decides who may see the run, as it does for a run held here. A thread deleted
    // since holds no run.
    const runs = await readAll(going, STATUS_READ_CONCURRENCY, async ({ sessionId, parked }) => {
      const thread = await memory.getThreadById({ threadId: sessionId });
      return thread ? [{ threadId: sessionId, resourceId: thread.resourceId, parked }] : [];
    });
    return runs.flat();
  };
}

/** `read` over every item, at most `limit` at once. The first failed read rejects the call. */
async function readAll<T, R>(items: readonly T[], limit: number, read: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const reader = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      results[index] = await read(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, reader));
  return results;
}
