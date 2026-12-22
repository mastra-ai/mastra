/**
 * Buffering-flag writes run on a queue of their own, so on a database they can land before or after
 * a step's pending-token write or an activation. Whatever the order, the stored record must end the
 * same, and the next buffering decision must not start a second buffer.
 */
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { MastraDBMessage } from '@mastra/core/agent';
import type { MemoryStorage, ObservationalMemoryRecord } from '@mastra/core/storage';
import { Memory } from '@mastra/memory';
import { PostgresStore } from '@mastra/pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PeerResult } from './cross-process/fixtures/om-flag-peer';

const PEER = fileURLToPath(new URL('./cross-process/fixtures/om-flag-peer.ts', import.meta.url));
const TSX = import.meta.resolve('tsx');

const connectionString = process.env.DB_URL || 'postgres://postgres:password@localhost:5434/mastra';
const schemaName = `om_flag_order_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const table = `"${schemaName}"."mastra_observational_memory"`;
const MESSAGE_TOKENS = 20_000;
const BUFFER_TOKENS = 200;

let store: PostgresStore;
let storage: MemoryStorage;

beforeAll(async () => {
  store = new PostgresStore({ id: 'om-flag-order', connectionString, schemaName });
  await store.init();
  storage = (await store.getStore('memory'))!;
});

afterAll(async () => {
  await store.db.none(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
  await store.close();
});

async function newEngine() {
  const memory = new Memory({
    storage: store,
    options: {
      generateTitle: false,
      observationalMemory: {
        enabled: true,
        scope: 'thread',
        observation: { model: 'openai/gpt-4o-mini', messageTokens: MESSAGE_TOKENS, bufferTokens: BUFFER_TOKENS },
        reflection: { model: 'openai/gpt-4o-mini', observationTokens: 200_000 },
      },
    },
  });
  return (await memory.omEngine)!;
}

async function newThread() {
  const threadId = randomUUID();
  const resourceId = `flag-order-${randomUUID()}`;
  const t0 = new Date(Date.now() - 60_000);
  await storage.saveThread({ thread: { id: threadId, resourceId, title: 'flag order', createdAt: t0, updatedAt: t0 } });
  const messages: MastraDBMessage[] = [
    {
      id: `m1-${threadId}`,
      role: 'user',
      type: 'text',
      threadId,
      resourceId,
      createdAt: new Date(t0.getTime() + 1_000),
      content: { format: 2, parts: [{ type: 'text', text: `Remember the warehouse code. ${'q'.repeat(1_200)}` }] },
    },
  ];
  await storage.saveMessages({ messages });
  return { threadId, resourceId, messages };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => {
    resolve = r;
  });
  return { promise, resolve };
}

const read = async (threadId: string, resourceId: string) =>
  (await storage.getObservationalMemory(threadId, resourceId)) as ObservationalMemoryRecord;

/** Holds the record's row in another transaction, as a process mid-write does. */
async function holdRow(id: string) {
  const client = await store.pool.connect();
  await client.query('BEGIN');
  await client.query(`SELECT id FROM ${table} WHERE id = $1 FOR UPDATE`, [id]);
  let released = false;
  // Safe to call more than once, so a test can always release in `finally`.
  return async () => {
    if (released) return;
    released = true;
    try {
      await client.query('COMMIT');
    } finally {
      client.release();
    }
  };
}

/** Waits until `count` statements are blocked on a lock in the test schema's table. */
async function waitForLockWaiters(count: number) {
  await vi.waitFor(
    async () => {
      const { rows } = await store.pool.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE $1`,
        [`%${schemaName}%`],
      );
      expect(rows[0].n).toBeGreaterThanOrEqual(count);
    },
    { timeout: 5_000, interval: 20 },
  );
}

