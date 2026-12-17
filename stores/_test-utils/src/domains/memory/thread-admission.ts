import { randomUUID } from 'node:crypto';
import { createSignal } from '@mastra/core/agent';
import type { MastraDBMessage, StorageThreadType } from '@mastra/core/memory';
import type { MastraStorage, MemoryStorage, ThreadExecution } from '@mastra/core/storage';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createSampleThread } from './data';

export interface ThreadAdmissionTestOptions {
  storage: MastraStorage;
  /** A second storage instance on the same database, standing in for another process. */
  peerStorage?: MastraStorage;
}

const RACE_ITERATIONS = 10;
const CONTENDERS = 8;

const ids = (messages: MastraDBMessage[]) => messages.map(message => message.id);
const sorted = (values: string[]) => [...values].sort();

let clock = Date.now() - 30_000;
const nextCreatedAt = () => new Date(++clock);

async function memoryOf(storage: MastraStorage): Promise<MemoryStorage> {
  await storage.init();
  const store = await storage.getStore('memory');
  if (!store) throw new Error(`${storage.constructor.name} does not provide the memory domain`);
  return store;
}

function execution(overrides: Partial<ThreadExecution> = {}): ThreadExecution {
  return {
    runId: `run-${randomUUID()}`,
    agentId: 'support-agent',
    generation: 1,
    ownerId: `owner-${randomUUID()}`,
    state: 'active',
    ...overrides,
  };
}

/** The same run in a later segment, as after a resume on another worker. */
const nextSegment = (previous: ThreadExecution): ThreadExecution => ({
  ...previous,
  generation: previous.generation + 1,
  ownerId: `owner-${randomUUID()}`,
  state: 'active',
});

/**
 * Conformance tests for thread admission: one execution per thread, replaced only by a
 * compare-and-set against the exact execution the caller saw. They run only for stores whose
 * memory domain sets `supportsThreadAdmission`.
 */
