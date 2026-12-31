import { randomUUID } from 'node:crypto';
import { createSampleMessageV2, createSampleThread } from '@internal/storage-test-utils';
import { createSignal } from '@mastra/core/agent';
import type { MastraDBMessage, StorageThreadType } from '@mastra/core/memory';
import type { MemoryStorage } from '@mastra/core/storage';
import type { RowDataPacket } from 'mysql2/promise';
import { beforeAll, describe, expect, it } from 'vitest';
import { useStoreDatabase } from '../../test-utils';

// MySQL-specific behavior of pending agent signals. The shared conformance tests run from
// `index.test.ts`; these cover lock order, the case-insensitive id columns and the schema upgrade.

const ITERATIONS = 30;
const RACE_TIMEOUT = 60_000;

const newRun = () => `run-${randomUUID()}`;
const ids = (messages: MastraDBMessage[]) => messages.map(message => message.id);
const sorted = (values: string[]) => [...values].sort();
const reversed = <T>(values: T[]) => [...values].reverse();
const rejected = (results: PromiseSettledResult<unknown>[]) =>
  results.flatMap((result, index) => (result.status === 'rejected' ? [{ index, reason: String(result.reason) }] : []));

/** Runs `calls` at once, starting them in an order that shifts with `iteration`. Results are in the order of `calls`. */
async function startShifted(calls: (() => Promise<unknown>)[], iteration: number) {
  const order = calls.map((_, index) => (index + iteration) % calls.length);
  const settled = await Promise.allSettled(order.map(index => calls[index]!()));
  const results: PromiseSettledResult<unknown>[] = [];
  order.forEach((index, started) => (results[index] = settled[started]!));
  return results;
}