describe.each([
  ['the buffer-start flag write, then the pending-token write', 'flag-first'],
  ['the pending-token write, then the buffer-start flag write', 'pending-first'],
] as const)('on PostgreSQL, a row held while %s queue on it', (_label, order) => {
  it('ends with both values stored, and the next check starts no second buffer', async () => {
    const engine = await newEngine();
    const { threadId, resourceId, messages } = await newThread();
    const record = await engine.getOrCreateRecord(threadId, resourceId);
    const key = engine.buffering.getLockKey(threadId, resourceId);
    const observerGate = deferred();
    const observe = vi.spyOn(engine.observer, 'call').mockImplementation(async () => {
      await observerGate.promise;
      return { observations: '- warehouse code noted' } as Awaited<ReturnType<typeof engine.observer.call>>;
    });

    const release = await holdRow(record.id);
    let buffering: ReturnType<typeof engine.buffer> | undefined;
    let pending: Promise<void> | undefined;
    try {
      const startBuffer = () => {
        buffering = engine.buffer({ threadId, resourceId, messages, record, pendingTokens: 1_000 });
      };
      const writePending = () => {
        pending = engine.setPendingMessageTokens({ recordId: record.id, threadId, resourceId, pendingTokens: 4_321 });
      };
      if (order === 'flag-first') {
        startBuffer();
        await waitForLockWaiters(1);
        writePending();
      } else {
        writePending();
        await waitForLockWaiters(1);
        startBuffer();
      }
      await waitForLockWaiters(2);
      await release();
      await pending;
      await vi.waitFor(async () => expect((await read(threadId, resourceId)).isBufferingObservation).toBe(true));
      const startBoundary = (await read(threadId, resourceId)).lastBufferedAtTokens!;

      const during = await read(threadId, resourceId);
      expect(during).toMatchObject({ pendingMessageTokens: 4_321, isBufferingObservation: true });
      expect(startBoundary).toBeGreaterThan(BUFFER_TOKENS);
      // The buffer is still running in this process, so however far the context has grown, no second one starts.
      expect(
        engine.buffering.shouldTriggerAsyncObservation(startBoundary * 4, key, during, storage, MESSAGE_TOKENS),
      ).toBe(false);

      observerGate.resolve();
      expect((await buffering!).buffered).toBe(true);
      const after = await read(threadId, resourceId);
      expect(after).toMatchObject({ pendingMessageTokens: 4_321, isBufferingObservation: false });
      expect(after.lastBufferedAtTokens).toBeGreaterThanOrEqual(startBoundary);
      // Next interval not reached yet: no new buffer; one interval later: one.
      expect(
        engine.buffering.shouldTriggerAsyncObservation(
          after.lastBufferedAtTokens!,
          key,
          after,
          storage,
          MESSAGE_TOKENS,
        ),
      ).toBe(false);
      expect(
        engine.buffering.shouldTriggerAsyncObservation(
          after.lastBufferedAtTokens! + BUFFER_TOKENS,
          key,
          after,
          storage,
          MESSAGE_TOKENS,
        ),
      ).toBe(true);
      expect(observe).toHaveBeenCalledTimes(1);
    } finally {
      observerGate.resolve();
      await release();
      await Promise.allSettled([buffering, pending]);
    }
  });
});

describe.each([
  ['the activation, then the stale-flag clear', 'activation-first'],
  ['the stale-flag clear, then the activation', 'clear-first'],
] as const)('on PostgreSQL, a row held while %s queue on it', (_label, order) => {
  it('ends activated, with the flag cleared and the boundary kept', async () => {
    const engine = await newEngine();
    const { threadId, resourceId, messages } = await newThread();
    const record = await engine.getOrCreateRecord(threadId, resourceId);
    const key = engine.buffering.getLockKey(threadId, resourceId);
    await storage.appendBufferedObservations({
      id: record.id,
      chunk: {
        cycleId: 'cycle-one',
        observations: '- warehouse code noted',
        tokenCount: 5,
        messageIds: messages.map(m => m.id),
        messageTokens: 300,
        lastObservedAt: new Date(messages[0]!.createdAt.getTime() + 1),
      },
    });
    // Left set, with its boundary, by a process that stopped while buffering.
    await storage.setBufferingObservationFlag(record.id, true, 300);
    const stale = await read(threadId, resourceId);

    const release = await holdRow(record.id);
    let activating: ReturnType<typeof engine.activate> | undefined;
    try {
      const activate = () => {
        activating = engine.activate({ threadId, resourceId, record: stale });
      };
      const clear = () => {
        engine.buffering.shouldTriggerAsyncObservation(0, key, structuredClone(stale), storage, MESSAGE_TOKENS);
      };
      if (order === 'activation-first') {
        activate();
        await waitForLockWaiters(1);
        clear();
      } else {
        clear();
        await waitForLockWaiters(1);
        activate();
      }
      await waitForLockWaiters(2);
      await release();
      expect((await activating!).activated).toBe(true);
      await vi.waitFor(async () => expect((await read(threadId, resourceId)).isBufferingObservation).toBe(false));

      // Activation and the clear write different columns, so neither order loses the other's write.
      const after = await read(threadId, resourceId);
      expect(after.activeObservations).toContain('warehouse code noted');
      expect(after.bufferedObservationChunks ?? []).toEqual([]);
      expect(after.isBufferingObservation).toBe(false);
      expect(after.lastBufferedAtTokens).toBe(300);
    } finally {
      await release();
      await Promise.allSettled([activating]);
    }
  });
});

