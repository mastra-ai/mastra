/**
 * The process-wide commit queue with real ObservationalMemory and InMemory storage: commits on one
 * thread run one at a time, a waiting reflection goes first, model calls never hold the queue,
 * and every OM storage write runs inside a queued op.
 */
import { randomUUID } from 'node:crypto';

import { MessageList } from '@mastra/core/agent';
import type { MastraDBMessage } from '@mastra/core/agent';
import { RequestContext } from '@mastra/core/di';
import { InMemoryDB, InMemoryMemory } from '@mastra/core/storage';
import type { SwapBufferedToActiveResult } from '@mastra/core/storage';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BufferingCoordinator } from '../buffering-coordinator';
import {
  getOMFlagWriteKey,
  getOMLockKey,
  isInOMCommit,
  runOMCommit,
  runOMFlagWrite,
  waitingOMCommits,
} from '../commit-queue';
import { AsyncBufferObservationStrategy } from '../observation-strategies/async-buffer';
import { ObservationTurn } from '../observation-turn/turn';
import { ObservationalMemory } from '../observational-memory';
import { ObservationalMemoryProcessor } from '../processor';

const SECRET = 'QUEUED_FACT_51d2';

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => {
    resolve = r;
  });
  return { promise, resolve };
}

function message(
  threadId: string,
  resourceId: string,
  id: string,
  text: string,
  createdAt: Date,
  role: 'user' | 'assistant' = 'user',
): MastraDBMessage {
  return {
    id,
    role,
    type: 'text',
    threadId,
    resourceId,
    createdAt,
    content: { format: 2, parts: [{ type: 'text', text }] },
  };
}

function createOM(
  storage: InMemoryMemory,
  opts: {
    scope?: 'thread' | 'resource';
    bufferTokens?: number | false;
    reflection?: { observationTokens: number; bufferActivation?: number };
  } = {},
) {
  const om = new ObservationalMemory({
    storage,
    scope: opts.scope ?? 'thread',
    observation: { model: 'openai/gpt-4o-mini', messageTokens: 1_000, bufferTokens: opts.bufferTokens ?? 200 },
    reflection: { model: 'openai/gpt-4o-mini', ...(opts.reflection ?? { observationTokens: 2_000 }) },
  });
  vi.spyOn(om.observer, 'call').mockRejectedValue(new Error('Unexpected Observer call'));
  vi.spyOn(om.observer, 'callMultiThread').mockRejectedValue(new Error('Unexpected multi-thread Observer call'));
  vi.spyOn(om.reflector, 'call').mockRejectedValue(new Error('Unexpected Reflector call'));
  return om;
}

function observerReturns(om: ObservationalMemory, observations: string, gate?: Promise<void>) {
  vi.spyOn(om.observer, 'call').mockImplementation(async () => {
    await gate;
    return { observations } as Awaited<ReturnType<typeof om.observer.call>>;
  });
}

function reflectorReturns(om: ObservationalMemory, observations: string) {
  vi.spyOn(om.reflector, 'call').mockResolvedValue({ observations } as Awaited<ReturnType<typeof om.reflector.call>>);
}

async function setupThread(storage: InMemoryMemory) {
  const threadId = randomUUID();
  const resourceId = randomUUID();
  const t0 = new Date(Date.now() - 60_000);
  await storage.saveThread({ thread: { id: threadId, resourceId, title: 'queue', createdAt: t0, updatedAt: t0 } });
  return { threadId, resourceId, t0, key: getOMLockKey('thread', threadId, resourceId) };
}

/** Head with earlier observations and two unobserved messages after its cursor. */
async function seed(storage: InMemoryMemory, om: ObservationalMemory, ids: Awaited<ReturnType<typeof setupThread>>) {
  const messages = [
    message(
      ids.threadId,
      ids.resourceId,
      `m1-${ids.threadId}`,
      `${SECRET} ${'q'.repeat(1_200)}`,
      new Date(ids.t0.getTime() + 1_000),
    ),
    message(ids.threadId, ids.resourceId, `m2-${ids.threadId}`, 'ok', new Date(ids.t0.getTime() + 2_000), 'assistant'),
  ];
  await storage.saveMessages({ messages });
  const record = await om.getOrCreateRecord(ids.threadId, ids.resourceId);
  await storage.updateActiveObservations({
    id: record.id,
    observations: '- earlier knowledge',
    tokenCount: 5_000,
    lastObservedAt: ids.t0,
  });
  return { messages, record: (await storage.getObservationalMemory(ids.threadId, ids.resourceId))! };
}

