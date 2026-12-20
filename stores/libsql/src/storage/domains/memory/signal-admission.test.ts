import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createChildProcessMemoryStorage, createSignalAdmissionTest } from '@internal/storage-test-utils';
import { createClient } from '@libsql/client';
import type { Client } from '@libsql/client';
import { createSignal } from '@mastra/core/agent';
import type { StorageThreadType } from '@mastra/core/memory';
import type { MastraStorage, MemoryStorage, RunFence } from '@mastra/core/storage';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { LibSQLStore } from '../../index';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const dirs: string[] = [];
const clients: Client[] = [];
afterAll(() => {
  for (const client of clients.splice(0)) client.close();
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // On Windows the local driver keeps a closed database file open until the process exits; the
      // directory is under the OS temp dir.
    }
  }
});

function tempDbUrl(): string {
  const dir = mkdtempSync(join(tmpdir(), 'libsql-signal-admission-'));
  dirs.push(dir);
  return `file:${join(dir, 'mastra.db')}`;
}

/** Reads the rows and fences of the database at `url` directly, through a client of its own. */
function inspectDatabase(url: string) {
  const client = createClient({ url, timeout: 5_000 });
  clients.push(client);
  return {
    async signalRows(threadId: string) {
      const result = await client.execute({
        sql: `SELECT id, thread_id FROM mastra_messages WHERE thread_id LIKE 'mastra-queue:%:' || ? ORDER BY id`,
        args: [threadId],
      });
      return Object.fromEntries(
        result.rows.map(row => [row.id as string, (row.thread_id as string).replace(threadId, 'T')]),
      );
    },
    async fenceGeneration(runId: string) {
      const result = await client.execute({
        sql: `SELECT generation FROM mastra_memory_run_fences WHERE runId = ?`,
        args: [runId],
      });
      const row = result.rows[0];
      return row ? Number(row.generation) : undefined;
    },
  };
}

// Two stores on one file in this process: each has its own connections and write queue, so every
// answer that depends on the other's writes must come from the database.
describe('LibSQL signal run admission, two stores on one file', () => {
  const url = tempDbUrl();
  const storage = new LibSQLStore({ id: 'signal-admission', url });
  const peerStorage = new LibSQLStore({ id: 'signal-admission-peer', url });
  afterAll(async () => {
    await peerStorage.close();
    await storage.close();
  });
  createSignalAdmissionTest({ storage, peerStorage, inspect: inspectDatabase(url) });
});

// The peer's calls are served by a child process on the same file, so its transactions run at the same
// time as this process's and the races depend on SQLite's write lock.
describe('LibSQL signal run admission, with a second process on the same file', () => {
  const url = tempDbUrl();
  const storage = new LibSQLStore({ id: 'signal-admission-cross-process', url });
  let child: Awaited<ReturnType<typeof createChildProcessMemoryStorage>> | undefined;
  const peerStorage = {
    init: async () => {
      // The parent creates the tables first, so the child's init does not race it.
      await storage.init();
      child ??= await createChildProcessMemoryStorage({
        modulePath: fileURLToPath(new URL('./index.ts', import.meta.url)),
        exportName: 'MemoryLibSQL',
        options: { url },
      });
    },
    getStore: async () => child!.storage,
  } as unknown as MastraStorage;
  afterAll(async () => {
    await child?.close();
    await storage.close();
  });
  createSignalAdmissionTest({ storage, peerStorage, inspect: inspectDatabase(url) });
});

// A libsql server (sqld) at LIBSQL_REMOTE_TEST_URL: `pnpm test` starts the one in docker-compose.yaml and sets it.
// Each run adds threads with fresh ids to the server's database.
const remoteUrl = process.env.LIBSQL_REMOTE_TEST_URL;
const remoteUrls: [string, string][] = remoteUrl
  ? [
      ['http', remoteUrl.replace(/^ws/, 'http')],
      ['ws', remoteUrl.replace(/^http/, 'ws')],
    ]
  : [];

