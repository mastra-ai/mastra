import type { Agent } from '@mastra/core/agent';
import { agentThreadStreamRuntime } from '@mastra/core/agent/durable';

import type { FactoryRunBindingRecord, WorkItemsStorage } from '../storage/domains/work-items/base.js';
import type { CardAddress, FactoryCardRuns } from './engine.js';

export interface StopCardRunsOptions {
  storage: Pick<WorkItemsStorage, 'listRunBindings' | 'requestRunBindingStopById' | 'clearRunBindingStopRequest'>;
  /** The agent whose thread runs the seat's session. */
  agentFor: (seat: FactoryRunBindingRecord) => Promise<Agent | undefined>;
  /** Whether the person `by` may stop the seat's run, as they may drive its session. Without it, anyone may. */
  mayStop?: (input: { card: CardAddress; by: { userId: string }; seat: FactoryRunBindingRecord }) => Promise<boolean>;
}

interface SeatRun {
  seat: FactoryRunBindingRecord;
  agent: Agent;
  runId: string;
}

/** Check every live seat before stopping any. A person must be allowed to drive all of them. */
export function stopCardRuns({ storage, agentFor, mayStop }: StopCardRunsOptions): FactoryCardRuns['stop'] {
  return async (card, by) => {
    const live: SeatRun[] = [];
    for (const seat of await storage.listRunBindings(card.orgId, card.factoryProjectId, card.workItemId)) {
      if (seat.status !== 'active') continue;
      const run = await findSeatRun(await agentFor(seat), seat);
      if (!run) continue;
      // An unreachable seat may still hold a private run.
      if (by && mayStop && !(await mayStop({ card, by, seat }))) return false;
      if (run !== 'unreachable') live.push(run);
    }
    let stopped = false;
    for (const run of live) {
      if (await stopSeatRun(storage, run)) stopped = true;
    }
    return stopped;
  };
}

async function findSeatRun(
  agent: Agent | undefined,
  seat: FactoryRunBindingRecord,
): Promise<SeatRun | 'unreachable' | undefined> {
  if (!agent) return 'unreachable';
  const thread = { threadId: seat.threadId, resourceId: seat.resourceId };
  const local = agent.getActiveThreadRunId(thread);
  if (local !== undefined) return { seat, agent, runId: local };
  const runId = await agentThreadStreamRuntime.getThreadLeaseOwnerRunId(agent.getPubSub(), thread).catch(() => null);
  if (runId === undefined) return undefined;
  if (runId === null || !agent.__hasDurableExecution()) return 'unreachable';
  return { seat, agent, runId };
}

async function stopSeatRun(storage: StopCardRunsOptions['storage'], { agent, seat, runId }: SeatRun) {
  // The dispatcher needs the marker before the run ends so it won't retry a deliberate stop.
  const request = await storage.requestRunBindingStopById({
    orgId: seat.orgId,
    bindingId: seat.id,
    runId,
    at: new Date(),
  });
  if (!request) return false;
  let asked = false;
  try {
    const thread = { resourceId: seat.resourceId, threadId: seat.threadId, expectedRunId: runId };
    asked = await agent.__abortThreadStreamAcrossProcesses(thread, () => {
      asked = true;
    });
    return asked;
  } finally {
    if (asked) await request.confirm();
    else await storage.clearRunBindingStopRequest(request);
  }
}