export function createThreadAdmissionTest({ storage, peerStorage }: ThreadAdmissionTestOptions) {
  describe('Thread admission', () => {
    let memory: MemoryStorage;
    let peer: MemoryStorage;

    beforeAll(async () => {
      memory = await memoryOf(storage);
      peer = peerStorage ? await memoryOf(peerStorage) : memory;
    });

    beforeEach(ctx => {
      if (!memory.supportsThreadAdmission) ctx.skip();
    });

    async function newThread(): Promise<StorageThreadType> {
      const thread = createSampleThread({ date: new Date(Date.now() - 60_000) }) as StorageThreadType;
      return memory.saveThread({ thread });
    }

    const transition = (
      thread: StorageThreadType,
      expected: ThreadExecution | null,
      next: ThreadExecution | null,
      consumedIds?: string[],
      store = memory,
    ) =>
      store.transitionThreadExecution({
        threadId: thread.id,
        resourceId: thread.resourceId,
        expected,
        next,
        ...(consumedIds && { consumedIds }),
      });

    async function admit(thread: StorageThreadType, next = execution(), expected: ThreadExecution | null = null) {
      expect(await transition(thread, expected, next)).toEqual({ status: 'applied', current: next, changed: true });
      return next;
    }

    async function currentOf(thread: StorageThreadType) {
      const lookup = await memory.getThreadExecution({ threadId: thread.id, resourceId: thread.resourceId });
      if (lookup.status !== 'found') throw new Error(`thread ${thread.id}: ${lookup.status}`);
      return lookup.current;
    }

    async function send(thread: StorageThreadType, { queued = false } = {}) {
      const message = createSignal({ type: 'user', contents: 'a signal', createdAt: nextCreatedAt() }).toDBMessage({
        threadId: thread.id,
        resourceId: thread.resourceId,
      });
      expect(await memory.enqueuePendingSignal({ message, queued })).toBe('accepted');
      return message.id;
    }

    const claim = (thread: StorageThreadType, by: ThreadExecution, consumedIds: string[] = [], store = memory) =>
      store
        .claimPendingSignals({ threadId: thread.id, runId: by.runId, consumedIds, execution: by })
        .then(messages => ids(messages));

    const pendingIds = async (thread: StorageThreadType) =>
      ids(await memory.listPendingSignals({ threadId: thread.id }));

    it('admits one execution to an idle thread without changing the thread', async () => {
      const thread = await newThread();
      const before = await memory.getThreadById({ threadId: thread.id });
      expect(await currentOf(thread)).toEqual({ kind: 'idle' });

      const first = await admit(thread);

      expect(await currentOf(thread)).toEqual({ kind: 'managed', execution: first });
      expect(await memory.getSignalRun({ threadId: thread.id })).toBe(first.runId);
      // The execution is internal: thread reads, metadata and updatedAt stay as they were.
      expect(await memory.getThreadById({ threadId: thread.id })).toEqual(before);
      const { threads } = await memory.listThreads({ filter: { resourceId: thread.resourceId } });
      expect(threads).toEqual([before]);
    });

    it('lets exactly one of several concurrent first turns start on a thread', async () => {
      for (let iteration = 0; iteration < RACE_ITERATIONS; iteration++) {
        const thread = await newThread();
        const contenders = Array.from({ length: CONTENDERS }, () => execution());
        const results = await Promise.all(
          contenders.map((next, index) => transition(thread, null, next, undefined, index % 2 === 0 ? memory : peer)),
        );

        const winners = contenders.filter((_, index) => results[index]!.status === 'applied');
        expect(winners).toHaveLength(1);
        const current = { kind: 'managed', execution: winners[0] };
        for (const result of results) {
          if (result.status !== 'applied') expect(result).toEqual({ status: 'conflict', current });
        }
        expect(await currentOf(thread)).toEqual(current);
      }
    });

    it('creates a new thread once when several callers create it at once, never overwriting it', async () => {
      for (let iteration = 0; iteration < RACE_ITERATIONS; iteration++) {
        const id = `thread-${randomUUID()}`;
        const now = new Date();
        const candidates = Array.from({ length: CONTENDERS }, (_, index) => ({
          id,
          resourceId: `resource-${index}`,
          title: `title-${index}`,
          metadata: { creator: index },
          createdAt: now,
          updatedAt: now,
        }));
        const results = await Promise.all(
          candidates.map((thread, index) => (index % 2 === 0 ? memory : peer).createThreadIfAbsent({ thread })),
        );

        const created = results.filter(result => result.created);
        expect(created).toHaveLength(1);
        const winner = created[0]!.thread;
        for (const result of results) expect(result.thread).toMatchObject({ id, resourceId: winner.resourceId });
        expect(await memory.getThreadById({ threadId: id })).toMatchObject({
          resourceId: winner.resourceId,
          title: winner.title,
          metadata: winner.metadata,
        });
      }
    });

    it('lets exactly one of several successors replace a run', async () => {
      for (let iteration = 0; iteration < RACE_ITERATIONS; iteration++) {
        const thread = await newThread();
        const running = await admit(thread);
        const successors = Array.from({ length: CONTENDERS }, () => execution());
        const results = await Promise.all(
          successors.map((next, index) =>
            transition(thread, running, next, undefined, index % 2 === 0 ? memory : peer),
          ),
        );

        const winners = successors.filter((_, index) => results[index]!.status === 'applied');
        expect(winners).toHaveLength(1);
        expect(await currentOf(thread)).toEqual({ kind: 'managed', execution: winners[0] });
      }
    });

    it("answers thread-not-found and resource-mismatch without changing or disclosing the thread's owner", async () => {
      const missing = createSampleThread() as StorageThreadType;
      expect(await memory.getThreadExecution({ threadId: missing.id })).toEqual({ status: 'thread-not-found' });
      expect(await transition(missing, null, execution())).toEqual({ status: 'thread-not-found' });
      // Admission never creates the thread.
      expect(await memory.getThreadById({ threadId: missing.id })).toBeNull();

      const thread = await newThread();
      const running = await admit(thread);
      const intruder = { ...thread, resourceId: `resource-${randomUUID()}` };
      expect(await memory.getThreadExecution({ threadId: thread.id, resourceId: intruder.resourceId })).toEqual({
        status: 'resource-mismatch',
      });
      expect(await transition(intruder, running, null)).toEqual({ status: 'resource-mismatch' });
      expect(await transition(intruder, null, execution())).toEqual({ status: 'resource-mismatch' });
      expect(await currentOf(thread)).toEqual({ kind: 'managed', execution: running });
    });

    it('treats a transition sent again after a lost response as applied, without settling or promoting rows again', async () => {
      const thread = await newThread();
      const running = await admit(thread);
      expect(await transition(thread, null, running)).toEqual({ status: 'applied', current: running, changed: false });

      const taken = await send(thread);
      expect(await claim(thread, running)).toEqual([taken]);
      const queued = await send(thread, { queued: true });
      // Replaying the admission leaves the taken row taken and the queued row waiting.
      expect(await transition(thread, null, running)).toEqual({ status: 'applied', current: running, changed: false });
      expect(await claim(thread, running)).toEqual([taken]);

      const closed = { status: 'applied', current: null };
      expect(await transition(thread, running, null, [taken])).toEqual({ ...closed, changed: true });
      expect(await transition(thread, running, null, [taken])).toEqual({ ...closed, changed: false });

      const successor = await admit(thread);
      expect(await claim(thread, successor)).toEqual([queued]);
    });

    it('rejects a stale close after the same run resumed in a new segment, and leaves the successor its rows', async () => {
      const thread = await newThread();
      const first = await admit(thread);
      const signal = await send(thread);

      const parked = await admit(thread, { ...first, state: 'parked' }, first);
      const resumed = await admit(thread, nextSegment(parked), parked);
      expect(await claim(thread, resumed)).toEqual([signal]);

      // The first segment's late close and claim change nothing, not even the rows it would delete.
      expect(await transition(thread, first, null, [signal], peer)).toEqual({
        status: 'conflict',
        current: { kind: 'managed', execution: resumed },
      });
      expect(await claim(thread, first, [], peer)).toEqual([]);
      expect(await claim(thread, resumed)).toEqual([signal]);
      expect(await memory.getSignalRun({ threadId: thread.id })).toBe(first.runId);
      await transition(thread, resumed, null);
      expect(await transition(thread, first, null, [signal], peer)).toEqual({
        status: 'applied',
        current: null,
        changed: false,
      });
      expect(await pendingIds(thread)).toEqual([signal]);
    });

    it('keeps queued signals waiting while the run parks or changes segment, and releases them when it closes', async () => {
      const thread = await newThread();
      const first = await admit(thread);
      const queued = await send(thread, { queued: true });

      const parked = await admit(thread, { ...first, state: 'parked' }, first);
      const resumed = await admit(thread, nextSegment(parked), parked);
      expect(await claim(thread, resumed)).toEqual([]);
      expect(await pendingIds(thread)).toEqual([queued]);

      await transition(thread, resumed, null);
      const next = await admit(thread);
      expect(await claim(thread, next)).toEqual([queued]);
    });

    it('settles what a replaced run consumed and gives its successor the rest', async () => {
      const thread = await newThread();
      const running = await admit(thread);
      const consumed = await send(thread);
      const unconsumed = await send(thread);
      expect(await claim(thread, running)).toEqual([consumed, unconsumed]);
      const queued = await send(thread, { queued: true });

      const successor = execution();
      expect(await transition(thread, running, successor, [consumed])).toEqual({
        status: 'applied',
        current: successor,
        changed: true,
      });
      expect(await claim(thread, successor)).toEqual([unconsumed, queued]);
    });

    it('closes a run: deletes what it consumed and leaves the rest pending for the next run', async () => {
      const thread = await newThread();
      const running = await admit(thread);
      const consumed = await send(thread);
      const unconsumed = await send(thread);
      await claim(thread, running);

      await transition(thread, running, null, [consumed]);

      expect(await currentOf(thread)).toEqual({ kind: 'idle' });
      expect(await memory.getSignalRun({ threadId: thread.id })).toBeNull();
      expect(await pendingIds(thread)).toEqual([unconsumed]);
    });

    it('never mistakes a signal run recorded without admission for an idle thread', async () => {
      const thread = await newThread();
      const legacyRun = `run-${randomUUID()}`;
      await memory.setSignalRun({ threadId: thread.id, runId: legacyRun });
      expect(await currentOf(thread)).toEqual({ kind: 'legacy', runId: legacyRun });
      expect(await transition(thread, null, execution())).toEqual({
        status: 'conflict',
        current: { kind: 'legacy', runId: legacyRun },
      });

      await memory.closeSignalRun({ threadId: thread.id, runId: legacyRun, consumedIds: [] });
      const running = await admit(thread);

      // A writer that only knows signal runs takes the thread over: the execution no longer applies.
      const takeover = `run-${randomUUID()}`;
      await memory.setSignalRun({ threadId: thread.id, runId: takeover });
      expect(await currentOf(thread)).toEqual({ kind: 'legacy', runId: takeover });
      expect(await transition(thread, running, null)).toEqual({
        status: 'conflict',
        current: { kind: 'legacy', runId: takeover },
      });
      await memory.closeSignalRun({ threadId: thread.id, runId: takeover, consumedIds: [] });
      expect(await currentOf(thread)).toEqual({ kind: 'idle' });
    });

    it('keeps the execution through thread saves and updates, removes it with the thread and never clones it', async () => {
      const thread = await newThread();
      const running = await admit(thread);

      await memory.saveThread({ thread: { ...thread, title: 'renamed' } });
      await memory.updateThread({ id: thread.id, title: 'renamed again', metadata: { topic: 'refund' } });
      expect(await currentOf(thread)).toEqual({ kind: 'managed', execution: running });
      expect((await memory.getThreadById({ threadId: thread.id }))?.metadata).toEqual({
        ...thread.metadata,
        topic: 'refund',
      });

      const { thread: clone } = await memory.cloneThread({ sourceThreadId: thread.id });
      expect(await currentOf(clone)).toEqual({ kind: 'idle' });
      expect(await currentOf(thread)).toEqual({ kind: 'managed', execution: running });

      await memory.deleteThread({ threadId: thread.id });
      expect(await transition(thread, running, null)).toEqual({ status: 'thread-not-found' });
      await memory.saveThread({ thread });
      expect(await currentOf(thread)).toEqual({ kind: 'idle' });
      expect(await memory.getSignalRun({ threadId: thread.id })).toBeNull();
    });

    it('rejects moving a thread to another resource while an execution runs', async () => {
      const thread = await newThread();
      const running = await admit(thread);
      const resourceId = `resource-${randomUUID()}`;

      const moving = memory.updateThreadResourceId({ threadId: thread.id, resourceId });
      await expect(moving).rejects.toThrow(/running execution/);
      // A caller error, like a save to another resource, not a storage failure.
      await expect(moving).rejects.toMatchObject({ category: 'USER' });
      expect((await memory.getThreadById({ threadId: thread.id }))?.resourceId).toBe(thread.resourceId);
      expect(await currentOf(thread)).toEqual({ kind: 'managed', execution: running });

      await transition(thread, running, null);
      expect((await memory.updateThreadResourceId({ threadId: thread.id, resourceId })).resourceId).toBe(resourceId);
    });

    it('scopes run sends and cancels to the admitted run', async () => {
      const thread = await newThread();
      const running = await admit(thread);
      const message = () =>
        createSignal({ type: 'user', contents: 'a signal', createdAt: nextCreatedAt() }).toDBMessage({
          threadId: thread.id,
          resourceId: thread.resourceId,
        });

      const own = message();
      expect(await memory.enqueuePendingSignal({ message: own, toRunId: running.runId })).toBe('accepted');
      const otherRun = `run-${randomUUID()}`;
      expect(await memory.enqueuePendingSignal({ message: message(), toRunId: otherRun })).toBe('run-closed');
      expect(await memory.cancelPendingSignals({ threadId: thread.id, ids: [own.id], forRunId: otherRun })).toEqual([]);
      expect(
        await memory.cancelPendingSignals({ threadId: thread.id, ids: [own.id], forRunId: running.runId }),
      ).toEqual([own.id]);
    });

    it('keeps the admission of one thread apart from another thread', async () => {
      const thread = await newThread();
      const sibling = await newThread();
      const running = await admit(thread);
      // One run can hold two threads.
      const siblingRun = await admit(sibling, { ...running });
      const siblingSignal = await send(sibling);
      expect(await claim(sibling, siblingRun)).toEqual([siblingSignal]);

      await transition(thread, running, null);

      expect(await currentOf(sibling)).toEqual({ kind: 'managed', execution: siblingRun });
      expect(await claim(sibling, siblingRun)).toEqual([siblingSignal]);
    });

    it('rejects malformed executions', async () => {
      const thread = await newThread();
      for (const next of [
        execution({ runId: '' }),
        execution({ generation: -1 }),
        execution({ generation: 1.5 }),
        execution({ state: 'running' as never }),
      ]) {
        await expect(transition(thread, null, next)).rejects.toThrow();
      }
      expect(await currentOf(thread)).toEqual({ kind: 'idle' });

      const running = await admit(thread);
      await expect(
        memory.claimPendingSignals({
          threadId: thread.id,
          runId: `run-${randomUUID()}`,
          consumedIds: [],
          execution: running,
        }),
      ).rejects.toThrow();
    });

    describe('races', () => {
      it('never strands a queued send when the run closes at the same time', async () => {
        for (let iteration = 0; iteration < RACE_ITERATIONS; iteration++) {
          const thread = await newThread();
          const running = await admit(thread);
          const closeAt = iteration % (CONTENDERS + 1);
          const sendOne = () => send(thread, { queued: true });
          const before = Array.from({ length: closeAt }, sendOne);
          const closing = transition(thread, running, null, [], peer);
          const after = Array.from({ length: CONTENDERS - closeAt }, sendOne);
          const [sent, closed] = await Promise.all([Promise.all([...before, ...after]), closing]);

          expect(closed).toMatchObject({ status: 'applied', changed: true });
          // Every send landed queued for the closed run and was released, or landed pending after it.
          const next = await admit(thread);
          expect(sorted(await claim(thread, next))).toEqual(sorted(sent));
        }
      });

      it('lets a claim run wholly before or after a racing close of its run', async () => {
        for (let iteration = 0; iteration < RACE_ITERATIONS; iteration++) {
          const thread = await newThread();
          const running = await admit(thread);
          const sent: string[] = [];
          for (let index = 0; index < CONTENDERS; index++) sent.push(await send(thread));

          const claiming = () => claim(thread, running);
          const closing = () => transition(thread, running, null, [], peer);
          const claimed =
            iteration % 2 === 0
              ? (await Promise.all([claiming(), closing()]))[0]
              : (await Promise.all([closing(), claiming()]))[1];

          expect([[], sorted(sent)]).toContainEqual(sorted(claimed));
          expect(sorted(await pendingIds(thread))).toEqual(sorted(sent));
          expect(await currentOf(thread)).toEqual({ kind: 'idle' });
        }
      });
    });
  });
}
