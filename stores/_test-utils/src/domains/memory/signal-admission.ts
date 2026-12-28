import { randomUUID } from 'node:crypto';
import { createSignal } from '@mastra/core/agent';
import type { MastraDBMessage, StorageThreadType } from '@mastra/core/memory';
import type { MastraStorage, MemoryStorage, RunFence } from '@mastra/core/storage';
import { RUN_FENCE_CONFLICT_ERROR_ID } from '@mastra/core/storage';
import { beforeAll, describe, expect, it } from 'vitest';
import { createSampleThread } from './data';

export interface SignalAdmissionTestOptions {
  storage: MastraStorage;
  /**
   * A second storage on the same database, standing in for another process. Its errors may arrive as plain text,
   * so rejections are only asserted on `storage`.
   */
  peerStorage: MastraStorage;
  /** Raw reads of what the public methods do not show, made on the same database. */
  inspect: {
    /** The thread's signal rows: id to stored thread id, with the thread's own id replaced by `T`. */
    signalRows(threadId: string): Promise<Record<string, string>>;
    /** The generation of the run's memory fence, or `undefined` when it has none. */
    fenceGeneration(runId: string): Promise<number | undefined>;
  };
  /** How often each race repeats. */
  iterations?: number;
}

type AdmitOptions = {
  predecessor?: { fence: RunFence; consumedIds: string[] };
  resume?: boolean;
  inputIds?: string[];
};

const PENDING = 'mastra-queue:pending:T';
const QUEUED = 'mastra-queue:queued:T';
const TAKEN = 'mastra-queue:taken:T';

const conflict = { id: RUN_FENCE_CONFLICT_ERROR_ID };
const newRunId = () => `run-${randomUUID()}`;
const ids = (messages: MastraDBMessage[]) => messages.map(message => message.id);

// Signals are claimed in createdAt order, so each one gets its own millisecond.
let clock = Date.now() - 600_000;

function newSignal(thread: StorageThreadType): MastraDBMessage {
  return createSignal({ type: 'user', contents: 'a signal', createdAt: new Date(++clock) }).toDBMessage({
    threadId: thread.id,
    resourceId: thread.resourceId,
  });
}

async function memoryOf(storage: MastraStorage): Promise<MemoryStorage> {
  await storage.init();
  const store = await storage.getStore('memory');
  if (!store) throw new Error(`${storage.constructor.name} does not provide the memory domain`);
  return store;
}

/**
 * Conformance tests for `tryAdmitSignalRun`, and for claims and closes that carry a run's memory fence.
 * Every store that implements `tryAdmitSignalRun` must pass them.
 */