/** Records the order of storage writes and the record each targeted. */
function recordWrites(storage: InMemoryMemory) {
  const calls: Array<{ method: string; id: string }> = [];
  const wrap = <K extends 'appendBufferedObservations' | 'createReflectionGeneration' | 'swapBufferedToActive'>(
    method: K,
  ) => {
    const original = (storage[method] as (...args: any[]) => Promise<unknown>).bind(storage);
    vi.spyOn(storage, method).mockImplementation((async (input: any) => {
      calls.push({ method, id: input.id ?? input.currentRecord?.id });
      return original(input);
    }) as any);
  };
  wrap('appendBufferedObservations');
  wrap('createReflectionGeneration');
  wrap('swapBufferedToActive');
  return calls;
}

beforeEach(() => {
  BufferingCoordinator.asyncBufferingOps.clear();
  BufferingCoordinator.lastBufferedBoundary.clear();
  BufferingCoordinator.observationBoundaryOwners.clear();
  BufferingCoordinator.lastBufferedAtTime.clear();
  BufferingCoordinator.reflectionBufferCycleIds.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe.each(['thread', 'resource'] as const)('a %s ID that ends with ":buffering-flag"', scope => {
  /** Two unrelated threads and resources, where one scoped ID is the other plus the flag suffix. */
  async function setup() {
    const storage = new InMemoryMemory({ db: new InMemoryDB() });
    const om = createOM(storage, { scope, bufferTokens: false });
    const conversation = async (id: string) => {
      const threadId = scope === 'thread' ? id : randomUUID();
      const resourceId = scope === 'resource' ? id : randomUUID();
      const now = new Date();
      await storage.saveThread({ thread: { id: threadId, resourceId, title: id, createdAt: now, updatedAt: now } });
      const record = await om.getOrCreateRecord(threadId, resourceId);
      return {
        key: getOMLockKey(scope, threadId, resourceId),
        savePendingTokens: (pendingTokens: number, abortSignal?: AbortSignal) =>
          om.setPendingMessageTokens({ recordId: record.id, threadId, resourceId, pendingTokens, abortSignal }),
        pendingTokens: async () => (await om.getOrCreateRecord(threadId, resourceId)).pendingMessageTokens,
      };
    };
    const id = randomUUID();
    return { plain: await conversation(id), suffixed: await conversation(`${id}:buffering-flag`) };
  }

  const outcomeOf = (write: Promise<void>) =>
    Promise.race([write.then(() => 'ended'), sleep(300).then(() => 'waiting')]);

  it('does not hold up a step on the unsuffixed ID while its own commit is slow', async () => {
    const { plain, suffixed } = await setup();
    const gate = deferred();
    const slowCommit = runOMCommit(suffixed.key, () => gate.promise);

    const step = plain.savePendingTokens(1_234);
    const outcome = await outcomeOf(step);
    gate.resolve();
    await Promise.all([slowCommit, step]);

    expect(outcome).toBe('ended');
  });

  it('saves its pending tokens while a flag write on the unsuffixed ID is slow', async () => {
    const { plain, suffixed } = await setup();
    const gate = deferred();
    const slowFlagWrite = runOMFlagWrite(plain.key, () => gate.promise);

    const step = suffixed.savePendingTokens(1_234);
    const outcome = await outcomeOf(step);
    gate.resolve();
    await Promise.all([slowFlagWrite, step]);

    expect(outcome).toBe('ended');
  });

  it('keeps the pending tokens of a step aborted while a flag write on the unsuffixed ID is slow', async () => {
    const { plain, suffixed } = await setup();
    const gate = deferred();
    const slowFlagWrite = runOMFlagWrite(plain.key, () => gate.promise);

    const abort = new AbortController();
    const step = suffixed.savePendingTokens(1_234, abort.signal).catch(() => {});
    await sleep(50);
    abort.abort(new Error('aborted'));
    await step;
    gate.resolve();
    await slowFlagWrite;

    expect(await suffixed.pendingTokens()).toBe(1_234);
  });
});

describe('OM commit queue with real ObservationalMemory', () => {
  it("a step's pending-token write lands without queuing behind a buffering-flag write, and the step ends once both land", async () => {
    const storage = new InMemoryMemory({ db: new InMemoryDB() });
    const om = createOM(storage);
    const ids = await setupThread(storage);
    const { messages, record } = await seed(storage, om, ids);
    const observerGate = deferred();
    observerReturns(om, `- ${SECRET}`, observerGate.promise);
    // The flag write hangs, as a row-locked write does while another process holds the row.
    const flagGate = deferred();
    const setFlag = storage.setBufferingObservationFlag.bind(storage);
    vi.spyOn(storage, 'setBufferingObservationFlag').mockImplementation(async (...args) => {
      await flagGate.promise;
      return setFlag(...args);
    });

    const buffering = om.buffer({ threadId: ids.threadId, resourceId: ids.resourceId, messages, record });
    await vi.waitFor(() => expect(storage.setBufferingObservationFlag).toHaveBeenCalled());

    const pendingWrite = om.setPendingMessageTokens({
      recordId: record.id,
      threadId: ids.threadId,
      resourceId: ids.resourceId,
      pendingTokens: 1_234,
    });
    // The pending-token write itself does not wait for the flag write...
    await vi.waitFor(async () =>
      expect((await storage.getObservationalMemory(ids.threadId, ids.resourceId))!.pendingMessageTokens).toBe(1_234),
    );
    // ...but the step does not end until the flag has landed too, so the next step sees it.
    const outcome = await Promise.race([pendingWrite.then(() => 'ended'), sleep(300).then(() => 'waiting')]);
    expect(outcome).toBe('waiting');

    flagGate.resolve();
    await pendingWrite;
    expect((await storage.getObservationalMemory(ids.threadId, ids.resourceId))!.isBufferingObservation).toBe(true);
    observerGate.resolve();
    expect((await buffering).buffered).toBe(true);
  });

  it('a step whose pending-token write fails still ends only once its flag write lands', async () => {
    const storage = new InMemoryMemory({ db: new InMemoryDB() });
    const om = createOM(storage);
    const ids = await setupThread(storage);
    const { messages, record } = await seed(storage, om, ids);
    const observerGate = deferred();
    observerReturns(om, `- ${SECRET}`, observerGate.promise);
    const flagGate = deferred();
    const setFlag = storage.setBufferingObservationFlag.bind(storage);
    vi.spyOn(storage, 'setBufferingObservationFlag').mockImplementation(async (...args) => {
      await flagGate.promise;
      return setFlag(...args);
    });
    const tokenError = new Error('pending-token write failed');
    vi.spyOn(storage, 'setPendingMessageTokens').mockRejectedValueOnce(tokenError);

    const buffering = om.buffer({ threadId: ids.threadId, resourceId: ids.resourceId, messages, record });
    await vi.waitFor(() => expect(storage.setBufferingObservationFlag).toHaveBeenCalled());

    const pendingWrite = om.setPendingMessageTokens({
      recordId: record.id,
      threadId: ids.threadId,
      resourceId: ids.resourceId,
      pendingTokens: 1_234,
    });
    pendingWrite.catch(() => {});
    await vi.waitFor(() => expect(storage.setPendingMessageTokens).toHaveBeenCalled());
    const outcome = await Promise.race([
      pendingWrite.then(
        () => 'ended',
        () => 'ended',
      ),
      sleep(300).then(() => 'waiting'),
    ]);
    expect(outcome).toBe('waiting');

    flagGate.resolve();
    await expect(pendingWrite).rejects.toBe(tokenError);
    expect((await storage.getObservationalMemory(ids.threadId, ids.resourceId))!.isBufferingObservation).toBe(true);
    observerGate.resolve();
    expect((await buffering).buffered).toBe(true);
  });

  it('an aborted step stops waiting for its flag write', async () => {
    const storage = new InMemoryMemory({ db: new InMemoryDB() });
    const om = createOM(storage);
    const ids = await setupThread(storage);
    const { messages, record } = await seed(storage, om, ids);
    const observerGate = deferred();
    observerReturns(om, `- ${SECRET}`, observerGate.promise);
    const flagGate = deferred();
    const setFlag = storage.setBufferingObservationFlag.bind(storage);
    vi.spyOn(storage, 'setBufferingObservationFlag').mockImplementation(async (...args) => {
      await flagGate.promise;
      return setFlag(...args);
    });

    const buffering = om.buffer({ threadId: ids.threadId, resourceId: ids.resourceId, messages, record });
    await vi.waitFor(() => expect(storage.setBufferingObservationFlag).toHaveBeenCalled());

    const abort = new AbortController();
    const pendingWrite = om.setPendingMessageTokens({
      recordId: record.id,
      threadId: ids.threadId,
      resourceId: ids.resourceId,
      pendingTokens: 1_234,
      abortSignal: abort.signal,
    });
    pendingWrite.catch(() => {});
    abort.abort(new Error('aborted'));
    const outcome = await Promise.race([
      pendingWrite.then(
        () => 'ended',
        () => 'ended',
      ),
      sleep(300).then(() => 'waiting'),
    ]);
    expect(outcome).toBe('ended');

    flagGate.resolve();
    observerGate.resolve();
    expect((await buffering).buffered).toBe(true);
  });

  it('starting to buffer over a stale flag writes the flag once, not a clear and then a set', async () => {
    const storage = new InMemoryMemory({ db: new InMemoryDB() });
    const om = createOM(storage);
    const ids = await setupThread(storage);
    const { messages, record } = await seed(storage, om, ids);
    // Left set by a process that crashed while buffering.
    await storage.setBufferingObservationFlag(record.id, true);
    const stale = (await storage.getObservationalMemory(ids.threadId, ids.resourceId))!;
    const observerGate = deferred();
    observerReturns(om, `- ${SECRET}`, observerGate.promise);
    const flagWrites = vi.spyOn(storage, 'setBufferingObservationFlag');

    const buffering = om.buffer({ threadId: ids.threadId, resourceId: ids.resourceId, messages, record: stale });
    await vi.waitFor(() => expect(om.observer.call).toHaveBeenCalled());
    expect(flagWrites.mock.calls.map(call => call[1])).toEqual([true]);

    observerGate.resolve();
    expect((await buffering).buffered).toBe(true);
    expect((await storage.getObservationalMemory(ids.threadId, ids.resourceId))!.isBufferingObservation).toBe(false);
  });

  it('a stale flag is cleared once, however many times the step checks whether to buffer', async () => {
    const storage = new InMemoryMemory({ db: new InMemoryDB() });
    const om = createOM(storage);
    const ids = await setupThread(storage);
    const { record } = await seed(storage, om, ids);
    await storage.setBufferingObservationFlag(record.id, true);
    // A copy, as a database store returns: the stored row must not change under the step's record.
    const stale = structuredClone((await storage.getObservationalMemory(ids.threadId, ids.resourceId))!);
    const flagWrites = vi.spyOn(storage, 'setBufferingObservationFlag');

    for (let check = 0; check < 3; check++) {
      om.buffering.shouldTriggerAsyncObservation(10, ids.key, stale, storage, 1_000);
    }
    await vi.waitFor(async () =>
      expect((await storage.getObservationalMemory(ids.threadId, ids.resourceId))!.isBufferingObservation).toBe(false),
    );
    await sleep(50);

    expect(flagWrites.mock.calls).toEqual([[record.id, false]]);
    expect(stale.isBufferingObservation).toBe(false);
  });

  it('a stale-flag clear that fails is tried again on the next check', async () => {
    const storage = new InMemoryMemory({ db: new InMemoryDB() });
    const om = createOM(storage);
    const ids = await setupThread(storage);
    const { record } = await seed(storage, om, ids);
    await storage.setBufferingObservationFlag(record.id, true);
    const stale = structuredClone((await storage.getObservationalMemory(ids.threadId, ids.resourceId))!);
    const setFlag = storage.setBufferingObservationFlag.bind(storage);
    const flagWrites = vi
      .spyOn(storage, 'setBufferingObservationFlag')
      .mockRejectedValueOnce(new Error('connection reset'))
      .mockImplementation(setFlag);

    om.buffering.shouldTriggerAsyncObservation(10, ids.key, stale, storage, 1_000);
    await vi.waitFor(() => expect(flagWrites).toHaveBeenCalledTimes(1));
    await sleep(50);
    expect(stale.isBufferingObservation).toBe(true);
    expect((await storage.getObservationalMemory(ids.threadId, ids.resourceId))!.isBufferingObservation).toBe(true);

    om.buffering.shouldTriggerAsyncObservation(10, ids.key, stale, storage, 1_000);
    await vi.waitFor(async () =>
      expect((await storage.getObservationalMemory(ids.threadId, ids.resourceId))!.isBufferingObservation).toBe(false),
    );
    await vi.waitFor(() => expect(stale.isBufferingObservation).toBe(false));
    expect(flagWrites).toHaveBeenCalledTimes(2);
  });

  it("a turn that starts while a buffer's boundary write is queued still resets a stale boundary", async () => {
    const storage = new InMemoryMemory({ db: new InMemoryDB() });
    const om = createOM(storage);
    const ids = await setupThread(storage);
    const { messages, record } = await seed(storage, om, ids);
    observerReturns(om, `- ${SECRET}`);
    const bufferKey = om.buffering.getObservationBufferKey(ids.key);
    // The buffer's start write (flag set, boundary X) waits in the database, as behind a row lock.
    const flagGate = deferred();
    const setFlag = storage.setBufferingObservationFlag.bind(storage);
    vi.spyOn(storage, 'setBufferingObservationFlag').mockImplementation(async (...args) => {
      await flagGate.promise;
      return setFlag(...args);
    });

    const buffering = om.buffer({ threadId: ids.threadId, resourceId: ids.resourceId, messages, record });
    await vi.waitFor(() => expect(storage.setBufferingObservationFlag).toHaveBeenCalled());
    const boundary = BufferingCoordinator.lastBufferedBoundary.get(bufferKey)!;
    expect(boundary).toBeGreaterThan(200);
    // The next turn reads the record before the write lands: the stored boundary is still 0.
    const turnRecord = (await storage.getObservationalMemory(ids.threadId, ids.resourceId))!;
    expect(turnRecord.lastBufferedAtTokens ?? 0).toBe(0);
    const short = message(ids.threadId, ids.resourceId, `m3-${ids.threadId}`, 'thanks', new Date());
    expect(om.getTokenCounter().countMessages([short])).toBeLessThan(boundary / 2);

    const activating = om.activate({
      threadId: ids.threadId,
      resourceId: ids.resourceId,
      messages: [short],
      record: turnRecord,
    });
    await vi.waitFor(() => expect(BufferingCoordinator.lastBufferedBoundary.get(bufferKey)).toBe(0));

    flagGate.resolve();
    await activating;
    expect((await buffering).buffered).toBe(true);

    const stored = (await storage.getObservationalMemory(ids.threadId, ids.resourceId))!;
    expect(stored.lastBufferedAtTokens).toBe(0);
    expect(BufferingCoordinator.lastBufferedBoundary.get(bufferKey)).toBe(0);
    // Buffering triggers again once the turn passes one buffer interval.
    expect(om.buffering.shouldTriggerAsyncObservation(201, ids.key, stored, storage, 1_000)).toBe(true);
  });

  it('commits a waiting reflection before a waiting append; the append then lands on the new head', async () => {
    const storage = new InMemoryMemory({ db: new InMemoryDB() });
    const om = createOM(storage);
    const ids = await setupThread(storage);
    const { messages, record } = await seed(storage, om, ids);
    observerReturns(om, `- ${SECRET}`);
    reflectorReturns(om, '- reflected');
    const calls = recordWrites(storage);
    const appendQueued = deferred();
    const runCommit = (AsyncBufferObservationStrategy.prototype as any).runCommit;
    vi.spyOn(AsyncBufferObservationStrategy.prototype as any, 'runCommit').mockImplementation(function (
      this: unknown,
      op: unknown,
    ) {
      const result = runCommit.call(this, op);
      appendQueued.resolve();
      return result;
    });

    // Something else holds the thread's slot while the append and the reflection queue up.
    const hold = deferred();
    const holder = runOMCommit(ids.key, () => hold.promise);
    const buffering = om.buffer({ threadId: ids.threadId, resourceId: ids.resourceId, messages, record });
    await appendQueued.promise;
    const reflecting = om.reflect(ids.threadId, ids.resourceId);
    await vi.waitFor(() => expect(waitingOMCommits(ids.key).reflection).toBe(1));
    expect(calls).toEqual([]);

    hold.resolve();
    await holder;
    const [bufferResult, reflectResult] = await Promise.all([buffering, reflecting]);

    const head = (await storage.getObservationalMemory(ids.threadId, ids.resourceId))!;
    expect(reflectResult.reflected).toBe(true);
    expect(bufferResult.buffered).toBe(true);
    expect(head.generationCount).toBe(1);
    expect(calls.map(c => c.method)).toEqual(['createReflectionGeneration', 'appendBufferedObservations']);
    expect(calls[1]!.id).toBe(head.id);
    expect(head.bufferedObservationChunks?.map(c => c.observations)).toEqual([`- ${SECRET}`]);
    const retired = (await storage.getObservationalMemoryHistory(ids.threadId, ids.resourceId)).find(
      r => r.id === record.id,
    )!;
    expect(retired.bufferedObservationChunks ?? []).toEqual([]);
    await om.settled();
  });

  it('activation and rollover from two instances never activate from a retired record', async () => {
    for (let i = 0; i < 20; i++) {
      const storage = new InMemoryMemory({ db: new InMemoryDB() });
      const om = createOM(storage);
      const other = createOM(storage);
      const ids = await setupThread(storage);
      const { messages, record } = await seed(storage, om, ids);
      observerReturns(om, `- ${SECRET}`);
      await om.buffer({ threadId: ids.threadId, resourceId: ids.resourceId, messages, record });
      await om.waitForBuffering(ids.threadId, ids.resourceId, 5_000);
      reflectorReturns(other, '- reflected');
      const swaps: SwapBufferedToActiveResult[] = [];
      const originalSwap = storage.swapBufferedToActive.bind(storage);
      vi.spyOn(storage, 'swapBufferedToActive').mockImplementation(async input => {
        const result = await originalSwap(input);
        swaps.push(result);
        return result;
      });

      const [activation, reflection] = await Promise.all([
        om.activate({ threadId: ids.threadId, resourceId: ids.resourceId }),
        other.reflect(ids.threadId, ids.resourceId),
      ]);

      const head = (await storage.getObservationalMemory(ids.threadId, ids.resourceId))!;
      expect(swaps.filter(s => s.retired)).toEqual([]);
      expect(reflection.reflected).toBe(true);
      expect(activation.activated).toBe(true);
      expect(activation.activatedMessageIds).toEqual(messages.map(m => m.id));
      // The fact is on the head exactly once: activated into its text, nothing left buffered.
      expect(head.activeObservations.split(SECRET).length - 1).toBe(1);
      expect(head.bufferedObservationChunks ?? []).toEqual([]);
      await om.settled();
      await other.settled();
    }
  });

  it('a gated Observer call does not hold the queue', async () => {
    const storage = new InMemoryMemory({ db: new InMemoryDB() });
    const om = createOM(storage);
    const ids = await setupThread(storage);
    const { messages, record } = await seed(storage, om, ids);
    const gate = deferred();
    observerReturns(om, `- ${SECRET}`, gate.promise);
    reflectorReturns(om, '- reflected');

    const buffering = om.buffer({ threadId: ids.threadId, resourceId: ids.resourceId, messages, record });
    await vi.waitFor(() => expect(om.observer.call).toHaveBeenCalled());
    const reflection = await om.reflect(ids.threadId, ids.resourceId);
    expect(reflection.reflected).toBe(true);

    gate.resolve();
    await buffering;
    const head = (await storage.getObservationalMemory(ids.threadId, ids.resourceId))!;
    expect(head.bufferedObservationChunks?.map(c => c.observations)).toEqual([`- ${SECRET}`]);
    await om.settled();
  });

  it('two ObservationalMemory instances in one process share one queue per thread', async () => {
    const storage = new InMemoryMemory({ db: new InMemoryDB() });
    const om = createOM(storage);
    const other = createOM(storage);
    const ids = await setupThread(storage);
    const { record } = await seed(storage, om, ids);
    reflectorReturns(other, '- reflected');

    const hold = deferred();
    const holder = runOMCommit(ids.key, () => hold.promise);
    const reflecting = other.reflect(ids.threadId, ids.resourceId);
    await vi.waitFor(() => expect(waitingOMCommits(ids.key).reflection).toBe(1));
    expect((await storage.getObservationalMemory(ids.threadId, ids.resourceId))!.id).toBe(record.id);

    hold.resolve();
    await holder;
    expect((await reflecting).reflected).toBe(true);
    await other.settled();
  });
});

describe('every OM storage write runs inside a queued op', () => {
  const GUARDED = [
    'appendBufferedObservations',
    'swapBufferedToActive',
    'commitActiveObservations',
    'createReflectionGeneration',
    'swapBufferedReflectionToActive',
    'updateBufferedReflection',
    'setPendingMessageTokens',
    'setBufferingObservationFlag',
    'updateObservationalMemoryConfig',
  ] as const;

  it('buffer, activate, sync observe, sync reflect, buffered reflect, and config override', async () => {
    const storage = new InMemoryMemory({ db: new InMemoryDB() });
    const ids = await setupThread(storage);
    const om = createOM(storage, { reflection: { observationTokens: 2_000, bufferActivation: 0.5 } });
    const { messages, record } = await seed(storage, om, ids);
    // Seeding wrote directly; from here every write must come from OM.
    const unqueued: string[] = [];
    const called = new Set<string>();
    for (const method of GUARDED) {
      const original = (storage[method] as (...args: any[]) => Promise<unknown>).bind(storage);
      vi.spyOn(storage, method).mockImplementation((async (...args: any[]) => {
        called.add(method);
        // Flag writes run in order on their own queue, so a step's commits never wait behind them.
        const queue = method === 'setBufferingObservationFlag' ? getOMFlagWriteKey(ids.key) : ids.key;
        if (!isInOMCommit(queue)) unqueued.push(method);
        return original(...args);
      }) as any);
    }

    // Buffer + activate (with a pending-token write before the swap).
    observerReturns(om, `- ${SECRET}`);
    await om.buffer({ threadId: ids.threadId, resourceId: ids.resourceId, messages, record });
    await om.waitForBuffering(ids.threadId, ids.resourceId, 5_000);
    const activation = await om.activate({ threadId: ids.threadId, resourceId: ids.resourceId, pendingTokens: 999 });
    expect(activation.activated).toBe(true);

    // Sync observation.
    const later = [
      message(
        ids.threadId,
        ids.resourceId,
        `m3-${ids.threadId}`,
        'w'.repeat(1_200),
        new Date(ids.t0.getTime() + 3_000),
      ),
    ];
    await storage.saveMessages({ messages: later });
    observerReturns(om, '- synced fact');
    await om.observe({ threadId: ids.threadId, resourceId: ids.resourceId, messages: later });

    // Sync reflection.
    reflectorReturns(om, '- reflected once');
    expect((await om.reflect(ids.threadId, ids.resourceId)).reflected).toBe(true);

    // Buffered reflection: buffer between half and full threshold, then activate above it.
    reflectorReturns(om, '- buffered reflection');
    const lines = (n: number, tag: string) =>
      Array.from({ length: n }, (_, i) => `- 🟢 ${tag} observation line with some substantive content ${i}`).join('\n');
    const mid = (await storage.getObservationalMemory(ids.threadId, ids.resourceId))!;
    const midText = `${mid.activeObservations}\n${lines(110, 'mid')}`;
    const midTokens = om.getTokenCounter().countObservations(midText);
    expect(midTokens).toBeGreaterThan(1_000);
    expect(midTokens).toBeLessThan(2_000);
    await runOMCommit(ids.key, () =>
      storage.updateActiveObservations({ id: mid.id, observations: midText, tokenCount: midTokens }),
    );
    const beforeBuffer = (await storage.getObservationalMemory(ids.threadId, ids.resourceId))!;
    await om.reflector.maybeReflect({
      record: beforeBuffer,
      observationTokens: midTokens,
      threadId: ids.threadId,
    });
    await vi.waitFor(async () =>
      expect((await storage.getObservationalMemory(ids.threadId, ids.resourceId))!.bufferedReflection).toBe(
        '- buffered reflection',
      ),
    );
    const grownText = `${midText}\n${lines(120, 'tail')}`;
    const grownTokens = om.getTokenCounter().countObservations(grownText);
    expect(grownTokens).toBeGreaterThanOrEqual(2_000);
    await runOMCommit(ids.key, () =>
      storage.updateActiveObservations({ id: beforeBuffer.id, observations: grownText, tokenCount: grownTokens }),
    );
    const grown = (await storage.getObservationalMemory(ids.threadId, ids.resourceId))!;
    await om.reflector.maybeReflect({ record: grown, observationTokens: grownTokens, threadId: ids.threadId });
    await om.settled();
    const head = (await storage.getObservationalMemory(ids.threadId, ids.resourceId))!;
    expect(head.activeObservations).toContain('- buffered reflection');

    // Per-record config override.
    await om.updateRecordConfig(ids.threadId, ids.resourceId, { observation: { messageTokens: 9_000 } });

    expect(unqueued).toEqual([]);
    expect([...called].sort()).toEqual([...GUARDED].sort());
  });
});

it.each(['observe', 'buffer'] as const)(
  'direct %s after a crash only covers persisted messages even if the pending count ran ahead',
  async method => {
    const storage = new InMemoryMemory({ db: new InMemoryDB() });
    const ids = await setupThread(storage);
    const { threadId, resourceId } = ids;
    const { record } = await seed(storage, createOM(storage), ids);
    await storage.setPendingMessageTokens(record.id, 100_000);
    const om = createOM(storage);
    observerReturns(om, `- ${SECRET}`);
    expect((await om.getStatus({ threadId, resourceId })).shouldObserve).toBe(false);
    if (method === 'buffer') {
      await om.buffer({ threadId, resourceId });
      await om.waitForBuffering(threadId, resourceId, 5000);
      expect((await om.activate({ threadId, resourceId })).activated).toBe(true);
    } else {
      expect((await om.observe({ threadId, resourceId })).observed).toBe(true);
    }
    expect((await om.getRecord(threadId, resourceId))?.activeObservations).toContain(SECRET);
    const later = message(threadId, resourceId, 'later', 'still pending', new Date());
    await storage.saveMessages({ messages: [later] });
    expect((await om.getStatus({ threadId, resourceId })).pendingTokens).toBeGreaterThan(0);
    expect((await om.getStatus({ threadId, resourceId })).shouldObserve).toBe(false);
  },
);

describe('processor step storage ordering', () => {
  async function setup(text = 'next') {
    const storage = new InMemoryMemory({ db: new InMemoryDB() });
    const { threadId, resourceId, key } = await setupThread(storage);
    const om = createOM(storage, { bufferTokens: false });
    const processor = new ObservationalMemoryProcessor(om, {
      getContext: async () => ({
        systemMessage: undefined,
        messages: [],
        hasObservations: false,
        omRecord: null,
        continuationMessage: undefined,
        otherThreadsContext: undefined,
      }),
      persistMessages: async () => {},
    });
    const requestContext = new RequestContext();
    requestContext.set('MastraMemory', { thread: { id: threadId }, resourceId });
    const messageList = new MessageList({ threadId, resourceId });
    const state = {};
    const step = (stepNumber: number) =>
      processor.processInputStep({
        messageList,
        messages: messageList.get.all.db(),
        requestContext,
        stepNumber,
        state,
        durableState: {},
        steps: [],
        systemMessages: [],
        model: {
          specificationVersion: 'v2',
          provider: 'test',
          modelId: 'actor',
          supportedUrls: {},
          doGenerate: async () => {
            throw new Error('unexpected model call');
          },
          doStream: async () => {
            throw new Error('unexpected model call');
          },
        },
        retryCount: 0,
        abort: (reason?: string): never => {
          throw new Error(reason);
        },
        abortSignal: new AbortController().signal,
      });
    await step(0);
    if (text) messageList.add(message(threadId, resourceId, 'next', text, new Date()), 'input');
    const save = vi.spyOn(om, 'persistMessages');
    const read = vi.spyOn(storage, 'getThreadById');
    const write = vi.spyOn(storage, 'setPendingMessageTokens');
    return { key, om, save, read, write, run: () => step(1) };
  }

  it('starts both calls during the save but waits for a flag queued after it starts', async () => {
    const { save, read, write, run, key } = await setup();
    const held = deferred();
    const flag = deferred();
    save.mockImplementationOnce(() => held.promise);
    let done = false;
    const result = run().finally(() => {
      done = true;
    });
    await vi.waitFor(() => expect(save).toHaveBeenCalled());
    const queued = runOMFlagWrite(key, () => flag.promise);
    const started = [read.mock.calls.length, write.mock.calls.length];
    held.resolve();
    await new Promise(resolve => setImmediate(resolve));
    const finishedEarly = done;
    flag.resolve();
    await Promise.all([queued, result]);
    expect(started).toEqual([1, 1]);
    expect(finishedEarly).toBe(false);
  });
  it('overlaps the read and write even without messages to save', async () => {
    const { save, read, write, run } = await setup('');
    const held = deferred();
    read.mockImplementationOnce(async () => {
      await held.promise;
      return null;
    });
    const result = run();
    await vi.waitFor(() => expect(read).toHaveBeenCalled());
    const started = write.mock.calls.length;
    held.resolve();
    await result;
    expect(save).not.toHaveBeenCalled();
    expect(started).toBe(1);
  });
  it('settles both calls before reporting a failed save and retrying drained messages', async () => {
    const { save, read, write, run } = await setup();
    const held = deferred();
    save.mockRejectedValueOnce(new Error('save failed'));
    read.mockRejectedValueOnce(new Error('read failed'));
    write.mockImplementationOnce(async () => {
      await held.promise;
      throw new Error('write failed');
    });
    let done = false;
    const result = expect(run())
      .rejects.toThrow('save failed')
      .finally(() => {
        done = true;
      });
    await new Promise(resolve => setImmediate(resolve));
    const finishedEarly = done;
    held.resolve();
    await result;
    expect(finishedEarly).toBe(false);
    expect(read).toHaveBeenCalled();
    expect(write).toHaveBeenCalled();
    expect(save.mock.calls[1]?.[0].map(m => m.id)).toContain('next');
  });
  it('continues after a token error', async () => {
    const { write, run } = await setup();
    const patch = vi.spyOn(ObservationTurn.prototype, 'patchRecord');
    write.mockRejectedValueOnce(new Error('write failed'));
    await run();
    expect(write).toHaveBeenCalledOnce();
    expect(patch).not.toHaveBeenCalledWith(expect.objectContaining({ pendingMessageTokens: expect.any(Number) }));
  });
  it('still fails on a thread read error', async () => {
    const { read, run } = await setup();
    read.mockRejectedValueOnce(new Error('read failed'));
    await expect(run()).rejects.toThrow('read failed');
  });
  it('writes the post-observation count only after saving and observing', async () => {
    const { om, save, write, run } = await setup('word '.repeat(2000));
    observerReturns(om, '- retained');
    await run();
    expect(save).toHaveBeenCalledBefore(vi.mocked(om.observer.call));
    expect(vi.mocked(om.observer.call)).toHaveBeenCalledBefore(write);
  });
});
