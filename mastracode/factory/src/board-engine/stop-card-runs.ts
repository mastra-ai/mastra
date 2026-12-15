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

/**
 * A card's `stop`, built on the seats' agent threads rather than on the sessions of an Agent
 * Controller: it stops the run on each seat's thread in whichever process runs it, as the thread's
 * Stop button does. Each stop is recorded on its seat first, so the run settles as stopped and isn't
 * run again; a seat with no run gets no record, and a run the abort can't reach has its record taken
 * back, since a run that goes on would read it. With one run the person may not stop, none is stopped.
 */
export function stopCardRuns({ storage, agentFor, mayStop }: StopCardRunsOptions): FactoryCardRuns['stop'] {
  return async (card, by) => {
    const live: { seat: FactoryRunBindingRecord; agent: Agent }[] = [];
    for (const seat of await storage.listRunBindings(card.orgId, card.factoryProjectId, card.workItemId)) {
      if (seat.status !== 'active') continue;
      const agent = await agentFor(seat);
      if (!agent || !(await hasRunOnThread(agent, seat))) continue;
      if (by && mayStop && !(await mayStop({ card, by, seat }))) return false;
      live.push({ seat, agent });
    }
    let stopped = false;
    for (const { seat, agent } of live) {
      // On the seat only: a managed agent's one session serves the seats of many cards.
      await storage.requestRunBindingStopById({ orgId: card.orgId, bindingId: seat.id, at: new Date() });
      const thread = { threadId: seat.threadId, resourceId: seat.resourceId };
      if (await agent.__abortThreadStreamAcrossProcesses(thread)) stopped = true;
      else await storage.clearRunBindingStopRequest({ orgId: card.orgId, bindingId: seat.id });
    }
    return stopped;
  };
}

/**
 * Whether a run is live on the seat's thread: in this process, or in the one holding the thread's
 * lease. A lease backend that doesn't answer shows no run, so the card looks busy or is looked at
 * again later, as a stop that can't reach a run always did.
 */
async function hasRunOnThread(agent: Agent, seat: FactoryRunBindingRecord): Promise<boolean> {
  const thread = { threadId: seat.threadId, resourceId: seat.resourceId };
  if (agent.getActiveThreadRunId(thread) !== undefined) return true;
  const leaseOwner = await agentThreadStreamRuntime
    .getThreadLeaseOwnerRunId(agent.getPubSub(), thread)
    .catch(() => undefined);
  return leaseOwner !== undefined;
}
