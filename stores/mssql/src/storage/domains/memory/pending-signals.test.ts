import { randomUUID } from 'node:crypto';
import { createMemoryTest, createSampleThread } from '@internal/storage-test-utils';
import { createSignal } from '@mastra/core/agent';
import type { MastraDBMessage, StorageThreadType } from '@mastra/core/memory';
import type { MemoryStorage } from '@mastra/core/storage';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestDatabase } from '../../test-database';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const ids = (messages: MastraDBMessage[]) => messages.map(message => message.id);

// With READ_COMMITTED_SNAPSHOT on, as on Azure SQL Database, a read that decides a write is only
// safe when it takes a lock itself. Two stores with their own pools stand in for two processes.
describe.each([false, true])('MSSQL pending signals (row versioning %s)', async rowVersioning => {
  const db = await createTestDatabase('signals', { rowVersioning });
  const [storage, peerStorage] = [db.openStore(), db.openStore()];
  let memory: MemoryStorage;
  let peer: MemoryStorage;

  beforeAll(async () => {
    await storage.init();
    await peerStorage.init();
    memory = (await storage.getStore('memory'))!;
    peer = (await peerStorage.getStore('memory'))!;
  });
  afterAll(() => db.drop());

  createMemoryTest({ storage, peerStorage, capabilities: { saveMessagesReturnsStoredDate: true } });

  let clock = Date.now() - 600_000;
  async function threadWithRun() {
    const thread = await memory.saveThread({ thread: createSampleThread() as StorageThreadType });
    const runId = `run-${randomUUID()}`;
    await memory.setSignalRun({ threadId: thread.id, runId });
    const send = async (count: number) => {
      const messages = Array.from({ length: count }, () =>
        createSignal({ type: 'user', contents: 'a signal', createdAt: new Date(++clock) }).toDBMessage({
          threadId: thread.id,
          resourceId: thread.resourceId,
        }),
      );
      for (const message of messages) await memory.enqueuePendingSignal({ message });
      return messages;
    };
    const claim = (consumedIds: string[] = [], store = memory) =>
      store.claimPendingSignals({ threadId: thread.id, runId, consumedIds });
    return { thread, runId, send, claim };
  }

  it('settles every write to the same rows of one thread racing a close', async () => {
    for (let iteration = 0; iteration < 25; iteration++) {
      const { thread, runId, send, claim } = await threadWithRun();
      const claimed = await send(4);
      await claim();
      await memory.saveMessages({ messages: [claimed[1]!, claimed[2]!] });
      const pending = await send(4);
      const all = [...claimed, ...pending];

      const calls: (() => Promise<unknown>)[] = [
        () => claim(),
        () => peer.closeSignalRun({ threadId: thread.id, runId, consumedIds: [claimed[0]!.id] }),
        () => memory.cancelPendingSignals({ threadId: thread.id, ids: ids(all).reverse() }),
        () => peer.saveMessages({ messages: [pending[1]!, pending[0]!, claimed[2]!, claimed[1]!] }),
        () =>
          peer.updateMessages({
            messages: all.map(message => ({ id: message.id, content: { metadata: { updated: true } } })),
          }),
        () => memory.deleteMessages([claimed[3]!.id, pending[1]!.id, pending[2]!.id]),
        () => peer.updateThreadResourceId({ threadId: thread.id, resourceId: `resource-${randomUUID()}` }),
        () => memory.listMessages({ threadId: thread.id, perPage: false }),
      ];
      const shift = iteration % calls.length;
      const results = await Promise.allSettled([...calls.slice(shift), ...calls.slice(0, shift)].map(call => call()));

      expect(results.filter(result => result.status === 'rejected')).toEqual([]);
      expect(await memory.getSignalRun({ threadId: thread.id })).toBeNull();
      const { recordset } = await storage.pool
        .request()
        .input('taken', `mastra-queue:taken:${thread.id}`)
        .query('SELECT id FROM mastra_messages WHERE thread_id = @taken');
      expect(recordset).toEqual([]);
    }
  });

  it('takes id lists longer than the parameter limit of a request in claim, close and cancel', async () => {
    const padding = Array.from({ length: 3_000 }, () => randomUUID());
    const { thread, runId, send, claim } = await threadWithRun();
    const sent = ids(await send(5));
    await claim();

    expect(ids(await claim([...padding, sent[0]!]))).toEqual(sent.slice(1));
    await peer.closeSignalRun({ threadId: thread.id, runId, consumedIds: [...padding, sent[0]!] });
    expect(await memory.cancelPendingSignals({ threadId: thread.id, ids: [sent[3]!, ...padding, sent[2]!] })).toEqual([
      sent[3],
      sent[2],
    ]);
    expect(ids(await memory.listPendingSignals({ threadId: thread.id }))).toEqual([sent[1], sent[4]]);
  });
});

