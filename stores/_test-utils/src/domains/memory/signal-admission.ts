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
   * A second storage instance on the same database, standing in for another process. Calls that
   * race, and calls whose answer must reflect the other instance's writes, go through it. Rejections
   * are only asserted on `storage`, so a peer served from a child process may pass errors as text.
   */
  peerStorage: MastraStorage;
  /** Raw reads of what the public methods do not show, made on the same database. */
  inspect: {
    /**
     * The thread's signal rows by id, mapped to their stored thread id with the thread's own id
     * replaced by `T` (for example `mastra-queue:pending:T`). Messages saved under the thread are
     * not signal rows.
     */
    signalRows(threadId: string): Promise<Record<string, string>>;
    /** The generation of the run's memory fence, or `undefined` when it has none. */
    fenceGeneration(runId: string): Promise<number | undefined>;
  };
  /** How often each race repeats. */
  iterations?: number;
}

const conflict = { id: RUN_FENCE_CONFLICT_ERROR_ID };
const newRun = () => `run-${randomUUID()}`;
const ids = (messages: MastraDBMessage[]) => messages.map(message => message.id);

// Signals are claimed in createdAt order, so each one gets its own millisecond.
let clock = Date.now() - 600_000;

async function memoryOf(storage: MastraStorage): Promise<MemoryStorage> {
  await storage.init();
  const store = await storage.getStore('memory');
  if (!store) throw new Error(`${storage.constructor.name} does not provide the memory domain`);
  return store;
}