/**
 * Starts a fresh process for the next step, which knows only the stored record. `ask()` has it read
 * the record and decide whether to buffer; it is started up front so the read is not delayed.
 */
async function startPeer(threadId: string, resourceId: string, currentTokens: number) {
  const args = [connectionString, schemaName, threadId, resourceId, MESSAGE_TOKENS, BUFFER_TOKENS, currentTokens];
  const child = fork(PEER, args.map(String), {
    execArgv: ['--import', TSX],
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  const next = <T>() =>
    new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('peer timed out')), 30_000);
      const onExit = (code: number | null) => {
        clearTimeout(timer);
        reject(new Error(`peer exited with ${code} before answering`));
      };
      child.once('exit', onExit);
      child.once('message', message => {
        clearTimeout(timer);
        child.off('exit', onExit);
        resolve(message as T);
      });
    });
  try {
    await next<'ready'>();
  } catch (err) {
    // Not handed to the caller yet, so nothing else would stop it.
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill();
      await exited;
    }
    throw err;
  }
  return {
    ask: () => {
      const answer = next<PeerResult>();
      child.send('read');
      return answer;
    },
    stop: () => child.kill(),
  };
}

describe('on PostgreSQL, a step that starts a buffer while its flag write is slow', () => {
  it('ends only once the flag has landed, so a next step in another process starts no second buffer', async () => {
    const engine = await newEngine();
    const { threadId, resourceId, messages } = await newThread();
    const record = await engine.getOrCreateRecord(threadId, resourceId);
    const observerGate = deferred();
    const observe = vi.spyOn(engine.observer, 'call').mockImplementation(async () => {
      await observerGate.promise;
      return { observations: '- warehouse code noted' } as Awaited<ReturnType<typeof engine.observer.call>>;
    });
    // The flag statement alone is slower than the rest of the step, as under row-lock contention.
    const setFlag = storage.setBufferingObservationFlag.bind(storage);
    const flagWrites = vi.spyOn(storage, 'setBufferingObservationFlag').mockImplementation(async (...args) => {
      await new Promise(resolve => setTimeout(resolve, 500));
      return setFlag(...args);
    });

    const peer = await startPeer(threadId, resourceId, 320);
    let buffering: ReturnType<typeof engine.buffer> | undefined;
    try {
      buffering = engine.buffer({ threadId, resourceId, messages, record, pendingTokens: 300 });
      await vi.waitFor(() => expect(flagWrites).toHaveBeenCalled());
      // The step's end.
      await engine.setPendingMessageTokens({ recordId: record.id, threadId, resourceId, pendingTokens: 350 });
      expect(await read(threadId, resourceId)).toMatchObject({
        isBufferingObservation: true,
        lastBufferedAtTokens: 300,
        pendingMessageTokens: 350,
      });

      // The next step, in another process, still inside the interval this buffer covers.
      expect(await peer.ask()).toEqual({
        isBufferingObservation: true,
        lastBufferedAtTokens: 300,
        shouldTrigger: false,
      });
      expect(observe).toHaveBeenCalledTimes(1);
    } finally {
      peer.stop();
      observerGate.resolve();
      flagWrites.mockRestore();
      await Promise.allSettled([buffering]);
    }
  });
});