describe('MySQL pending signals across two processes', async () => {
  const { open, pool } = await useStoreDatabase('signals');
  const stores = [open('signals-a'), open('signals-b')];
  let memory: MemoryStorage;
  let peer: MemoryStorage;

  beforeAll(async () => {
    for (const store of stores) await store.init();
    memory = (await stores[0]!.getStore('memory'))!;
    peer = (await stores[1]!.getStore('memory'))!;
  });

  // Signals are claimed in createdAt order, so each one gets its own millisecond.
  let clock = Date.now() - 600_000;
  const newThread = (id: string = randomUUID()) =>
    memory.saveThread({
      thread: { ...(createSampleThread({ date: new Date(Date.now() - 60_000) }) as StorageThreadType), id },
    });
  const signalFor = (thread: StorageThreadType, id?: string) =>
    createSignal({ type: 'user', id, contents: 'a signal', createdAt: new Date(++clock) }).toDBMessage({
      threadId: thread.id,
      resourceId: thread.resourceId,
    });
  const sendMany = async (thread: StorageThreadType, count: number) => {
    const messages = Array.from({ length: count }, () => signalFor(thread));
    for (const message of messages) expect(await memory.enqueuePendingSignal({ message })).toBe('accepted');
    return messages;
  };
  const claim = (thread: StorageThreadType, runId: string, consumedIds: string[] = [], store = memory) =>
    store.claimPendingSignals({ threadId: thread.id, runId, consumedIds });
  const pendingIds = async (thread: StorageThreadType) => ids(await memory.listPendingSignals({ threadId: thread.id }));
  /** The thread's rows and its queues' rows straight from the table: id to stored thread id. */
  const rowsOf = async (thread: StorageThreadType) => {
    const [rows] = await pool.query<RowDataPacket[]>(
      'SELECT id, thread_id FROM mastra_messages WHERE thread_id = ? OR thread_id LIKE ?',
      [thread.id, `mastra-queue:%:${thread.id}`],
    );
    return Object.fromEntries(rows.map(row => [row.id, String(row.thread_id).replace(thread.id, 'T')]));
  };
  const takenIds = async (thread: StorageThreadType) =>
    Object.entries(await rowsOf(thread)).flatMap(([id, state]) => (state === 'mastra-queue:taken:T' ? [id] : []));

  /** A thread whose run claimed four signals, two of them saved as messages, with four more pending. */
  async function threadWithSignals() {
    const thread = await newThread();
    const runId = newRun();
    await memory.setSignalRun({ threadId: thread.id, runId });
    const claimed = await sendMany(thread, 4);
    await claim(thread, runId);
    await memory.saveMessages({ messages: [claimed[1]!, claimed[2]!] });
    const pending = await sendMany(thread, 4);
    return { thread, runId, claimed, pending, all: [...claimed, ...pending] };
  }

  it(
    'leaves no signal claimed by a run whose close races its claims and sends',
    async () => {
      for (let iteration = 0; iteration < ITERATIONS; iteration++) {
        const thread = await newThread();
        const runId = newRun();
        await memory.setSignalRun({ threadId: thread.id, runId });
        const early = ids(await sendMany(thread, 4));
        expect(ids(await claim(thread, runId))).toEqual(early);
        const consumed = early.slice(0, 2);
        const waiting = ids(await sendMany(thread, 3));

        const accepted: string[] = [];
        const sends = Array.from({ length: 6 }, (_, index) => async () => {
          const message = signalFor(thread);
          const answer = await (index % 2 ? memory : peer).enqueuePendingSignal({ message, toRunId: runId });
          expect(['accepted', 'run-closed']).toContain(answer);
          if (answer === 'accepted') accepted.push(message.id);
        });
        const results = await startShifted(
          [
            ...sends,
            () => claim(thread, runId, consumed),
            () => claim(thread, runId, consumed, peer),
            () => peer.closeSignalRun({ threadId: thread.id, runId, consumedIds: consumed }),
          ],
          iteration,
        );

        expect(rejected(results)).toEqual([]);
        expect(await takenIds(thread)).toEqual([]);
        expect(await memory.getSignalRun({ threadId: thread.id })).toBeNull();
        expect(sorted(await pendingIds(thread))).toEqual(sorted([...early.slice(2), ...waiting, ...accepted]));
      }
    },
    RACE_TIMEOUT,
  );

  it.each(['transfer', 'deletion'])(
    'settles every kind of write to the same signals racing a thread %s without a deadlock',
    async last => {
      for (let iteration = 0; iteration < ITERATIONS; iteration++) {
        const { thread, runId, claimed, pending, all } = await threadWithSignals();
        const threadId = thread.id;

        // Overlapping rows, each call naming them in an order other than the lock order.
        const results = await startShifted(
          [
            () => peer.saveMessages({ messages: reversed([claimed[1]!, claimed[2]!, pending[0]!, pending[1]!]) }),
            () => claim(thread, runId),
            () => peer.closeSignalRun({ threadId, runId, consumedIds: [claimed[0]!.id] }),
            () => memory.cancelPendingSignals({ threadId, ids: reversed(ids(all)) }),
            () =>
              peer.updateMessages({
                messages: reversed(all).map(({ id }) => ({ id, content: { metadata: { updated: true } } })),
              }),
            () => memory.deleteMessages(reversed([claimed[3]!.id, pending[1]!.id, pending[2]!.id])),
            () =>
              last === 'transfer'
                ? peer.updateThreadResourceId({ threadId, resourceId: `resource-${randomUUID()}` })
                : peer.deleteThread({ threadId }),
          ],
          iteration,
        );

        const failures = rejected(results);
        if (last === 'transfer') {
          expect(failures).toEqual([]);
          expect(await takenIds(thread)).toEqual([]);
        } else {
          // Only the save may fail, when it finds the thread deleted.
          for (const { index, reason } of failures) {
            expect(index, reason).toBe(0);
            expect(reason).toContain(`Thread ${threadId} not found`);
          }
          expect(await rowsOf(thread)).toEqual({});
        }
        expect(await memory.getSignalRun({ threadId })).toBeNull();
      }
    },
    RACE_TIMEOUT,
  );

  it(
    'settles a thread transfer racing a save that moves its messages to another thread',
    async () => {
      for (let iteration = 0; iteration < ITERATIONS; iteration++) {
        const source = await newThread();
        const target = await newThread();
        const messages = Array.from({ length: 20 }, (_, index) => ({
          ...createSampleMessageV2({
            threadId: source.id,
            resourceId: source.resourceId,
            createdAt: new Date(++clock),
          }),
          id: `${source.id}-${String(index).padStart(2, '0')}`,
        }));
        await memory.saveMessages({ messages });

        const results = await startShifted(
          [
            () => peer.saveMessages({ messages: messages.map(message => ({ ...message, threadId: target.id })) }),
            () => memory.updateThreadResourceId({ threadId: source.id, resourceId: `resource-${randomUUID()}` }),
          ],
          iteration,
        );

        expect(rejected(results)).toEqual([]);
        const moved = await memory.listMessages({ threadId: target.id, perPage: false });
        expect(sorted(ids(moved.messages))).toEqual(sorted(ids(messages)));
      }
    },
    RACE_TIMEOUT,
  );

  // Unrelated queues are neighbors in the thread index, where a gap lock on one blocks sends to others.
  it('sends to many threads at once while their runs claim empty queues', async () => {
    const threads = await Promise.all(Array.from({ length: 50 }, () => newThread()));
    const results = await Promise.allSettled(
      threads.flatMap((thread, index) => {
        const runId = newRun();
        const store = index % 2 ? memory : peer;
        return [
          store.setSignalRun({ threadId: thread.id, runId }).then(() => claim(thread, runId, [], store)),
          memory.enqueuePendingSignal({ message: signalFor(thread) }),
        ];
      }),
    );
    expect(rejected(results)).toEqual([]);
  });

  it("hides a thread's signals from a thread named like its queue in upper case", async () => {
    const thread = await newThread();
    const [signal] = await sendMany(thread, 1);
    const lookalike = await newThread(`MASTRA-QUEUE:PENDING:${thread.id}`);
    const message = createSampleMessageV2({ threadId: lookalike.id, resourceId: lookalike.resourceId });
    await memory.saveMessages({ messages: [message] });

    const listed = await memory.listMessages({
      threadId: lookalike.id,
      include: [{ id: message.id, threadId: lookalike.id, withPreviousMessages: 5, withNextMessages: 5 }],
    });
    expect(ids(listed.messages)).toEqual([message.id]);
    expect(listed.total).toBe(1);
    const clone = await memory.cloneThread({ sourceThreadId: lookalike.id });
    expect(clone.clonedMessages).toHaveLength(1);

    await memory.updateThreadResourceId({ threadId: lookalike.id, resourceId: 'someone-else' });
    await memory.deleteThread({ threadId: lookalike.id });
    expect(await rowsOf(thread)).toEqual({ [signal!.id]: 'mastra-queue:pending:T' });
    expect(await memory.listPendingSignals({ threadId: thread.id })).toMatchObject([{ resourceId: thread.resourceId }]);
  });

  it('keeps messages of threads named like a queue in upper case out of its signals', async () => {
    const thread = await newThread();
    const lookalikes = await Promise.all(
      ['PENDING', 'TAKEN', 'QUEUED'].map(state => newThread(`MASTRA-QUEUE:${state}:${thread.id}`)),
    );
    const messages = lookalikes.map(({ id, resourceId }) => createSampleMessageV2({ threadId: id, resourceId }));
    await memory.saveMessages({ messages });
    const [signal] = await sendMany(thread, 1);
    const runId = newRun();

    expect(await pendingIds(thread)).toEqual([signal!.id]);
    for (const perPage of [0, 10]) {
      for (const id of [signal!.id, messages[0]!.id]) {
        const include = [{ id, withPreviousMessages: 5, withNextMessages: 5 }];
        const listed = await memory.listMessages({ threadId: thread.id, perPage, include });
        expect(ids(listed.messages)).toEqual([id]);
      }
    }
    expect(await memory.cancelPendingSignals({ threadId: thread.id, ids: ids(messages) })).toEqual([]);
    await memory.setSignalRun({ threadId: thread.id, runId });
    expect(ids(await claim(thread, runId))).toEqual([signal!.id]);
    await memory.closeSignalRun({ threadId: thread.id, runId, consumedIds: [signal!.id, ...ids(messages)] });
    await memory.deleteThread({ threadId: thread.id });

    for (const [index, lookalike] of lookalikes.entries()) {
      const listed = await memory.listMessages({ threadId: lookalike.id });
      expect(ids(listed.messages)).toEqual([messages[index]!.id]);
    }
  });

  it('orders signals sent at the same time by id in code unit order', async () => {
    const thread = await newThread();
    const createdAt = new Date(++clock);
    const order = ['Z', 'a', 'a-1', 'a1', 'b'].map(suffix => `${thread.id}-${suffix}`);
    for (const id of reversed(order)) {
      await memory.enqueuePendingSignal({ message: { ...signalFor(thread, id), createdAt } });
    }
    expect(await pendingIds(thread)).toEqual(order);
  });

  it('takes id lists longer than the parameter limit in claim, close and cancel', async () => {
    const padding = Array.from({ length: 70_000 }, () => randomUUID());
    const thread = await newThread();
    const runId = newRun();
    await memory.setSignalRun({ threadId: thread.id, runId });
    const sent = ids(await sendMany(thread, 4));

    expect(ids(await claim(thread, runId, [...padding, sent[0]!]))).toEqual(sent.slice(1));
    await peer.closeSignalRun({ threadId: thread.id, runId, consumedIds: [...padding, sent[0]!] });
    expect(await pendingIds(thread)).toEqual(sent.slice(1));
    expect(
      await memory.cancelPendingSignals({ threadId: thread.id, ids: [sent[3]!, ...padding, sent[2]!, sent[3]!] }),
    ).toEqual([sent[3], sent[2]]);
  });
});

describe('MySQL pending signals on a database created before them', async () => {
  const { open, pool } = await useStoreDatabase('signals_upgrade');

  it('adds the column from two processes starting at once, keeping threads and messages', async () => {
    const legacy = open('signals-legacy');
    await legacy.init();
    const thread = createSampleThread() as StorageThreadType;
    await (await legacy.getStore('memory'))!.saveThread({ thread });
    await pool.query('ALTER TABLE mastra_threads DROP COLUMN signalRunId');

    const upgraded = [open('signals-upgraded-a'), open('signals-upgraded-b')];
    await Promise.all(upgraded.map(store => store.init()));
    const [memory, peer] = await Promise.all(upgraded.map(async store => (await store.getStore('memory'))!));

    const runId = newRun();
    await memory!.setSignalRun({ threadId: thread.id, runId });
    expect(await peer!.getSignalRun({ threadId: thread.id })).toBe(runId);
    expect((await peer!.getThreadById({ threadId: thread.id }))?.title).toBe(thread.title);
  });
});
