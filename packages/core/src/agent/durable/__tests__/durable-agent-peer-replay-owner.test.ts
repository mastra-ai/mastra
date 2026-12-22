import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryServerCache } from '../../../cache/inmemory';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import { InMemoryStore } from '../../../storage/mock';
import { Agent } from '../../agent';
import { durableReplayProducerKey } from '../../streams/run-records';
import { createEventedAgent } from '../create-evented-agent';
import { __resetExecutionFencesForTests, ExecutionFence } from '../execution-fence';
import { getExecutionStreamOwner, getExecutionStreamProducer } from '../execution-stream-publisher';
import { deleteRunRegistryEntry } from '../run-registry';

const agentId = 'peer-replay-agent';
const owner = { resourceId: 'user-1', threadId: 'thread-1' };

/** One process of a deployment: its own server cache, sharing storage and the event bus with its peers. */
function startProcess(pubsub: EventEmitterPubSub, storage: InMemoryStore, cache: InMemoryServerCache) {
  const agent = createEventedAgent({
    agent: new Agent({ id: agentId, name: agentId, instructions: 'Answer.', model: 'openai/gpt-4o-mini' }),
    pubsub,
  });
  const mastra = new Mastra({ agents: { [agentId]: agent }, pubsub, storage, cache, logger: false });
  return { agent, mastra };
}

async function claimRun(pubsub: EventEmitterPubSub, storage: InMemoryStore, runId: string) {
  return { ...(await claimWithoutOwner(pubsub, storage, runId)), ...owner };
}

/** The claim a worker gets on resume or recovery: execution authority, but no owner identity. */
async function claimWithoutOwner(pubsub: EventEmitterPubSub, storage: InMemoryStore, runId: string) {
  await storage.init();
  const fence = await ExecutionFence.claim({
    leaseProvider: pubsub,
    workflowsStore: await storage.getStore('workflows'),
    agentId,
    runId,
    mode: 'acquire',
  });
  return fence.claim;
}

afterEach(() => {
  __resetExecutionFencesForTests();
});