/**
 * Conformance tests for signal run admission: `tryAdmitSignalRun` and the claim and close that carry a
 * run's memory fence. A run's fence is raised as a run claim does it, and retired when its execution
 * settles (for example when it parks on an approval). Every store that implements `tryAdmitSignalRun`
 * must pass them; the caller runs them only for such a store.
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

  /** A claim of `runId`, raised in memory as a run claim does. */
  async function claimed(runId: string, generation: number, ownerId = `owner-${randomUUID()}`): Promise<RunFence> {
    const fence = { runId, generation, ownerId };
    expect(await memory.raiseRunFence(fence)).toBe(true);
    return fence;
  }

  type AdmitOptions = {
    predecessor?: { fence: RunFence; consumedIds: string[] };
    resume?: boolean;
    inputIds?: string[];
  };
  const admit = (store: MemoryStorage, thread: StorageThreadType, fence: RunFence, options: AdmitOptions = {}) =>
    store.tryAdmitSignalRun!({ threadId: thread.id, resourceId: thread.resourceId, fence, ...options });
  const claim = (store: MemoryStorage, thread: StorageThreadType, fence: RunFence, consumedIds: string[] = []) =>
    store.claimPendingSignals({ threadId: thread.id, runId: fence.runId, consumedIds, fence });
  const close = (store: MemoryStorage, thread: StorageThreadType, fence: RunFence, consumedIds: string[] = []) =>
    store.closeSignalRun({ threadId: thread.id, runId: fence.runId, consumedIds, fence });
  const cancel = (thread: StorageThreadType, cancelIds: string[]) =>
    peer.cancelPendingSignals({ threadId: thread.id, ids: cancelIds });
  const rowsOf = (thread: StorageThreadType) => inspect.signalRows(thread.id);

  async function send(thread: StorageThreadType, toRunId: string, queued = false): Promise<MastraDBMessage> {
    const message = createSignal({ type: 'user', contents: 'a signal', createdAt: new Date(++clock) }).toDBMessage({
      threadId: thread.id,
      resourceId: thread.resourceId,
    });
    expect(await memory.enqueuePendingSignal({ message, toRunId, ...(queued && { queued }) })).toBe('accepted');
    return message;
  }

  describe('Signal run admission', () => {
    it('admits exactly one of two simultaneous starts, and the other learns the winner', async () => {
      for (let iteration = 0; iteration < iterations; iteration++) {
        const thread = await newThread();
        const a = await claimed(newRun(), 1);
        const b = await claimed(newRun(), 1);
        const [ra, rb] = await Promise.all([admit(memory, thread, a), admit(peer, thread, b)]);
        const winner = ra.acquired ? a : b;
        expect([ra.acquired, rb.acquired].filter(Boolean)).toHaveLength(1);
        expect(ra.acquired ? rb : ra).toEqual({ acquired: false, holder: winner.runId });
        expect(await memory.getSignalRun({ threadId: thread.id })).toBe(winner.runId);
        expect(await admit(memory, thread, winner)).toEqual({ acquired: true });
      }
    });

    // A holds the thread and consumed s. At once: A closes, B takes A over, C starts without a predecessor, and
    // signals are sent to A. At most one of B and C wins, nothing waits forever, and every signal accepted for A
    // reaches the thread's next run exactly once, while s, which A consumed, reaches no run.
    it('settles a takeover racing the old run close, a rival start and sends to the old run', async () => {
      for (let iteration = 0; iteration < iterations; iteration++) {
        const thread = await newThread();
        const a = await claimed(newRun(), 1);
        expect(await admit(memory, thread, a)).toEqual({ acquired: true });
        const s = await send(thread, a.runId);
        expect(ids(await claim(memory, thread, a))).toEqual([s.id]);
        const b = await claimed(newRun(), 1);
        const c = await claimed(newRun(), 1);
        const takeover = { runId: a.runId, generation: 2, ownerId: `takeover-${randomUUID()}` };
        const signals = [0, 1, 2].map(index =>
          createSignal({ type: 'user', contents: `signal ${index}`, createdAt: new Date(++clock) }).toDBMessage({
            threadId: thread.id,
            resourceId: thread.resourceId,
          }),
        );
        const [closed, rb, rc, ...sent] = await Promise.allSettled([
          close(memory, thread, a, [s.id]),
          admit(peer, thread, b, { predecessor: { fence: takeover, consumedIds: [s.id] } }),
          admit(memory, thread, c),
          ...signals.map((message, index) =>
            (index % 2 ? memory : peer).enqueuePendingSignal({ message, toRunId: a.runId }),
          ),
        ]);
        // A's close loses only to the takeover, which raised A's fence.
        if (closed.status === 'rejected') expect(closed.reason).toMatchObject(conflict);
        expect(rb.status).toBe('fulfilled');
        expect(rc.status).toBe('fulfilled');
        const results = [rb, rc].map(result => (result as PromiseFulfilledResult<{ acquired: boolean }>).value);
        const winners = [b, c].filter((_, index) => results[index]!.acquired);
        expect(winners.length).toBeLessThanOrEqual(1);

        let next = winners[0];
        if (!next) {
          next = await claimed(newRun(), 1);
          expect(await admit(peer, thread, next)).toEqual({ acquired: true });
        }
        const accepted = signals
          .filter((_, index) => {
            const result = sent[index]!;
            return result.status === 'fulfilled' && result.value === 'accepted';
          })
          .map(message => message.id);
        const delivered = ids(await claim(peer, thread, next));
        expect([...delivered].sort()).toEqual([...accepted].sort());
        expect(await claim(peer, thread, next, delivered)).toEqual([]);
        await close(peer, thread, next, delivered);
        expect(await rowsOf(thread)).toEqual({});
      }
    });

    it('rejects a superseded, settled or unknown claim, and a missing thread or another resource', async () => {
      const thread = await newThread();
      const runId = newRun();
      const old = await claimed(runId, 1);
      await claimed(runId, 2);
      await expect(admit(memory, thread, old)).rejects.toMatchObject(conflict);
      const settled = await claimed(newRun(), 1);
      await memory.retireRunFence(settled);
      await expect(admit(memory, thread, settled)).rejects.toMatchObject(conflict);
      await expect(admit(memory, thread, { runId: newRun(), generation: 1, ownerId: 'x' })).rejects.toMatchObject(
        conflict,
      );
      const fresh = await claimed(newRun(), 1);
      await expect(
        memory.tryAdmitSignalRun!({ threadId: thread.id, resourceId: 'someone-else', fence: fresh }),
      ).rejects.toThrow(/not found/);
      await expect(
        memory.tryAdmitSignalRun!({ threadId: `missing-${randomUUID()}`, resourceId: thread.resourceId, fence: fresh }),
      ).rejects.toThrow(/not found/);
      expect(await memory.getSignalRun({ threadId: thread.id })).toBeNull();
    });

    // A run parked on an approval holds its thread; the thread then moves to another resource. Approving the run
    // re-admits it with the resource it started under, which is admitted; any other run still needs the new one.
    it('admits the run that already holds a thread moved to another resource, and only that run', async () => {
      const thread = await newThread();
      const startedUnder = thread.resourceId;
      const moved = `moved-${randomUUID()}`;
      const a = await claimed(newRun(), 1);
      expect(await admit(memory, thread, a)).toEqual({ acquired: true });
      await peer.updateThreadResourceId({ threadId: thread.id, resourceId: moved });
      expect((await memory.getThreadById({ threadId: thread.id }))?.resourceId).toBe(moved);
      const admitUnder = (resourceId: string, fence: RunFence) =>
        memory.tryAdmitSignalRun!({ threadId: thread.id, resourceId, fence, resume: true });
      const resumed = await claimed(a.runId, 2);
      expect(await admitUnder(startedUnder, resumed)).toEqual({ acquired: true });
      const other = await claimed(newRun(), 1);
      await expect(admitUnder(startedUnder, other)).rejects.toThrow(/not found/);
      expect(await admitUnder(moved, other)).toEqual({ acquired: false, holder: a.runId });
      expect(await memory.getSignalRun({ threadId: thread.id })).toBe(a.runId);
    });

    it('refuses a late admission of an execution that settled while another run came and went', async () => {
      const thread = await newThread();
      const a = await claimed(newRun(), 1);
      expect(await admit(memory, thread, a)).toEqual({ acquired: true });
      await close(memory, thread, a);
      await memory.retireRunFence(a);
      const b = await claimed(newRun(), 1);
      expect(await admit(peer, thread, b)).toEqual({ acquired: true });
      await close(peer, thread, b);
      await expect(admit(memory, thread, a)).rejects.toMatchObject(conflict);
      expect(await memory.getSignalRun({ threadId: thread.id })).toBeNull();
    });

    // A parked on an approval after consuming s and taking u, neither saved as a message. Without the
    // settlement B would receive s again, and a later close of A would delete s while B holds it.
    it('displaces a parked run by settling its taken rows in the same step, then refuses its late writes', async () => {
      const thread = await newThread();
      const a = await claimed(newRun(), 1);
      expect(await admit(memory, thread, a)).toEqual({ acquired: true });
      const s = await send(thread, a.runId);
      const u = await send(thread, a.runId);
      expect(ids(await claim(memory, thread, a))).toEqual([s.id, u.id]);
      await memory.retireRunFence(a);

      const b = await claimed(newRun(), 1);
      const takeover = { runId: a.runId, generation: 2, ownerId: 'takeover' };
      expect(await admit(peer, thread, b, { predecessor: { fence: takeover, consumedIds: [s.id] } })).toEqual({
        acquired: true,
      });
      expect(await peer.getSignalRun({ threadId: thread.id })).toBe(b.runId);
      expect(ids(await claim(peer, thread, b))).toEqual([u.id]);

      await expect(close(memory, thread, a, [s.id, u.id])).rejects.toMatchObject(conflict);
      await expect(claim(memory, thread, a)).rejects.toMatchObject(conflict);
      // A current claim of A that is no longer the signal run: its close deletes nothing B holds, and it
      // cannot take the thread back while B holds it.
      const again = await claimed(a.runId, 3);
      await close(memory, thread, again, [u.id]);
      expect(await rowsOf(thread)).toEqual({ [u.id]: 'mastra-queue:taken:T' });
      expect(await admit(memory, thread, again)).toEqual({ acquired: false, holder: b.runId });
    });

    it('changes nothing when the predecessor moved on or a newer claim raised its fence', async () => {
      const thread = await newThread();
      const a = await claimed(newRun(), 5);
      expect(await admit(memory, thread, a)).toEqual({ acquired: true });
      const s = await send(thread, a.runId);
      await claim(memory, thread, a);
      const b = await claimed(newRun(), 1);

      const stale = { runId: a.runId, generation: 4, ownerId: 'stale-takeover' };
      expect(await admit(peer, thread, b, { predecessor: { fence: stale, consumedIds: [s.id] } })).toEqual({
        acquired: false,
        holder: a.runId,
      });
      const other = newRun();
      const wrong = { runId: other, generation: 1, ownerId: 'x' };
      expect(await admit(peer, thread, b, { predecessor: { fence: wrong, consumedIds: [] } })).toEqual({
        acquired: false,
        holder: a.runId,
      });
      expect(await inspect.fenceGeneration(a.runId)).toBe(5);
      expect(await inspect.fenceGeneration(other)).toBeUndefined();
      expect(await rowsOf(thread)).toEqual({ [s.id]: 'mastra-queue:taken:T' });

      await close(memory, thread, a, [s.id]);
      const late = { runId: a.runId, generation: 6, ownerId: 't' };
      expect(await admit(peer, thread, b, { predecessor: { fence: late, consumedIds: [] } })).toEqual({
        acquired: false,
        holder: null,
      });
      expect(await inspect.fenceGeneration(a.runId)).toBe(5);
    });

    it('answers a retry of a committed admission as admitted, with or without the predecessor', async () => {
      const thread = await newThread();
      const a = await claimed(newRun(), 1);
      expect(await admit(memory, thread, a)).toEqual({ acquired: true });
      await memory.retireRunFence(a);
      const b = await claimed(newRun(), 1);
      const takeover = { runId: a.runId, generation: 2, ownerId: 'takeover' };
      expect(await admit(peer, thread, b, { predecessor: { fence: takeover, consumedIds: [] } })).toEqual({
        acquired: true,
      });
      expect(await admit(peer, thread, b, { predecessor: { fence: takeover, consumedIds: [] } })).toEqual({
        acquired: true,
      });
      expect(await admit(peer, thread, b)).toEqual({ acquired: true });
      expect(await memory.getSignalRun({ threadId: thread.id })).toBe(b.runId);
    });

    it('refuses a superseded execution of the same run at claim and close', async () => {
      const thread = await newThread();
      const runId = newRun();
      const first = await claimed(runId, 1);
      expect(await admit(memory, thread, first)).toEqual({ acquired: true });
      const s = await send(thread, runId);
      await claim(memory, thread, first);
      const recovered = await claimed(runId, 2);
      await expect(close(memory, thread, first, [s.id])).rejects.toMatchObject(conflict);
      expect(await memory.getSignalRun({ threadId: thread.id })).toBe(runId);
      expect(ids(await claim(peer, thread, recovered))).toEqual([s.id]);
      await expect(claim(memory, thread, { ...recovered, runId: newRun() })).rejects.toMatchObject(conflict);
      // A fence is checked against the run it is given for: one of another run is refused.
      await expect(
        memory.claimPendingSignals({
          threadId: thread.id,
          runId,
          consumedIds: [],
          fence: { ...recovered, runId: newRun() },
        }),
      ).rejects.toMatchObject(conflict);
    });
  });

  // Q is sent with `queued` ("answer after the current turn") while B holds the thread, and A, parked on an
  // approval, is resumed. Q was never sent to A, so A's continuation must not answer it.
  describe('Signal run admission with resume', () => {
    /** A admitted and parked; B displaced it; Q queued behind B; B closed, so Q is pending for the next run. */
    async function afterAnotherTurnEnded() {
      const thread = await newThread();
      const a = await claimed(newRun(), 1);
      expect(await admit(memory, thread, a)).toEqual({ acquired: true });
      await memory.retireRunFence(a);
      const b = await claimed(newRun(), 1);
      const takeover = { runId: a.runId, generation: 2, ownerId: 'takeover' };
      expect(await admit(peer, thread, b, { predecessor: { fence: takeover, consumedIds: [] } })).toEqual({
        acquired: true,
      });
      const q = await send(thread, b.runId, true);
      await close(peer, thread, b);
      expect(await rowsOf(thread)).toEqual({ [q.id]: 'mastra-queue:pending:T' });
      const resumed = await claimed(a.runId, 3);
      return { thread, resumed, q };
    }

    it('keeps pending input out of a resume admitted from no signal run, then leaves it to the next run', async () => {
      const { thread, resumed, q } = await afterAnotherTurnEnded();
      expect(await admit(memory, thread, resumed, { resume: true })).toEqual({ acquired: true });
      expect(await rowsOf(thread)).toEqual({ [q.id]: 'mastra-queue:queued:T' });
      expect(await claim(memory, thread, resumed)).toEqual([]);
      // A send to the resumed run while it runs is still delivered to it.
      const late = await send(thread, resumed.runId);
      expect(ids(await claim(memory, thread, resumed))).toEqual([late.id]);
      await close(memory, thread, resumed, [late.id]);
      expect(await rowsOf(thread)).toEqual({ [q.id]: 'mastra-queue:pending:T' });
      expect(await memory.getSignalRun({ threadId: thread.id })).toBeNull();
    });

    it('lets a start admitted from no signal run take the pending input', async () => {
      const { thread, q } = await afterAnotherTurnEnded();
      const next = await claimed(newRun(), 1);
      expect(await admit(memory, thread, next)).toEqual({ acquired: true });
      expect(ids(await claim(memory, thread, next))).toEqual([q.id]);
    });

    // B parked too, with Q queued behind it and u taken but not consumed. The resume of A retires B: B's
    // settlement returns Q and u to pending, as B's own close would, and the resume holds both back.
    it("keeps a displaced run's returned and queued input out of the resume", async () => {
      const thread = await newThread();
      const a = await claimed(newRun(), 1);
      expect(await admit(memory, thread, a)).toEqual({ acquired: true });
      await memory.retireRunFence(a);
      const b = await claimed(newRun(), 1);
      const displaced = { runId: a.runId, generation: 2, ownerId: 'b' };
      expect(await admit(peer, thread, b, { predecessor: { fence: displaced, consumedIds: [] } })).toEqual({
        acquired: true,
      });
      const u = await send(thread, b.runId);
      expect(ids(await claim(peer, thread, b))).toEqual([u.id]);
      const q = await send(thread, b.runId, true);
      await peer.retireRunFence(b);
      const resumed = await claimed(a.runId, 3);
      const takeover = { runId: b.runId, generation: 2, ownerId: 'a' };
      expect(
        await admit(memory, thread, resumed, { predecessor: { fence: takeover, consumedIds: [] }, resume: true }),
      ).toEqual({ acquired: true });
      expect(await rowsOf(thread)).toEqual({ [q.id]: 'mastra-queue:queued:T', [u.id]: 'mastra-queue:queued:T' });
      expect(await claim(memory, thread, resumed)).toEqual([]);
    });

    it('changes no row when a resume is refused for another resource or a busy thread', async () => {
      const { thread, resumed, q } = await afterAnotherTurnEnded();
      await expect(
        memory.tryAdmitSignalRun!({ threadId: thread.id, resourceId: 'someone-else', fence: resumed, resume: true }),
      ).rejects.toThrow(/not found/);
      const other = await claimed(newRun(), 1);
      expect(await admit(peer, thread, other)).toEqual({ acquired: true });
      expect(await admit(memory, thread, resumed, { resume: true })).toEqual({ acquired: false, holder: other.runId });
      expect(await rowsOf(thread)).toEqual({ [q.id]: 'mastra-queue:pending:T' });
    });

    it('gives a resume that still holds the thread what was sent to it and leaves queued input queued', async () => {
      const thread = await newThread();
      const a = await claimed(newRun(), 1);
      expect(await admit(memory, thread, a)).toEqual({ acquired: true });
      await memory.retireRunFence(a);
      const delivered = await send(thread, a.runId);
      const q = await send(thread, a.runId, true);
      const resumed = await claimed(a.runId, 2);
      expect(await admit(memory, thread, resumed, { resume: true })).toEqual({ acquired: true });
      expect(ids(await claim(memory, thread, resumed))).toEqual([delivered.id]);
      expect(await rowsOf(thread)).toEqual({
        [delivered.id]: 'mastra-queue:taken:T',
        [q.id]: 'mastra-queue:queued:T',
      });
      await close(memory, thread, resumed, [delivered.id]);
      expect(await rowsOf(thread)).toEqual({ [q.id]: 'mastra-queue:pending:T' });
    });
  });

  // A run that ended leaves a stored row K, and a process starts the next run F with K as its input while
  // holding its own copy. The admission takes K in the same step, so exactly one of F and a cancel of K wins.
  describe('Signal run admission with inputIds', () => {
    /** H ran and ended: it consumed `consumed`, `cancelled` was cancelled, `kept` is pending for the next run. */
    async function afterRunEnded() {
      const thread = await newThread();
      const h = await claimed(newRun(), 1);
      expect(await admit(memory, thread, h)).toEqual({ acquired: true });
      const consumed = await send(thread, h.runId);
      await claim(memory, thread, h);
      const cancelled = await send(thread, h.runId, true);
      const kept = await send(thread, h.runId, true);
      expect(await cancel(thread, [cancelled.id])).toEqual([cancelled.id]);
      await close(memory, thread, h, [consumed.id]);
      expect(await rowsOf(thread)).toEqual({ [kept.id]: 'mastra-queue:pending:T' });
      return { thread, consumed, cancelled, kept };
    }

    it('takes the input at admission, so a later cancel finds nothing and the run settles it', async () => {
      const { thread, kept } = await afterRunEnded();
      const f = await claimed(newRun(), 1);
      expect(await admit(memory, thread, f, { inputIds: [kept.id, kept.id] })).toEqual({ acquired: true });
      expect(await rowsOf(thread)).toEqual({ [kept.id]: 'mastra-queue:taken:T' });
      expect(await cancel(thread, [kept.id])).toEqual([]);
      // The run lists its input as consumed, so its claim does not deliver it again, and its close deletes it.
      expect(await claim(memory, thread, f, [kept.id])).toEqual([]);
      await close(memory, thread, f, [kept.id]);
      expect(await rowsOf(thread)).toEqual({});
    });

    it('refuses and changes nothing when an input is missing, cancelled, consumed or on another thread', async () => {
      const { thread, consumed, cancelled, kept } = await afterRunEnded();
      const other = await newThread();
      const h = await claimed(newRun(), 1);
      expect(await admit(memory, other, h)).toEqual({ acquired: true });
      const elsewhere = await send(other, h.runId);
      const f = await claimed(newRun(), 1);
      for (const inputIds of [
        [`missing-${randomUUID()}`],
        [cancelled.id],
        [consumed.id],
        [elsewhere.id],
        [kept.id, cancelled.id],
      ]) {
        expect(await admit(peer, thread, f, { inputIds })).toEqual({ acquired: false, holder: null, inputGone: true });
        expect(await memory.getSignalRun({ threadId: thread.id })).toBeNull();
        expect(await rowsOf(thread)).toEqual({ [kept.id]: 'mastra-queue:pending:T' });
      }
      expect(await rowsOf(other)).toEqual({ [elsewhere.id]: 'mastra-queue:pending:T' });
      expect(await admit(peer, thread, f, { inputIds: [kept.id] })).toEqual({ acquired: true });
    });

    // F picked K as its input; a direct run C from another process got the thread first, took K and answered it.
    // F, admitted once C is gone, must not answer its stale copy of K.
    it('refuses a follow-up whose input a run admitted before it took and answered', async () => {
      const { thread, kept } = await afterRunEnded();
      const c = await claimed(newRun(), 1);
      expect(await admit(peer, thread, c)).toEqual({ acquired: true });
      expect(ids(await claim(peer, thread, c))).toEqual([kept.id]);
      const f = await claimed(newRun(), 1);
      expect(await admit(memory, thread, f, { inputIds: [kept.id] })).toEqual({ acquired: false, holder: c.runId });
      await close(peer, thread, c, [kept.id]);
      expect(await admit(memory, thread, f, { inputIds: [kept.id] })).toEqual({
        acquired: false,
        holder: null,
        inputGone: true,
      });
      expect(await memory.getSignalRun({ threadId: thread.id })).toBeNull();
      expect(await rowsOf(thread)).toEqual({});
    });

    // Whichever commits first wins: the admission takes K and the cancel finds nothing, or the cancel
    // deletes K and the admission refuses with nothing changed. Never both, never neither.
    it('lets exactly one of an admission and a concurrent cancel of its input win', async () => {
      for (let iteration = 0; iteration < iterations; iteration++) {
        const { thread, kept } = await afterRunEnded();
        const f = await claimed(newRun(), 1);
        const [admitted, cancelledIds] = await Promise.all([
          admit(memory, thread, f, { inputIds: [kept.id] }),
          cancel(thread, [kept.id]),
        ]);
        if (admitted.acquired) {
          expect(cancelledIds).toEqual([]);
          expect(await rowsOf(thread)).toEqual({ [kept.id]: 'mastra-queue:taken:T' });
          expect(await memory.getSignalRun({ threadId: thread.id })).toBe(f.runId);
        } else {
          expect(admitted).toEqual({ acquired: false, holder: null, inputGone: true });
          expect(cancelledIds).toEqual([kept.id]);
          expect(await rowsOf(thread)).toEqual({});
          expect(await memory.getSignalRun({ threadId: thread.id })).toBeNull();
        }
      }
    });

    // Two starts with the same stored input: at most one is admitted and takes it.
    it('admits at most one of two simultaneous starts with the same input', async () => {
      for (let iteration = 0; iteration < iterations; iteration++) {
        const { thread, kept } = await afterRunEnded();
        const a = await claimed(newRun(), 1);
        const b = await claimed(newRun(), 1);
        const results = await Promise.all([
          admit(memory, thread, a, { inputIds: [kept.id] }),
          admit(peer, thread, b, { inputIds: [kept.id] }),
        ]);
        expect(results.filter(result => result.acquired)).toHaveLength(1);
        expect(await rowsOf(thread)).toEqual({ [kept.id]: 'mastra-queue:taken:T' });
      }
    });

    // F took K and stopped without closing (a crash or a park). Like any taken row, K goes back to pending
    // when F's successor settles it unconsumed, and is deleted when F had consumed it.
    it.each([
      { consumedByF: false, left: 'mastra-queue:pending:T' },
      { consumedByF: true, left: undefined },
    ])('settles the input of a run that stopped without closing (consumed: $consumedByF)', async input => {
      const { thread, kept } = await afterRunEnded();
      const f = await claimed(newRun(), 1);
      expect(await admit(memory, thread, f, { inputIds: [kept.id] })).toEqual({ acquired: true });
      const g = await claimed(newRun(), 1);
      const takeover = { runId: f.runId, generation: 2, ownerId: 'takeover' };
      const consumedIds = input.consumedByF ? [kept.id] : [];
      expect(await admit(peer, thread, g, { predecessor: { fence: takeover, consumedIds } })).toEqual({
        acquired: true,
      });
      expect(await rowsOf(thread)).toEqual(input.left ? { [kept.id]: input.left } : {});
      expect(ids(await claim(peer, thread, g))).toEqual(input.left ? [kept.id] : []);
    });

    it('answers a retry of a committed admission as admitted, though its input is no longer pending', async () => {
      const { thread, kept } = await afterRunEnded();
      const f = await claimed(newRun(), 1);
      expect(await admit(memory, thread, f, { inputIds: [kept.id] })).toEqual({ acquired: true });
      expect(await admit(peer, thread, f, { inputIds: [kept.id] })).toEqual({ acquired: true });
      expect(await rowsOf(thread)).toEqual({ [kept.id]: 'mastra-queue:taken:T' });
    });

    it('answers a busy thread with its holder and checks the input once the thread is free', async () => {
      const { thread, cancelled } = await afterRunEnded();
      const h = await claimed(newRun(), 1);
      expect(await admit(peer, thread, h)).toEqual({ acquired: true });
      const f = await claimed(newRun(), 1);
      expect(await admit(memory, thread, f, { inputIds: [cancelled.id] })).toEqual({
        acquired: false,
        holder: h.runId,
      });
      await close(peer, thread, h);
      expect(await admit(memory, thread, f, { inputIds: [cancelled.id] })).toEqual({
        acquired: false,
        holder: null,
        inputGone: true,
      });
    });

    // B parked after taking s (consumed) and u (not), with Q queued behind it. F retires B with input checked
    // after B's settlement, which deletes s and returns u and Q to pending.
    it("checks the input after the predecessor's settlement and rolls the whole step back when it is gone", async () => {
      const thread = await newThread();
      const b = await claimed(newRun(), 1);
      expect(await admit(peer, thread, b)).toEqual({ acquired: true });
      const s = await send(thread, b.runId);
      const u = await send(thread, b.runId);
      await claim(peer, thread, b);
      const q = await send(thread, b.runId, true);
      await peer.retireRunFence(b);
      const parked = {
        [s.id]: 'mastra-queue:taken:T',
        [u.id]: 'mastra-queue:taken:T',
        [q.id]: 'mastra-queue:queued:T',
      };
      expect(await rowsOf(thread)).toEqual(parked);

      const f = await claimed(newRun(), 1);
      const predecessor = { fence: { runId: b.runId, generation: 2, ownerId: 'takeover' }, consumedIds: [s.id] };
      for (const inputIds of [[s.id], [u.id, `missing-${randomUUID()}`]]) {
        expect(await admit(memory, thread, f, { predecessor, inputIds })).toEqual({
          acquired: false,
          holder: b.runId,
          inputGone: true,
        });
        expect(await rowsOf(thread)).toEqual(parked);
        expect(await memory.getSignalRun({ threadId: thread.id })).toBe(b.runId);
        expect(await inspect.fenceGeneration(b.runId)).toBe(1);
      }

      expect(await admit(memory, thread, f, { predecessor, inputIds: [u.id, q.id] })).toEqual({ acquired: true });
      expect(await memory.getSignalRun({ threadId: thread.id })).toBe(f.runId);
      expect(await inspect.fenceGeneration(b.runId)).toBe(2);
      expect(await rowsOf(thread)).toEqual({ [u.id]: 'mastra-queue:taken:T', [q.id]: 'mastra-queue:taken:T' });
    });

    // A resume holds the thread's pending rows as queued; its own input is taken all the same.
    it('takes the input of a resume and holds the other pending rows', async () => {
      const { thread, kept } = await afterRunEnded();
      const other = createSignal({ type: 'user', contents: 'another', createdAt: new Date(++clock) }).toDBMessage({
        threadId: thread.id,
        resourceId: thread.resourceId,
      });
      expect(await memory.enqueuePendingSignal({ message: other })).toBe('accepted');
      const r = await claimed(newRun(), 1);
      expect(await admit(memory, thread, r, { resume: true, inputIds: [kept.id] })).toEqual({ acquired: true });
      expect(await rowsOf(thread)).toEqual({
        [kept.id]: 'mastra-queue:taken:T',
        [other.id]: 'mastra-queue:queued:T',
      });
    });
  });
}