// With `abortTransactionOnError`, a duplicate key ends the whole transaction, not only its statement.
it('accepts a signal sent twice on a pool that aborts transactions on errors', async () => {
  const db = await createTestDatabase('signals_abort');
  try {
    const store = db.openStore({ options: { abortTransactionOnError: true } });
    await store.init();
    const memory = (await store.getStore('memory'))!;
    const thread = await memory.saveThread({ thread: createSampleThread() as StorageThreadType });
    await memory.setSignalRun({ threadId: thread.id, runId: 'run-1' });
    const message = createSignal({ type: 'user', contents: 'a signal' }).toDBMessage({
      threadId: thread.id,
      resourceId: thread.resourceId,
    });
    const send = () => memory.enqueuePendingSignal({ message, toRunId: 'run-1' });

    expect(await Promise.all([send(), send(), send()])).toEqual(['accepted', 'accepted', 'accepted']);
    expect(await send()).toBe('accepted');
    expect(ids(await memory.listPendingSignals({ threadId: thread.id }))).toEqual([message.id]);
  } finally {
    await db.drop();
  }
});

it('gives a clone the owner its source has when the messages are copied', async () => {
  const db = await createTestDatabase('clone_owner', { rowVersioning: true });
  try {
    const store = db.openStore();
    await store.init();
    const memory = (await store.getStore('memory'))!;
    const thread = await memory.saveThread({ thread: createSampleThread() as StorageThreadType });
    const transfer = store.pool.transaction();
    await transfer.begin();
    await transfer
      .request()
      .input('id', thread.id)
      .query(`UPDATE mastra_threads SET [resourceId] = 'new-owner' WHERE id = @id`);
    const copy = memory.copyThread({ sourceThreadId: thread.id });
    copy.catch(() => {});
    await vi.waitFor(
      async () => {
        const { recordset } = await store.pool
          .request()
          .query(`SELECT 1 AS found FROM sys.dm_exec_requests WHERE database_id = DB_ID() AND wait_type LIKE 'LCK%'`);
        expect(recordset).toHaveLength(1);
      },
      { timeout: 10_000 },
    );
    await transfer.commit();

    expect((await copy).thread.resourceId).toBe('new-owner');
  } finally {
    await db.drop();
  }
});

describe('MSSQL pending-signal schema', async () => {
  const db = await createTestDatabase('signals_schema');
  afterAll(() => db.drop());

  it('upgrades a database created before pending signals from two stores at once', async () => {
    const legacy = db.openStore();
    await legacy.init();
    const thread = createSampleThread() as StorageThreadType;
    await (await legacy.getStore('memory'))!.saveThread({ thread });
    await legacy.pool.request().query('ALTER TABLE mastra_threads DROP COLUMN signalRunId');

    const upgraded = [db.openStore(), db.openStore()];
    await Promise.all(upgraded.map(store => store.init()));

    const [memory, peer] = await Promise.all(upgraded.map(async store => (await store.getStore('memory'))!));
    await memory!.setSignalRun({ threadId: thread.id, runId: 'run-1' });
    expect(await peer!.getSignalRun({ threadId: thread.id })).toBe('run-1');
  });
});