describe('replay ownership of a run whose output another process produced (COR-1732)', () => {
  it('lets the producing process authorize replay when it does not share the starting process cache', async () => {
    const pubsub = new EventEmitterPubSub();
    const storage = new InMemoryStore();
    const starter = startProcess(pubsub, storage, new InMemoryServerCache());
    const worker = startProcess(pubsub, storage, new InMemoryServerCache());
    const runId = crypto.randomUUID();
    const claim = await claimRun(pubsub, storage, runId);

    const reader = getExecutionStreamOwner({ runId, agentId, mastra: starter.mastra, claim })!;
    const producer = getExecutionStreamProducer({ runId, agentId, mastra: worker.mastra, claim })!;
    try {
      await reader.ready;
      await producer.publishEvent({ type: 'iteration-start', runId, data: {} });

      expect(await worker.agent.__getReplayOwner(runId)).toEqual(owner);
      // The producer's record authorizes replay only, never status, abort, or cleanup.
      expect(await worker.agent.__getRunRecord(runId)).toBeUndefined();
    } finally {
      await producer.detach();
      await reader.detach();
      deleteRunRegistryEntry(runId, starter.mastra);
      deleteRunRegistryEntry(runId, worker.mastra);
    }
  });

  it('removes the producer record with the run when the processes share a cache', async () => {
    const pubsub = new EventEmitterPubSub();
    const storage = new InMemoryStore();
    const cache = new InMemoryServerCache();
    const starter = startProcess(pubsub, storage, cache);
    const worker = startProcess(pubsub, storage, cache);
    const runId = crypto.randomUUID();
    const claim = await claimRun(pubsub, storage, runId);

    const reader = getExecutionStreamOwner({ runId, agentId, mastra: starter.mastra, claim })!;
    const producer = getExecutionStreamProducer({ runId, agentId, mastra: worker.mastra, claim })!;
    try {
      await reader.ready;
      await producer.publishEvent({ type: 'iteration-start', runId, data: {} });
      await vi.waitFor(async () => expect(await worker.agent.__getRunRecord(runId)).toBeDefined());
      expect(await worker.agent.__getReplayOwner(runId)).toEqual(owner);

      await reader.settle('finished');
      await reader.cleanup();

      await vi.waitFor(async () => expect(await cache.get(durableReplayProducerKey(agentId, runId))).toBeUndefined());
      expect(await starter.agent.__getReplayOwner(runId)).toBeUndefined();
      expect(await worker.agent.__getReplayOwner(runId)).toBeUndefined();
    } finally {
      await producer.detach();
      await reader.detach();
      deleteRunRegistryEntry(runId, starter.mastra);
      deleteRunRegistryEntry(runId, worker.mastra);
    }
  });

  it('writes no replay record when the worker does not know who owns the run', async () => {
    const pubsub = new EventEmitterPubSub();
    const storage = new InMemoryStore();
    const workerCache = new InMemoryServerCache();
    const starter = startProcess(pubsub, storage, new InMemoryServerCache());
    const worker = startProcess(pubsub, storage, workerCache);
    const runId = crypto.randomUUID();
    const workerClaim = await claimWithoutOwner(pubsub, storage, runId);
    expect(workerClaim.resourceId).toBeUndefined();

    const reader = getExecutionStreamOwner({
      runId,
      agentId,
      mastra: starter.mastra,
      claim: { ...workerClaim, ...owner },
    })!;
    const producer = getExecutionStreamProducer({ runId, agentId, mastra: worker.mastra, claim: workerClaim })!;
    try {
      await reader.ready;
      await producer.publishEvent({ type: 'iteration-start', runId, data: {} });

      expect(await starter.agent.__getReplayOwner(runId)).toEqual(owner);
      // An id-less record would skip the resource and thread checks, so the worker must not grant replay at all.
      expect(await worker.agent.__getReplayOwner(runId)).toBeUndefined();
      expect(await workerCache.get(durableReplayProducerKey(agentId, runId))).toBeUndefined();
    } finally {
      await producer.detach();
      await reader.detach();
      deleteRunRegistryEntry(runId, starter.mastra);
      deleteRunRegistryEntry(runId, worker.mastra);
    }
  });

  it('still publishes when recording the replay owner fails, and records it on a later frame', async () => {
    const pubsub = new EventEmitterPubSub();
    const storage = new InMemoryStore();
    const workerCache = new InMemoryServerCache();
    const starter = startProcess(pubsub, storage, new InMemoryServerCache());
    const worker = startProcess(pubsub, storage, workerCache);
    const runId = crypto.randomUUID();
    const claim = await claimRun(pubsub, storage, runId);
    const set = workerCache.set.bind(workerCache);
    let failures = 1;
    vi.spyOn(workerCache, 'set').mockImplementation(async (key, ...rest) => {
      if (key === durableReplayProducerKey(agentId, runId) && failures-- > 0) throw new Error('cache unavailable');
      return set(key, ...rest);
    });

    const reader = getExecutionStreamOwner({ runId, agentId, mastra: starter.mastra, claim })!;
    const producer = getExecutionStreamProducer({ runId, agentId, mastra: worker.mastra, claim })!;
    try {
      await reader.ready;
      // A rejected publish would leave the frame's thread part written without its run-stream event.
      await expect(producer.publishEvent({ type: 'iteration-start', runId, data: {} })).resolves.toBeUndefined();
      expect(await worker.agent.__getReplayOwner(runId)).toBeUndefined();

      await producer.publishEvent({ type: 'iteration-start', runId, data: {} });
      expect(await worker.agent.__getReplayOwner(runId)).toEqual(owner);
    } finally {
      await producer.detach();
      await reader.detach();
      deleteRunRegistryEntry(runId, starter.mastra);
      deleteRunRegistryEntry(runId, worker.mastra);
    }
  });
});