describe.skipIf(!remoteUrl).each(remoteUrls)('LibSQL signal run admission, two clients of sqld over %s', (_, url) => {
  const storage = new LibSQLStore({ id: 'signal-admission-remote', url });
  const peerStorage = new LibSQLStore({ id: 'signal-admission-remote-peer', url });
  afterAll(async () => {
    await peerStorage.close();
    await storage.close();
  });
  createSignalAdmissionTest({ storage, peerStorage, inspect: inspectDatabase(url) });
});

// The peer's calls are served by a child process with its own client of the server.
describe.skipIf(!remoteUrl).each(remoteUrls.slice(0, 1))(
  'LibSQL signal run admission, with a second process on sqld over %s',
  (_, url) => {
    const storage = new LibSQLStore({ id: 'signal-admission-remote-cross-process', url });
    let child: Awaited<ReturnType<typeof createChildProcessMemoryStorage>> | undefined;
    const peerStorage = {
      init: async () => {
        await storage.init();
        child ??= await createChildProcessMemoryStorage({
          modulePath: fileURLToPath(new URL('./index.ts', import.meta.url)),
          exportName: 'MemoryLibSQL',
          options: { url },
        });
      },
      getStore: async () => child!.storage,
    } as unknown as MastraStorage;
    afterAll(async () => {
      await child?.close();
      await storage.close();
    });
    createSignalAdmissionTest({ storage, peerStorage, inspect: inspectDatabase(url) });
  },
);

/**
 * A client of `url` whose next write transaction, once armed, stops after its first statement until resumed. The
 * transaction opened with `BEGIN IMMEDIATE`, so while it stops it holds the server's write lock, as a client whose
 * process froze or whose network stalled mid-request would.
 */
function stallingClient(url: string) {
  const client = createClient({ url });
  clients.push(client);
  const open = client.transaction.bind(client);
  let armed: { holding: () => void; resumed: Promise<void> } | undefined;
  client.transaction = (async (...args: Parameters<Client['transaction']>) => {
    const tx = await open(...args);
    const stall = armed;
    armed = undefined;
    if (!stall) return tx;
    const execute = tx.execute.bind(tx);
    let first = true;
    tx.execute = async (...statement: Parameters<typeof tx.execute>) => {
      const result = await execute(...statement);
      if (first) {
        first = false;
        stall.holding();
        await stall.resumed;
      }
      return result;
    };
    return tx;
  }) as Client['transaction'];
  return {
    client,
    /** Stalls the next write transaction. `holding` resolves once it holds the write lock. */
    stallNext() {
      let holding!: () => void;
      let resume!: () => void;
      const held = new Promise<void>(resolve => (holding = resolve));
      armed = { holding, resumed: new Promise<void>(resolve => (resume = resolve)) };
      return { holding: held, resume };
    },
  };
}

