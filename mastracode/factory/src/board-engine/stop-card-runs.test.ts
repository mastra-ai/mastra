import { Agent } from '@mastra/core/agent';
import { agentThreadStreamRuntime, createDurableAgent } from '@mastra/core/agent/durable';
import { EventEmitterPubSub } from '@mastra/core/events';
import type { Event, PubSub } from '@mastra/core/events';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import { RedisStreamsPubSub } from '@mastra/redis-streams';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import type { WorkItemsStorage } from '../storage/domains/work-items/base.js';
import { createFactoryStorageForTests } from '../storage/test-utils.js';
import { stopCardRuns } from './stop-card-runs.js';
import type { StopCardRunsOptions } from './stop-card-runs.js';

const PROJECT_ID = '11111111-2222-4333-8444-555555555555';

/** One thread-lease table every replica reads, as replicas share Redis. */
type SharedLeases = Map<string, string>;

/** A replica's pubsub: leases come from the shared table, and what it publishes is kept in order. */
class ReplicaPubSub extends EventEmitterPubSub {
  unreadableThread?: string;
  constructor(
    private leases: SharedLeases,
    private log: string[],
  ) {
    super();
  }
  override async getLeaseOwner(key: string) {
    if (key === `${PROJECT_ID}\u0000${this.unreadableThread}`) throw new Error('lease backend unreachable');
    return this.leases.get(key);
  }
  override async publish(topic: string, event: Omit<Event, 'id' | 'createdAt'>) {
    if (event.type === 'run-abort-requested') this.log.push(`abort ${event.runId}`);
    return super.publish(topic, event);
  }
}

/**
 * A real code agent on a replica that never saw any of the card's runs start. Only a durable one
 * can stop a run another process executes.
 */
function coldReplica(pubsub: PubSub, durable: boolean) {
  const base = new Agent({
    id: 'code-agent',
    name: 'code agent',
    instructions: 'Work cards.',
    model: 'openai/gpt-4o-mini',
  });
  const agent = durable ? createDurableAgent({ agent: base }) : base;
  const mastra = new Mastra({ agents: { codeAgent: agent }, pubsub, logger: false });
  return mastra.getAgent('codeAgent');
}

async function seatOn(
  storage: WorkItemsStorage,
  { orgId = 'org-1', name, sessionId = `session-${name}` }: { orgId?: string; name: string; sessionId?: string },
) {
  const { item } = await storage.upsert({
    orgId,
    userId: 'user-1',
    factoryProjectId: PROJECT_ID,
    input: {
      externalSource: { integrationId: 'github', type: 'issue', externalId: `github-issue:${name}` },
      title: name,
      stages: ['execute'],
      sessions: {},
      metadata: {},
    },
  });
  const threadId = `thread-${name}`;
  const prepared = await storage.prepareRunStart({
    orgId,
    userId: 'user-1',
    factoryProjectId: PROJECT_ID,
    workItem: { id: item.id, input: item.input },
    role: 'work',
    session: { sessionId, branch: `factory/${name}`, threadId },
    resourceId: PROJECT_ID,
    kickoffKey: `kickoff-${item.id}`,
    kickoffMessage: null,
  });
  await storage.markPendingStart(prepared.binding.id, 'sent');
  const card = { orgId, factoryProjectId: PROJECT_ID, workItemId: item.id };
  return { card, sessionId, threadId, bindingId: prepared.binding.id };
}

async function board({ durable = true }: { durable?: boolean } = {}) {
  const storage = (await createFactoryStorageForTests()).workItems;
  const leases: SharedLeases = new Map();
  const log: string[] = [];
  const pubsub = new ReplicaPubSub(leases, log);
  const agent = coldReplica(pubsub, durable);
  const recording: StopCardRunsOptions['storage'] = {
    listRunBindings: (...args) => storage.listRunBindings(...args),
    requestRunBindingStopById: async input => {
      log.push(`record ${input.bindingId}`);
      return storage.requestRunBindingStopById(input);
    },
    clearRunBindingStopRequest: input => storage.clearRunBindingStopRequest(input),
  };
  /** Another replica runs `runId` on the seat's thread and holds its lease. */
  const runElsewhere = (threadId: string, runId: string) => leases.set(`${PROJECT_ID}\u0000${threadId}`, runId);
  return { storage, recording, agent, log, runElsewhere, pubsub };
}

