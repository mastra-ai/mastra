import { z } from 'zod/v4';
import type { Agent } from '../agent';
import type { Classifier } from '../classifier';
import type { StorageThreadType } from '../memory/types';
import type { MastraCompositeStore } from '../storage/base';
import { gateSpecSchema } from './gate';
import type { GateSpec } from './gate';
import { Group } from './group';
import { routerSpecSchema } from './routing';
import type { RouterSpec } from './routing';
import { stores } from './storage';
import type { Location } from './storage';
type Roster = Record<string, { id: string; participation?: 'mention' | 'observe' | 'always'; gate?: GateSpec }>;
export class GroupManager {
  constructor(
    private storage: () => MastraCompositeStore | undefined,
    private resolveAgent: (id: string) => Promise<Agent>,
    private resolveClassifier: (id: string) => Classifier = id => {
      throw new Error(`Unknown classifier: ${id}`);
    },
  ) {}
  #location(resourceId: string) {
    const storage = this.storage();
    if (!storage || !resourceId.trim()) throw new Error('Groups require storage and a resourceId');
    return { storage, resourceId };
  }
  async #resolve(location: Location, id: string, name: string, roster: Roster, router?: RouterSpec) {
    const participants = Object.fromEntries(
      await Promise.all(
        Object.entries(roster).map(
          async ([handle, p]) =>
            [handle, { agent: await this.resolveAgent(p.id), participation: p.participation, gate: p.gate }] as const,
        ),
      ),
    );
    return new Group(
      { id, name, participants, router },
      { ...location, resolveAgent: this.resolveAgent, resolveClassifier: this.resolveClassifier },
    );
  }
  async create({
    resourceId,
    name,
    participants,
    router,
  }: {
    resourceId: string;
    name: string;
    participants: Roster;
    router?: RouterSpec;
  }) {
    const location = this.#location(resourceId);
    if (router?.type === 'selector') await this.resolveAgent(router.agent);
    for (const p of Object.values(participants)) if (p.gate) this.resolveClassifier(p.gate.classifier);
    const group = await this.#resolve(location, crypto.randomUUID(), name, participants, router);
    const { memory } = await stores(location);
    const now = new Date();
    await memory.saveThread({
      thread: {
        id: group.id,
        resourceId,
        title: name,
        createdAt: now,
        updatedAt: now,
        metadata: { kind: 'group', participants, ...(router && { router }) },
      },
    });
    return group;
  }
  async get(id: string, { resourceId }: { resourceId: string }) {
    const location = this.#location(resourceId);
    const { memory } = await stores(location);
    const thread = await memory.getThreadById({ threadId: id });
    if (!thread || thread.resourceId !== resourceId || thread.metadata?.kind !== 'group')
      throw new Error('Group not found');
    const participants = rosterSchema.parse(thread.metadata.participants);
    const router = thread.metadata.router ? routerSpecSchema.parse(thread.metadata.router) : undefined;
    return this.#resolve(location, id, thread.title ?? id, participants, router);
  }
  async list({ resourceId }: { resourceId: string }) {
    const { memory } = await stores(this.#location(resourceId));
    const { threads } = await memory.listThreads({
      filter: { resourceId, metadata: { kind: 'group' } },
      perPage: false,
    });
    return threads
      .filter(t => t.resourceId === resourceId && t.metadata?.kind === 'group')
      .map(summarize)
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
  }
  /** The stored roster and timestamps of one group, without resolving its agents. */
  async describe(id: string, { resourceId }: { resourceId: string }) {
    const { memory } = await stores(this.#location(resourceId));
    const thread = await memory.getThreadById({ threadId: id });
    if (!thread || thread.resourceId !== resourceId || thread.metadata?.kind !== 'group')
      throw new Error('Group not found');
    return summarize(thread);
  }
}
function summarize(thread: StorageThreadType) {
  return {
    id: thread.id,
    name: thread.title ?? thread.id,
    participants: rosterSchema.parse(thread.metadata?.participants ?? {}),
    ...(thread.metadata?.router ? { router: routerSpecSchema.parse(thread.metadata.router) } : {}),
    createdAt: new Date(thread.createdAt),
    updatedAt: new Date(thread.updatedAt),
  };
}
const rosterSchema = z.record(
  z.string().regex(/^[a-z][a-z0-9_-]*$/),
  z
    .object({
      id: z.string().min(1),
      participation: z.enum(['mention', 'observe', 'always']).optional(),
      gate: gateSpecSchema.optional(),
    })
    .refine(p => !p.gate || (p.participation ?? 'observe') === 'observe', 'Gates only apply to observers'),
);