export function createSignalAdmissionTest({
  storage,
  peerStorage,
  inspect,
  iterations = 20,
}: SignalAdmissionTestOptions) {
  let memory: MemoryStorage;
  let peer: MemoryStorage;

  beforeAll(async () => {
    memory = await memoryOf(storage);
    peer = await memoryOf(peerStorage);

    if (typeof memory.tryAdmitSignalRun !== 'function') {
      throw new Error(`${storage.constructor.name} does not implement tryAdmitSignalRun`);
    }
  });

  const newThread = () =>
    memory.saveThread({ thread: createSampleThread({ date: new Date(Date.now() - 60_000) }) as StorageThreadType });

  /** Raises the run's memory fence, as claiming the run for execution does. */
  async function raiseFence(runId = newRunId(), generation = 1): Promise<RunFence> {
    const fence = { runId, generation, ownerId: `owner-${randomUUID()}` };
    expect(await memory.raiseRunFence(fence)).toBe(true);
    return fence;
  }

  /** The claim a takeover holds of a run: its next generation, not raised in memory yet. */
  const takeoverOf = ({ runId, generation }: RunFence): RunFence => ({
    runId,
    generation: generation + 1,
    ownerId: `takeover-${randomUUID()}`,
  });

  const admit = (store: MemoryStorage, thread: StorageThreadType, fence: RunFence, options: AdmitOptions = {}) =>
    store.tryAdmitSignalRun!({ threadId: thread.id, resourceId: thread.resourceId, fence, ...options });

  /** Admits a new run to a thread that must accept it. */
  async function startRun(store: MemoryStorage, thread: StorageThreadType, options?: AdmitOptions): Promise<RunFence> {
    const fence = await raiseFence();
    expect(await admit(store, thread, fence, options)).toEqual({ acquired: true });
    return fence;
  }

  const claim = (store: MemoryStorage, thread: StorageThreadType, fence: RunFence, consumedIds: string[] = []) =>
    store.claimPendingSignals({ threadId: thread.id, runId: fence.runId, consumedIds, fence });

  const close = (store: MemoryStorage, thread: StorageThreadType, fence: RunFence, consumedIds: string[] = []) =>
    store.closeSignalRun({ threadId: thread.id, runId: fence.runId, consumedIds, fence });

  const cancel = (thread: StorageThreadType, cancelIds: string[]) =>
    peer.cancelPendingSignals({ threadId: thread.id, ids: cancelIds });

  const rowsOf = (thread: StorageThreadType) => inspect.signalRows(thread.id);
  const signalRunOf = (thread: StorageThreadType) => memory.getSignalRun({ threadId: thread.id });

  async function send(
    thread: StorageThreadType,
    toRunId: string,
    { queued }: { queued?: boolean } = {},
  ): Promise<MastraDBMessage> {
    const message = newSignal(thread);
    expect(await memory.enqueuePendingSignal({ message, toRunId, ...(queued && { queued }) })).toBe('accepted');
    return message;
  }

  describe('Signal run admission', () => {
    it('admits exactly one of two simultaneous starts, and the other learns the winner', async () => {
      for (let iteration = 0; iteration < iterations; iteration++) {
        const thread = await newThread();
        const a = await raiseFence();
        const b = await raiseFence();

        const [resultA, resultB] = await Promise.all([admit(memory, thread, a), admit(peer, thread, b)]);

        expect([resultA.acquired, resultB.acquired].filter(Boolean)).toHaveLength(1);
        const winner = resultA.acquired ? a : b;
        const refusal = resultA.acquired ? resultB : resultA;
        expect(refusal).toEqual({ acquired: false, holder: winner.runId });
        expect(await signalRunOf(thread)).toBe(winner.runId);
        expect(await admit(memory, thread, winner)).toEqual({ acquired: true });
      }
    });

    // At most one of the takeover and the rival wins. Every signal the old run accepted reaches the next run exactly
    // once, and the one it consumed reaches no run.
    it('settles a takeover racing the old run close, a rival start and sends to the old run', async () => {
      for (let iteration = 0; iteration < iterations; iteration++) {
        const thread = await newThread();
        const old = await startRun(memory, thread);
        const consumed = await send(thread, old.runId);
        expect(ids(await claim(memory, thread, old))).toEqual([consumed.id]);

        const successor = await raiseFence();
        const rival = await raiseFence();
        const predecessor = { fence: takeoverOf(old), consumedIds: [consumed.id] };
        const signals = [newSignal(thread), newSignal(thread), newSignal(thread)];

        const [closed, takeoverResult, rivalResult, ...sent] = await Promise.allSettled([
          close(memory, thread, old, [consumed.id]),
          admit(peer, thread, successor, { predecessor }),
          admit(memory, thread, rival),
          ...signals.map((message, index) => {
            const sender = index % 2 ? memory : peer;
            return sender.enqueuePendingSignal({ message, toRunId: old.runId });
          }),
        ]);

        // The close loses only to the takeover, which raised the old run's fence.
        if (closed.status === 'rejected') expect(closed.reason).toMatchObject(conflict);
        if (takeoverResult.status === 'rejected') throw takeoverResult.reason;
        if (rivalResult.status === 'rejected') throw rivalResult.reason;

        const winners: RunFence[] = [];
        if (takeoverResult.value.acquired) winners.push(successor);
        if (rivalResult.value.acquired) winners.push(rival);
        expect(winners.length).toBeLessThanOrEqual(1);

        const next = winners[0] ?? (await startRun(peer, thread));
        const answers = sent.map(result => (result.status === 'fulfilled' ? result.value : result.reason));
        for (const answer of answers) expect(['accepted', 'run-closed']).toContain(answer);
        const accepted = signals.filter((_, index) => answers[index] === 'accepted');
        const delivered = ids(await claim(peer, thread, next));
        expect([...delivered].sort()).toEqual(ids(accepted).sort());
        expect(await claim(peer, thread, next, delivered)).toEqual([]);

        await close(peer, thread, next, delivered);
        expect(await rowsOf(thread)).toEqual({});
      }
    });

    it('rejects a fence that is superseded, retired or unknown', async () => {
      const thread = await newThread();

      const superseded = await raiseFence();
      await raiseFence(superseded.runId, 2);
      await expect(admit(memory, thread, superseded)).rejects.toMatchObject(conflict);

      const retired = await raiseFence();
      await memory.retireRunFence(retired);
      await expect(admit(memory, thread, retired)).rejects.toMatchObject(conflict);

      const unknown = { runId: newRunId(), generation: 1, ownerId: 'x' };
      await expect(admit(memory, thread, unknown)).rejects.toMatchObject(conflict);

      expect(await signalRunOf(thread)).toBeNull();
    });

    it('rejects a missing thread and a thread of another resource', async () => {
      const thread = await newThread();
      const run = await raiseFence();

      const ofAnotherResource = { ...thread, resourceId: 'someone-else' };
      await expect(admit(memory, ofAnotherResource, run)).rejects.toThrow(/not found/);

      const missing = { ...thread, id: `missing-${randomUUID()}` };
      await expect(admit(memory, missing, run)).rejects.toThrow(/not found/);

      expect(await signalRunOf(thread)).toBeNull();
    });

    // A run waits for an approval while its thread moves to another resource. Approving it asks for the thread with
    // the resource the run started under.
    it('admits the run that already holds a thread moved to another resource, and only that run', async () => {
      const thread = await newThread();
      const run = await startRun(memory, thread);

      const moved = { ...thread, resourceId: `moved-${randomUUID()}` };
      await peer.updateThreadResourceId({ threadId: thread.id, resourceId: moved.resourceId });
      expect((await memory.getThreadById({ threadId: thread.id }))?.resourceId).toBe(moved.resourceId);

      const resumed = await raiseFence(run.runId, 2);
      expect(await admit(memory, thread, resumed, { resume: true })).toEqual({ acquired: true });

      const other = await raiseFence();
      await expect(admit(memory, thread, other, { resume: true })).rejects.toThrow(/not found/);
      expect(await admit(memory, moved, other, { resume: true })).toEqual({ acquired: false, holder: run.runId });
      expect(await signalRunOf(thread)).toBe(run.runId);
    });

    it('refuses a late admission of an execution that settled while another run came and went', async () => {
      const thread = await newThread();
      const settled = await startRun(memory, thread);
      await close(memory, thread, settled);
      await memory.retireRunFence(settled);

      const other = await startRun(peer, thread);
      await close(peer, thread, other);

      await expect(admit(memory, thread, settled)).rejects.toMatchObject(conflict);
      expect(await signalRunOf(thread)).toBeNull();
    });

    // Without the settlement the successor would receive `consumed` again, and a later close of the parked run would
    // delete it while the successor holds it.
    it('displaces a parked run by settling its taken rows in the same step, then refuses its late writes', async () => {
      const thread = await newThread();
      const parked = await startRun(memory, thread);
      const consumed = await send(thread, parked.runId);
      const unconsumed = await send(thread, parked.runId);
      expect(ids(await claim(memory, thread, parked))).toEqual([consumed.id, unconsumed.id]);
      await memory.retireRunFence(parked);

      const predecessor = { fence: takeoverOf(parked), consumedIds: [consumed.id] };
      const successor = await startRun(peer, thread, { predecessor });
      expect(await peer.getSignalRun({ threadId: thread.id })).toBe(successor.runId);
      expect(ids(await claim(peer, thread, successor))).toEqual([unconsumed.id]);

      await expect(close(memory, thread, parked, [consumed.id, unconsumed.id])).rejects.toMatchObject(conflict);
      await expect(claim(memory, thread, parked)).rejects.toMatchObject(conflict);

      // A valid fence does not help a run that lost the thread: its close deletes nothing and it stays out.
      const resumed = await raiseFence(parked.runId, 3);
      await close(memory, thread, resumed, [unconsumed.id]);
      expect(await rowsOf(thread)).toEqual({ [unconsumed.id]: TAKEN });
      expect(await admit(memory, thread, resumed)).toEqual({ acquired: false, holder: successor.runId });
    });

    it('changes nothing when the predecessor moved on or a newer claim raised its fence', async () => {
      const thread = await newThread();
      const holder = await raiseFence(newRunId(), 5);
      expect(await admit(memory, thread, holder)).toEqual({ acquired: true });
      const signal = await send(thread, holder.runId);
      await claim(memory, thread, holder);
      const contender = await raiseFence();

      const outdated = { runId: holder.runId, generation: 4, ownerId: 'outdated-takeover' };
      expect(
        await admit(peer, thread, contender, { predecessor: { fence: outdated, consumedIds: [signal.id] } }),
      ).toEqual({ acquired: false, holder: holder.runId });

      const notTheHolder = { runId: newRunId(), generation: 1, ownerId: 'x' };
      expect(await admit(peer, thread, contender, { predecessor: { fence: notTheHolder, consumedIds: [] } })).toEqual({
        acquired: false,
        holder: holder.runId,
      });

      expect(await inspect.fenceGeneration(holder.runId)).toBe(5);
      expect(await inspect.fenceGeneration(notTheHolder.runId)).toBeUndefined();
      expect(await rowsOf(thread)).toEqual({ [signal.id]: TAKEN });

      await close(memory, thread, holder, [signal.id]);
      expect(
        await admit(peer, thread, contender, { predecessor: { fence: takeoverOf(holder), consumedIds: [] } }),
      ).toEqual({ acquired: false, holder: null });
      expect(await inspect.fenceGeneration(holder.runId)).toBe(5);
    });

    it('answers a retry of a committed admission as admitted, with or without the predecessor', async () => {
      const thread = await newThread();
      const parked = await startRun(memory, thread);
      await memory.retireRunFence(parked);

      const predecessor = { fence: takeoverOf(parked), consumedIds: [] };
      const successor = await startRun(peer, thread, { predecessor });

      expect(await admit(peer, thread, successor, { predecessor })).toEqual({ acquired: true });
      expect(await admit(peer, thread, successor)).toEqual({ acquired: true });
      expect(await signalRunOf(thread)).toBe(successor.runId);
    });

    it('refuses a superseded execution of the same run at claim and close', async () => {
      const thread = await newThread();
      const crashed = await startRun(memory, thread);
      const signal = await send(thread, crashed.runId);
      await claim(memory, thread, crashed);

      const recovered = await raiseFence(crashed.runId, 2);
      await expect(close(memory, thread, crashed, [signal.id])).rejects.toMatchObject(conflict);
      expect(await signalRunOf(thread)).toBe(crashed.runId);
      expect(ids(await claim(peer, thread, recovered))).toEqual([signal.id]);
    });

    it('refuses a claim whose fence is unknown or belongs to another run', async () => {
      const thread = await newThread();
      const run = await startRun(memory, thread);
      const unknown = { ...run, runId: newRunId() };

      await expect(claim(memory, thread, unknown)).rejects.toMatchObject(conflict);
      await expect(
        memory.claimPendingSignals({ threadId: thread.id, runId: run.runId, consumedIds: [], fence: unknown }),
      ).rejects.toMatchObject(conflict);
    });
  });

  // A signal sent with `queued` waits for the current turn to end. A run that was waiting for an approval and
  // resumes must not answer it: it was never sent to that run.
  describe('Signal run admission with resume', () => {
    /** A run parked, another run took the thread, got `queued` behind it and closed. The parked run now resumes. */
    async function afterAnotherTurnEnded() {
      const thread = await newThread();
      const parked = await startRun(memory, thread);
      await memory.retireRunFence(parked);

      const other = await startRun(peer, thread, { predecessor: { fence: takeoverOf(parked), consumedIds: [] } });
      const queued = await send(thread, other.runId, { queued: true });
      await close(peer, thread, other);
      expect(await rowsOf(thread)).toEqual({ [queued.id]: PENDING });

      const resumed = await raiseFence(parked.runId, 3);
      return { thread, resumed, queued };
    }

    it('keeps pending input out of a resume admitted from no signal run, then leaves it to the next run', async () => {
      const { thread, resumed, queued } = await afterAnotherTurnEnded();

      expect(await admit(memory, thread, resumed, { resume: true })).toEqual({ acquired: true });
      expect(await rowsOf(thread)).toEqual({ [queued.id]: QUEUED });
      expect(await claim(memory, thread, resumed)).toEqual([]);

      // What is sent to the resumed run itself still reaches it.
      const late = await send(thread, resumed.runId);
      expect(ids(await claim(memory, thread, resumed))).toEqual([late.id]);

      await close(memory, thread, resumed, [late.id]);
      expect(await rowsOf(thread)).toEqual({ [queued.id]: PENDING });
      expect(await signalRunOf(thread)).toBeNull();
    });

    it('lets a start admitted from no signal run take the pending input', async () => {
      const { thread, queued } = await afterAnotherTurnEnded();

      const next = await startRun(memory, thread);
      expect(ids(await claim(memory, thread, next))).toEqual([queued.id]);
    });

    // The displaced run parked too. Its settlement returns both rows to pending, and the resume holds them back.
    it("keeps a displaced run's returned and queued input out of the resume", async () => {
      const thread = await newThread();
      const parked = await startRun(memory, thread);
      await memory.retireRunFence(parked);

      const displaced = await startRun(peer, thread, { predecessor: { fence: takeoverOf(parked), consumedIds: [] } });
      const taken = await send(thread, displaced.runId);
      expect(ids(await claim(peer, thread, displaced))).toEqual([taken.id]);
      const queued = await send(thread, displaced.runId, { queued: true });
      await peer.retireRunFence(displaced);

      const resumed = await raiseFence(parked.runId, 3);
      const predecessor = { fence: takeoverOf(displaced), consumedIds: [] };
      expect(await admit(memory, thread, resumed, { predecessor, resume: true })).toEqual({ acquired: true });
      expect(await rowsOf(thread)).toEqual({ [queued.id]: QUEUED, [taken.id]: QUEUED });
      expect(await claim(memory, thread, resumed)).toEqual([]);
    });

    it('changes no row when a resume is refused for another resource or a busy thread', async () => {
      const { thread, resumed, queued } = await afterAnotherTurnEnded();

      const ofAnotherResource = { ...thread, resourceId: 'someone-else' };
      await expect(admit(memory, ofAnotherResource, resumed, { resume: true })).rejects.toThrow(/not found/);

      const other = await startRun(peer, thread);
      expect(await admit(memory, thread, resumed, { resume: true })).toEqual({ acquired: false, holder: other.runId });
      expect(await rowsOf(thread)).toEqual({ [queued.id]: PENDING });
    });

    it('gives a resume that still holds the thread what was sent to it and leaves queued input queued', async () => {
      const thread = await newThread();
      const parked = await startRun(memory, thread);
      await memory.retireRunFence(parked);
      const sent = await send(thread, parked.runId);
      const queued = await send(thread, parked.runId, { queued: true });

      const resumed = await raiseFence(parked.runId, 2);
      expect(await admit(memory, thread, resumed, { resume: true })).toEqual({ acquired: true });
      expect(ids(await claim(memory, thread, resumed))).toEqual([sent.id]);
      expect(await rowsOf(thread)).toEqual({ [sent.id]: TAKEN, [queued.id]: QUEUED });

      await close(memory, thread, resumed, [sent.id]);
      expect(await rowsOf(thread)).toEqual({ [queued.id]: PENDING });
    });
  });

  // A process starts the thread's next run with a stored row as its input, holding its own copy of it. Admission
  // takes the row in the same step, so no other run and no cancel can also have it.
  describe('Signal run admission with inputIds', () => {
    /** A run ended: it consumed one row, another was cancelled, and `kept` is pending for the next run. */
    async function afterRunEnded() {
      const thread = await newThread();
      const ended = await startRun(memory, thread);
      const consumed = await send(thread, ended.runId);
      await claim(memory, thread, ended);
      const cancelled = await send(thread, ended.runId, { queued: true });
      const kept = await send(thread, ended.runId, { queued: true });

      expect(await cancel(thread, [cancelled.id])).toEqual([cancelled.id]);
      await close(memory, thread, ended, [consumed.id]);
      expect(await rowsOf(thread)).toEqual({ [kept.id]: PENDING });

      return { thread, consumed, cancelled, kept };
    }

    it('takes the input at admission, so a later cancel finds nothing and the run settles it', async () => {
      const { thread, kept } = await afterRunEnded();

      // The id is given twice and counts once.
      const run = await startRun(memory, thread, { inputIds: [kept.id, kept.id] });
      expect(await rowsOf(thread)).toEqual({ [kept.id]: TAKEN });
      expect(await cancel(thread, [kept.id])).toEqual([]);

      expect(await claim(memory, thread, run, [kept.id])).toEqual([]);
      await close(memory, thread, run, [kept.id]);
      expect(await rowsOf(thread)).toEqual({});
    });

    it('refuses and changes nothing when an input is missing, cancelled, consumed or on another thread', async () => {
      const { thread, consumed, cancelled, kept } = await afterRunEnded();
      const otherThread = await newThread();
      const otherRun = await startRun(memory, otherThread);
      const elsewhere = await send(otherThread, otherRun.runId);

      const run = await raiseFence();
      for (const inputIds of [
        [`missing-${randomUUID()}`],
        [cancelled.id],
        [consumed.id],
        [elsewhere.id],
        [kept.id, cancelled.id],
      ]) {
        expect(await admit(peer, thread, run, { inputIds })).toEqual({
          acquired: false,
          holder: null,
          inputGone: true,
        });
        expect(await signalRunOf(thread)).toBeNull();
        expect(await rowsOf(thread)).toEqual({ [kept.id]: PENDING });
      }

      expect(await rowsOf(otherThread)).toEqual({ [elsewhere.id]: PENDING });
      expect(await admit(peer, thread, run, { inputIds: [kept.id] })).toEqual({ acquired: true });
    });

    // Admitted once the first run is gone, the follow-up must not answer its outdated copy of the row.
    it('refuses a follow-up whose input a run admitted before it took and answered', async () => {
      const { thread, kept } = await afterRunEnded();
      const first = await startRun(peer, thread);
      expect(ids(await claim(peer, thread, first))).toEqual([kept.id]);

      const followUp = await raiseFence();
      expect(await admit(memory, thread, followUp, { inputIds: [kept.id] })).toEqual({
        acquired: false,
        holder: first.runId,
      });

      await close(peer, thread, first, [kept.id]);
      expect(await admit(memory, thread, followUp, { inputIds: [kept.id] })).toEqual({
        acquired: false,
        holder: null,
        inputGone: true,
      });
      expect(await signalRunOf(thread)).toBeNull();
      expect(await rowsOf(thread)).toEqual({});
    });

    it('lets exactly one of an admission and a concurrent cancel of its input win', async () => {
      for (let iteration = 0; iteration < iterations; iteration++) {
        const { thread, kept } = await afterRunEnded();
        const run = await raiseFence();

        const [result, cancelledIds] = await Promise.all([
          admit(memory, thread, run, { inputIds: [kept.id] }),
          cancel(thread, [kept.id]),
        ]);

        if (result.acquired) {
          expect(cancelledIds).toEqual([]);
          expect(await rowsOf(thread)).toEqual({ [kept.id]: TAKEN });
          expect(await signalRunOf(thread)).toBe(run.runId);
        } else {
          expect(result).toEqual({ acquired: false, holder: null, inputGone: true });
          expect(cancelledIds).toEqual([kept.id]);
          expect(await rowsOf(thread)).toEqual({});
          expect(await signalRunOf(thread)).toBeNull();
        }
      }
    });

    it('admits exactly one of two simultaneous starts with the same input', async () => {
      for (let iteration = 0; iteration < iterations; iteration++) {
        const { thread, kept } = await afterRunEnded();
        const a = await raiseFence();
        const b = await raiseFence();

        const results = await Promise.all([
          admit(memory, thread, a, { inputIds: [kept.id] }),
          admit(peer, thread, b, { inputIds: [kept.id] }),
        ]);

        expect(results.filter(result => result.acquired)).toHaveLength(1);
        expect(await rowsOf(thread)).toEqual({ [kept.id]: TAKEN });
      }
    });

    it.each([{ consumed: false }, { consumed: true }])(
      'settles the input of a run that stopped without closing (consumed: $consumed)',
      async ({ consumed }) => {
        const { thread, kept } = await afterRunEnded();
        const stopped = await startRun(memory, thread, { inputIds: [kept.id] });

        const consumedIds = consumed ? [kept.id] : [];
        const next = await startRun(peer, thread, { predecessor: { fence: takeoverOf(stopped), consumedIds } });

        expect(await rowsOf(thread)).toEqual(consumed ? {} : { [kept.id]: PENDING });
        expect(ids(await claim(peer, thread, next))).toEqual(consumed ? [] : [kept.id]);
      },
    );

    it('answers a retry of a committed admission as admitted, though its input is no longer pending', async () => {
      const { thread, kept } = await afterRunEnded();
      const run = await startRun(memory, thread, { inputIds: [kept.id] });

      expect(await admit(peer, thread, run, { inputIds: [kept.id] })).toEqual({ acquired: true });
      expect(await rowsOf(thread)).toEqual({ [kept.id]: TAKEN });
    });

    it('answers a busy thread with its holder and checks the input once the thread is free', async () => {
      const { thread, cancelled } = await afterRunEnded();
      const holder = await startRun(peer, thread);
      const run = await raiseFence();
      expect(await admit(memory, thread, run, { inputIds: [cancelled.id] })).toEqual({
        acquired: false,
        holder: holder.runId,
      });

      await close(peer, thread, holder);
      expect(await admit(memory, thread, run, { inputIds: [cancelled.id] })).toEqual({
        acquired: false,
        holder: null,
        inputGone: true,
      });
    });

    it("checks the input after the predecessor's settlement and rolls the whole step back when it is gone", async () => {
      const thread = await newThread();
      const parked = await startRun(peer, thread);
      const consumed = await send(thread, parked.runId);
      const unconsumed = await send(thread, parked.runId);
      await claim(peer, thread, parked);
      const queued = await send(thread, parked.runId, { queued: true });
      await peer.retireRunFence(parked);

      const rowsBefore = { [consumed.id]: TAKEN, [unconsumed.id]: TAKEN, [queued.id]: QUEUED };
      expect(await rowsOf(thread)).toEqual(rowsBefore);

      const run = await raiseFence();
      const predecessor = { fence: takeoverOf(parked), consumedIds: [consumed.id] };
      for (const inputIds of [[consumed.id], [unconsumed.id, `missing-${randomUUID()}`]]) {
        expect(await admit(memory, thread, run, { predecessor, inputIds })).toEqual({
          acquired: false,
          holder: parked.runId,
          inputGone: true,
        });
        expect(await rowsOf(thread)).toEqual(rowsBefore);
        expect(await signalRunOf(thread)).toBe(parked.runId);
        expect(await inspect.fenceGeneration(parked.runId)).toBe(1);
      }

      const inputIds = [unconsumed.id, queued.id];
      expect(await admit(memory, thread, run, { predecessor, inputIds })).toEqual({ acquired: true });
      expect(await signalRunOf(thread)).toBe(run.runId);
      expect(await inspect.fenceGeneration(parked.runId)).toBe(2);
      expect(await rowsOf(thread)).toEqual({ [unconsumed.id]: TAKEN, [queued.id]: TAKEN });
    });

    it('takes the input of a resume and holds the other pending rows', async () => {
      const { thread, kept } = await afterRunEnded();
      const other = newSignal(thread);
      expect(await memory.enqueuePendingSignal({ message: other })).toBe('accepted');

      await startRun(memory, thread, { resume: true, inputIds: [kept.id] });
      expect(await rowsOf(thread)).toEqual({ [kept.id]: TAKEN, [other.id]: QUEUED });
    });
  });
}