describe('stopCardRuns', () => {
  it('records the stop on the seat, then stops the run another replica holds on its thread', async () => {
    const { storage, recording, agent, log, runElsewhere } = await board();
    const seat = await seatOn(storage, { name: 'a' });
    runElsewhere(seat.threadId, 'run-a');
    const asked: string[] = [];
    const stop = stopCardRuns({
      storage: recording,
      agentFor: async () => agent,
      mayStop: async ({ by, seat }) => {
        asked.push(`${by.userId} ${seat.sessionId}`);
        return true;
      },
    });

    await expect(stop(seat.card, { userId: 'user-1' })).resolves.toBe(true);

    expect(asked).toEqual(['user-1 session-a']);
    expect(log).toEqual([`record ${seat.bindingId}`, 'abort run-a']);
  });

  it.each([false, true])('leaves the next run and any existing chat stop alone (chat stop: %s)', async chatStopped => {
    const { storage, agent, log, runElsewhere } = await board();
    const seat = await seatOn(storage, { name: 'a' });
    const { orgId } = seat.card;
    runElsewhere(seat.threadId, 'first');
    async function allowAfterHandoff() {
      if (chatStopped) await storage.requestRunBindingStop({ orgId, sessionId: seat.sessionId, at: new Date() });
      runElsewhere(seat.threadId, 'next');
      return true;
    }
    const stop = stopCardRuns({ storage, agentFor: async () => agent, mayStop: allowAfterHandoff });

    await expect(stop(seat.card, { userId: 'user-1' })).resolves.toBe(false);
    expect(log).toEqual([]);
    await expect(storage.runBindingStopRequested({ orgId, bindingId: seat.bindingId })).resolves.toBe(chatStopped);
  });

  it('leaves a run alone when its binding is revoked during the permission check', async () => {
    const { storage, agent, log, runElsewhere } = await board();
    const seat = await seatOn(storage, { name: 'a' });
    runElsewhere(seat.threadId, 'run-a');
    async function allowAfterRevocation() {
      await storage.revokeRunBinding({ ...seat.card, bindingId: seat.bindingId, revokedAt: new Date() });
      return true;
    }
    const stop = stopCardRuns({ storage, agentFor: async () => agent, mayStop: allowAfterRevocation });

    await expect(stop(seat.card, { userId: 'user-1' })).resolves.toBe(false);
    expect(log).toEqual([]);
  });

  it('removes its stop request if the lease lookup fails during abort', async () => {
    const { storage, agent, log, runElsewhere, pubsub } = await board();
    const seat = await seatOn(storage, { name: 'a' });
    runElsewhere(seat.threadId, 'run-a');
    async function allowDuringOutage() {
      pubsub.unreadableThread = seat.threadId;
      return true;
    }
    const stop = stopCardRuns({ storage, agentFor: async () => agent, mayStop: allowDuringOutage });

    await expect(stop(seat.card, { userId: 'user-1' })).rejects.toThrow('lease backend unreachable');
    expect(log).toEqual([]);
    await expect(storage.runBindingStopRequested({ orgId: seat.card.orgId, bindingId: seat.bindingId })).resolves.toBe(
      false,
    );
  });

  async function stopStreamingRun(executor: PubSub, remote?: RedisStreamsPubSub) {
    const storage = (await createFactoryStorageForTests()).workItems;
    const seat = await seatOn(storage, { name: 'a' });
    const thread = { threadId: seat.threadId, resourceId: PROJECT_ID };
    const started = vi.fn();
    const model = new MastraLanguageModelV2Mock({
      // The model never answers, so the run stays in flight until it is stopped.
      doStream: async ({ abortSignal }) => ({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: 'stream-start', warnings: [] });
            abortSignal?.addEventListener('abort', () => controller.error(abortSignal.reason));
            started();
          },
        }),
      }),
    });
    const codeAgent = new Agent({
      id: 'code-agent',
      name: 'code agent',
      instructions: 'Work cards.',
      model,
      durable: remote ? { executionEngine: 'default', storageVersion: 2 } : undefined,
    });
    const mastra = new Mastra({
      agents: { codeAgent },
      pubsub: executor,
      storage: new InMemoryStore(),
      logger: false,
    });
    const agent = mastra.getAgent('codeAgent');
    const run = await agent.stream('Build it', { memory: { thread: seat.threadId, resource: PROJECT_ID } });
    const ended = run.consumeStream().catch(() => undefined);
    onTestFinished(async () => {
      if (agent.getActiveThreadRunId(thread)) agent.abortThreadStream(thread);
      await mastra.shutdown();
    });
    await vi.waitFor(() => expect(started).toHaveBeenCalledOnce());
    const boardAgent = remote ? coldReplica(remote, true) : agent;
    if (remote) expect(boardAgent.getActiveThreadRunId(thread)).toBeUndefined();
    await expect(stopCardRuns({ storage, agentFor: async () => boardAgent })(seat.card)).resolves.toBe(true);

    await ended;
    expect(await run.finishReason).toBe('aborted');
    if (remote)
      await vi.waitFor(async () =>
        expect(await agentThreadStreamRuntime.getThreadLeaseOwnerRunId(remote, thread)).toBeUndefined(),
      );
    expect(started).toHaveBeenCalledOnce();
    await expect(storage.runBindingStopRequested({ orgId: 'org-1', bindingId: seat.bindingId })).resolves.toBe(true);
  }

  it('stops a run this process holds on the seat', () => stopStreamingRun(new EventEmitterPubSub()));

  const redisUrl = process.env.FACTORY_TEST_REDIS_URL;
  it.skipIf(!redisUrl)('stops a durable run on a different replica over Redis', async () => {
    const options = { url: redisUrl!, keyPrefix: crypto.randomUUID(), blockMs: 100 };
    const executor = new RedisStreamsPubSub(options);
    const remote = new RedisStreamsPubSub(options);
    onTestFinished(async () => {
      await remote.close();
      await executor.close();
    });
    await stopStreamingRun(executor, remote);
  });

  it('never marks a remote run a plain agent cannot stop', async () => {
    // A plain agent can't stop a run another process executes, which keeps going.
    const { storage, recording, agent, log, runElsewhere } = await board({ durable: false });
    const seat = await seatOn(storage, { name: 'a' });
    runElsewhere(seat.threadId, 'run-a');

    await expect(stopCardRuns({ storage: recording, agentFor: async () => agent })(seat.card)).resolves.toBe(false);

    expect(log).toEqual([]);
    await expect(storage.runBindingStopRequested({ orgId: 'org-1', bindingId: seat.bindingId })).resolves.toBe(false);
  });

  it('keeps a chat stop made in the same millisecond when a card stop rolls back', async () => {
    const { storage } = await board();
    const seat = await seatOn(storage, { name: 'a' });
    const { orgId } = seat.card;
    const at = new Date(1000);
    const request = await storage.requestRunBindingStopById({ orgId, bindingId: seat.bindingId, runId: 'run-a', at });
    if (!request) throw new Error('Expected the card move to claim the stop');
    await storage.requestRunBindingStop({ orgId, sessionId: seat.sessionId, at });

    await storage.clearRunBindingStopRequest(request);
    await expect(storage.runBindingStopRequested({ orgId, bindingId: seat.bindingId })).resolves.toBe(true);
  });

  it.each(['chat', 'card'])('stops a later run on the same seat after a %s stop', async source => {
    const { storage, agent, log, runElsewhere } = await board();
    const seat = await seatOn(storage, { name: 'a' });
    const stop = stopCardRuns({ storage, agentFor: async () => agent });
    runElsewhere(seat.threadId, 'first');
    if (source === 'chat') {
      await storage.requestRunBindingStop({ orgId: seat.card.orgId, sessionId: seat.sessionId, at: new Date() });
    } else {
      await expect(stop(seat.card)).resolves.toBe(true);
    }

    runElsewhere(seat.threadId, 'next');
    await expect(stop(seat.card)).resolves.toBe(true);
    expect(log.at(-1)).toBe('abort next');
    await expect(stop(seat.card)).resolves.toBe(false);
    expect(log.filter(entry => entry === 'abort next')).toHaveLength(1);
  });

  it('lets only one of two overlapping card moves send the stop', async () => {
    const { storage, agent, log, runElsewhere, recording } = await board();
    const seat = await seatOn(storage, { name: 'a' });
    runElsewhere(seat.threadId, 'run-a');
    const stopAgain = stopCardRuns({ storage, agentFor: async () => agent });
    async function overlap(input: Parameters<WorkItemsStorage['requestRunBindingStopById']>[0]) {
      const marker = await storage.requestRunBindingStopById(input);
      await expect(stopAgain(seat.card)).resolves.toBe(false);
      return marker;
    }
    const stop = stopCardRuns({
      storage: { ...recording, requestRunBindingStopById: overlap },
      agentFor: async () => agent,
    });

    await expect(stop(seat.card)).resolves.toBe(true);
    expect(log).toEqual(['abort run-a']);
    await expect(storage.runBindingStopRequested({ orgId: seat.card.orgId, bindingId: seat.bindingId })).resolves.toBe(
      true,
    );
  });

  it.each([false, true])('rolls back both failed moves on successive runs (prior chat stop: %s)', async chatStopped => {
    const { storage } = await board();
    const seat = await seatOn(storage, { name: 'a' });
    const binding = { orgId: seat.card.orgId, bindingId: seat.bindingId };
    const at = new Date();
    if (chatStopped) await storage.requestRunBindingStop({ orgId: binding.orgId, sessionId: seat.sessionId, at });
    const first = await storage.requestRunBindingStopById({ ...binding, runId: 'first', at });
    const next = await storage.requestRunBindingStopById({ ...binding, runId: 'next', at });
    if (!first || !next) throw new Error('Both runs should be stoppable');
    await storage.clearRunBindingStopRequest(first);
    await storage.clearRunBindingStopRequest(next);
    await expect(storage.runBindingStopRequested(binding)).resolves.toBe(chatStopped);
  });

  it.each([true, false])('keeps a stop after a thread publish failure only if control published (%s)', async sent => {
    const { storage, agent, runElsewhere, pubsub } = await board();
    const seat = await seatOn(storage, { name: 'a' });
    runElsewhere(seat.threadId, 'run-a');
    const publish = vi.spyOn(pubsub, 'publish').mockImplementation(async (_topic, event) => {
      if (event.type === 'run-abort-requested' || !sent) throw new Error('publish failed');
    });

    const stop = stopCardRuns({ storage, agentFor: async () => agent });
    await expect(stop(seat.card)).rejects.toThrow('publish failed');
    expect(publish).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ type: 'abort-request', runId: 'run-a' }),
    );
    await expect(storage.runBindingStopRequested({ orgId: seat.card.orgId, bindingId: seat.bindingId })).resolves.toBe(
      sent,
    );
  });

  it("doesn't mark or abort a run when the initial lease lookup fails", async () => {
    const { storage, recording, agent, log, runElsewhere, pubsub } = await board();
    const seat = await seatOn(storage, { name: 'a' });
    runElsewhere(seat.threadId, 'run-a');
    pubsub.unreadableThread = seat.threadId;

    await expect(stopCardRuns({ storage: recording, agentFor: async () => agent })(seat.card)).resolves.toBe(false);

    expect(log).toEqual([]);
  });

  it("leaves the seat of another card on the same agent unflagged, so that card's run isn't settled as stopped", async () => {
    const { storage, agent, runElsewhere } = await board();
    const seat = await seatOn(storage, { name: 'a', sessionId: 'agent-1' });
    const sameAgent = await seatOn(storage, { name: 'b', sessionId: 'agent-1' });
    runElsewhere(seat.threadId, 'run-a');
    runElsewhere(sameAgent.threadId, 'run-b');

    await expect(stopCardRuns({ storage, agentFor: async () => agent })(seat.card)).resolves.toBe(true);

    const requested = (bindingId: string) => storage.runBindingStopRequested({ orgId: 'org-1', bindingId });
    await expect(requested(seat.bindingId)).resolves.toBe(true);
    await expect(requested(sameAgent.bindingId)).resolves.toBe(false);
  });

  it('stops nothing and records no stop on a seat with no run', async () => {
    const { storage, recording, agent, log } = await board();
    const seat = await seatOn(storage, { name: 'a' });

    await expect(stopCardRuns({ storage: recording, agentFor: async () => agent })(seat.card)).resolves.toBe(false);

    expect(log).toEqual([]);
  });

  it.each(['durable agent', 'plain agent', 'unreadable lease', 'missing agent'])(
    'stops no runs if one seat is private (%s)',
    async scenario => {
      const { storage, recording, agent, log, runElsewhere, pubsub } = await board();
      const reviewer = scenario === 'missing agent' ? undefined : coldReplica(pubsub, scenario !== 'plain agent');
      const seat = await seatOn(storage, { name: 'a' });
      const { binding: privateSeat } = await storage.prepareRunStart({
        orgId: seat.card.orgId,
        factoryProjectId: PROJECT_ID,
        userId: 'user-1',
        workItem: { id: seat.card.workItemId, input: { title: 'a' } },
        role: 'review',
        session: { sessionId: 'private', threadId: 'review-thread', branch: 'factory/a' },
        resourceId: PROJECT_ID,
        kickoffKey: 'review-a',
        kickoffMessage: null,
      });
      runElsewhere(seat.threadId, 'run-a');
      runElsewhere(privateSeat.threadId, 'run-review');
      if (scenario === 'unreadable lease') pubsub.unreadableThread = privateSeat.threadId;
      const agentFor = async (binding: { id: string }) => (binding.id === privateSeat.id ? reviewer : agent);
      const stop = stopCardRuns({
        storage: recording,
        agentFor,
        mayStop: async ({ seat }) => seat.id !== privateSeat.id,
      });

      await expect(stop(seat.card, { userId: 'user-2' })).resolves.toBe(false);

      expect(log).toEqual([]);
    },
  );

  it("leaves the runs of another card and another org's card alone", async () => {
    const { storage, recording, agent, log, runElsewhere } = await board();
    const seat = await seatOn(storage, { name: 'a' });
    const otherCard = await seatOn(storage, { name: 'b' });
    const otherOrg = await seatOn(storage, { orgId: 'org-2', name: 'c' });
    runElsewhere(otherCard.threadId, 'run-b');
    runElsewhere(otherOrg.threadId, 'run-c');

    await expect(stopCardRuns({ storage: recording, agentFor: async () => agent })(seat.card)).resolves.toBe(false);

    expect(log).toEqual([]);
  });
});