// The admission, a fenced claim and a fenced close each run as one write transaction over several requests. sqld
// rolls back a write transaction that has held the lock for 5 s once another connection waits for it, so a stalled
// client delays other writers by at most that long, and its own call then fails having written nothing.
describe.skipIf(!remoteUrl).each(remoteUrls)('LibSQL signal run admission over %s, when a client stalls', (_, url) => {
  const stalling = stallingClient(url);
  const storage = new LibSQLStore({ id: 'signal-admission-stalled', client: stalling.client });
  const peerStorage = new LibSQLStore({ id: 'signal-admission-stalled-peer', url });
  let memory: MemoryStorage;
  let peer: MemoryStorage;
  beforeAll(async () => {
    await peerStorage.init();
    memory = (await storage.getStore('memory'))!;
    peer = (await peerStorage.getStore('memory'))!;
  });
  afterAll(async () => {
    await peerStorage.close();
    await storage.close();
  });

  const newThread = () => {
    const date = new Date(Date.now() - 60_000);
    return peer.saveThread({
      thread: { id: `thread-${randomUUID()}`, resourceId: 'customer', title: '', createdAt: date, updatedAt: date },
    });
  };
  async function claimed(): Promise<RunFence> {
    const fence = { runId: `run-${randomUUID()}`, generation: 1, ownerId: `owner-${randomUUID()}` };
    expect(await peer.raiseRunFence(fence)).toBe(true);
    return fence;
  }
  const admit = (store: MemoryStorage, thread: StorageThreadType, fence: RunFence) =>
    store.tryAdmitSignalRun!({ threadId: thread.id, resourceId: thread.resourceId, fence });
  const settled = <T>(promise: Promise<T>) =>
    promise.then(
      value => ({ value }),
      (error: unknown) => ({ error }),
    );

  /** Another client saves a thread and admits a run to it while the stalled call holds the lock; returns how long it took. */
  async function otherWriterProgresses(): Promise<number> {
    const started = Date.now();
    const [thread, fence] = await Promise.all([newThread(), claimed()]);
    expect(await admit(peer, thread, fence)).toEqual({ acquired: true });
    return Date.now() - started;
  }

  it('a stalled admission delays other clients by at most 5 s, then fails and admits nothing', async () => {
    const thread = await newThread();
    const [stalled, other] = await Promise.all([claimed(), claimed()]);
    const { holding, resume } = stalling.stallNext();
    const late = settled(admit(memory, thread, stalled));
    await holding;

    expect(await otherWriterProgresses()).toBeLessThan(6_000);
    expect(await admit(peer, thread, other)).toEqual({ acquired: true });
    resume();
    expect(await late).toHaveProperty('error');
    expect(await peer.getSignalRun({ threadId: thread.id })).toBe(other.runId);
    expect(await admit(memory, thread, stalled)).toEqual({ acquired: false, holder: other.runId });
  }, 30_000);

  it('a short stall keeps its admission, and the other client waits for it', async () => {
    const thread = await newThread();
    const [stalled, other] = await Promise.all([claimed(), claimed()]);
    const { holding, resume } = stalling.stallNext();
    const first = admit(memory, thread, stalled);
    await holding;
    const second = admit(peer, thread, other);
    setTimeout(resume, 500);
    expect(await first).toEqual({ acquired: true });
    expect(await second).toEqual({ acquired: false, holder: stalled.runId });
  }, 30_000);

  it('a stalled claim fails without taking the signal, which a retry then claims', async () => {
    const thread = await newThread();
    const run = await claimed();
    expect(await admit(memory, thread, run)).toEqual({ acquired: true });
    const message = createSignal({ type: 'user', contents: 'a signal' }).toDBMessage({
      threadId: thread.id,
      resourceId: thread.resourceId,
    });
    expect(await peer.enqueuePendingSignal({ message, toRunId: run.runId })).toBe('accepted');
    const claim = () =>
      memory.claimPendingSignals({ threadId: thread.id, runId: run.runId, consumedIds: [], fence: run });
    const { holding, resume } = stalling.stallNext();
    const late = settled(claim());
    await holding;

    expect(await otherWriterProgresses()).toBeLessThan(6_000);
    resume();
    expect(await late).toHaveProperty('error');
    expect((await claim()).map(m => m.id)).toEqual([message.id]);
  }, 30_000);

  it('a stalled close fails and keeps the thread, which a retry then releases', async () => {
    const thread = await newThread();
    const run = await claimed();
    expect(await admit(memory, thread, run)).toEqual({ acquired: true });
    const close = () => memory.closeSignalRun({ threadId: thread.id, runId: run.runId, consumedIds: [], fence: run });
    const { holding, resume } = stalling.stallNext();
    const late = settled(close());
    await holding;

    expect(await otherWriterProgresses()).toBeLessThan(6_000);
    resume();
    expect(await late).toHaveProperty('error');
    expect(await peer.getSignalRun({ threadId: thread.id })).toBe(run.runId);
    await close();
    expect(await peer.getSignalRun({ threadId: thread.id })).toBeNull();
  }, 30_000);
});
