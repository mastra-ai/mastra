import { DurableStepIds } from '@mastra/core/agent/durable';
import { isQueueThreadId } from '@mastra/core/storage';
import type { MastraCompositeStore } from '@mastra/core/storage';
import type { WorkflowRunStatus } from '@mastra/core/workflows';

/** What storage says of the run on each session's own thread. */
export interface StoredSessionRuns {
  /** Sessions whose own thread has a run going. */
  running: ReadonlySet<string>;
  /** Sessions whose own thread has a run stored waiting on a person's answer to one of its tool calls. */
  parked: ReadonlySet<string>;
}

/** Reads {@link StoredSessionRuns} for the sessions asked about, by their ids. */
export type StoredSessionRunReader = (sessionIds: ReadonlySet<string>) => Promise<StoredSessionRuns>;

/** Statuses of a run that has not ended and does not wait on a person. */
const IN_FLIGHT: ReadonlySet<WorkflowRunStatus> = new Set(['running', 'pending', 'waiting', 'paused']);
const STATUS_READ_CONCURRENCY = 8;

/**
 * The runs on sessions' own threads, as core stores them for a durable run that holds its thread: the run
 * a thread holds is its signal run, and that run's agentic loop carries its status. Any process that shares
 * the storage reads the same answer, whichever process runs the session.
 *
 * - A thread without a signal run has no run: core closes it before the run's end goes out.
 * - A signal run stored `suspended` waits on a person.
 * - A signal run still in flight runs while an execution holds a live claim on it. On a store without run
 *   fencing its status alone says so. A run whose process died stops counting once its claim lapses.
 * - A signal run that ended (a close that failed leaves it named) has no run.
 *
 * A session's own thread has the session's id. Threads it opened later, and runs that don't hold their thread
 * (read-only runs, runs off the durable engine), are not read: the process running them knows of them.
 */
export function storedSessionRuns(storage: Pick<MastraCompositeStore, 'getStore'>): StoredSessionRunReader {
  return async sessionIds => {
    const facts = { running: new Set<string>(), parked: new Set<string>() };
    const memory = await storage.getStore('memory');
    if (!memory?.supportsPendingSignals) return facts;
    // A reserved id names no session's thread, and the read rejects it.
    const threadIds = [...sessionIds].filter(sessionId => !isQueueThreadId(sessionId));
    if (threadIds.length === 0) return facts;
    const held = await memory.getSignalRuns({ threadIds });
    if (held.size === 0) return facts;
    const workflows = await storage.getStore('workflows');
    if (!workflows) return facts;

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

    for (const { sessionId, runId, status } of statuses) {
      if (status === 'suspended') facts.parked.add(sessionId);
      else if (status === null || IN_FLIGHT.has(status)) {
        if (claims ? claims.get(runId)?.live : status !== null) facts.running.add(sessionId);
      }
    }
    return facts;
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
