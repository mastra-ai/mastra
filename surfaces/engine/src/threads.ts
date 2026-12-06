import type { Agent } from '@mastra/core/agent';

export interface ThreadSummary {
  id: string;
  title?: string;
  updatedAt: Date;
}

interface RawThread {
  id: string;
  title?: string | null;
  updatedAt: string | Date;
}

/** An agent that lists its own threads, like `PlatformAgent`. */
interface SelfListingAgent {
  listThreads(params: { resourceId: string; perPage?: number }): Promise<{ threads: RawThread[] }>;
}

export type ThreadListingAgent = Pick<Agent, 'getMemory'> | SelfListingAgent;

/** The resource's threads with this agent, most recently updated first. */
export async function listAgentThreads(
  agent: ThreadListingAgent,
  resourceId: string,
  limit = 50,
): Promise<ThreadSummary[]> {
  let threads: RawThread[];
  if ('listThreads' in agent) {
    ({ threads } = await agent.listThreads({ resourceId, perPage: limit }));
  } else {
    const memory = await agent.getMemory();
    if (!memory) return [];
    ({ threads } = await memory.listThreads({
      filter: { resourceId },
      perPage: limit,
      orderBy: { field: 'updatedAt', direction: 'DESC' },
    }));
  }
  return threads
    .map(t => ({ id: t.id, title: t.title || undefined, updatedAt: new Date(t.updatedAt) }))
    .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
}

/** Short relative time for thread lists, e.g. `5m ago`. */
export function timeAgo(date: Date, now = new Date()): string {
  const s = Math.max(0, Math.round((now.getTime() - date.getTime()) / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  return d < 30 ? `${d}d ago` : date.toISOString().slice(0, 10);
}
