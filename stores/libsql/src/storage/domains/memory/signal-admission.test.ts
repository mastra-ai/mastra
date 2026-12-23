import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createChildProcessMemoryStorage, createSignalAdmissionTest } from '@internal/storage-test-utils';
import { createClient } from '@libsql/client';
import type { Client } from '@libsql/client';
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

/** A peer whose calls run in a child process with its own client of the database at `url`. */
function childProcessPeer(storage: LibSQLStore, url: string) {
  let child: Awaited<ReturnType<typeof createChildProcessMemoryStorage>> | undefined;

  const peerStorage = {
    init: async () => {
      // This process creates the tables first, so the child's init does not race it.
      await storage.init();
      child ??= await createChildProcessMemoryStorage({
        modulePath: fileURLToPath(new URL('./index.ts', import.meta.url)),
        exportName: 'MemoryLibSQL',
        options: { url },
      });
    },
    getStore: async () => child!.storage,
  } as unknown as MastraStorage;

  return { peerStorage, close: async () => child?.close() };
}

// Each store has its own connections and write queue, so what one knows of the other comes from the database.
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

// Transactions of two processes run at the same time, so the races depend on SQLite's write lock.
describe('LibSQL signal run admission, with a second process on the same file', () => {
  const url = tempDbUrl();
  const storage = new LibSQLStore({ id: 'signal-admission-cross-process', url });
  const peer = childProcessPeer(storage, url);
  afterAll(async () => {
    await peer.close();
    await storage.close();
  });
  createSignalAdmissionTest({ storage, peerStorage: peer.peerStorage, inspect: inspectDatabase(url) });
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

describe.skipIf(!remoteUrl).each(remoteUrls.slice(0, 1))(
  'LibSQL signal run admission, with a second process on sqld over %s',
  (_, url) => {
    const storage = new LibSQLStore({ id: 'signal-admission-remote-cross-process', url });
    const peer = childProcessPeer(storage, url);
    afterAll(async () => {
      await peer.close();
      await storage.close();
    });
    createSignalAdmissionTest({ storage, peerStorage: peer.peerStorage, inspect: inspectDatabase(url) });
  },
);

/**
 * A client that can stop a write transaction after its first statement, while it holds the server's write lock.
 * It stands in for a client whose process froze or whose network stalled.
 */
function stallingClient(url: string) {
  const client = createClient({ url });
  clients.push(client);

  const openTransaction = client.transaction.bind(client);
  let nextStall: { holdsLock: PromiseWithResolvers<void>; resumed: PromiseWithResolvers<void> } | undefined;

  client.transaction = (async (...args: Parameters<Client['transaction']>) => {
    const tx = await openTransaction(...args);
    const stall = nextStall;
    nextStall = undefined;
    if (!stall) return tx;

    const execute = tx.execute.bind(tx);
    let isFirstStatement = true;
    tx.execute = async (...statement: Parameters<typeof tx.execute>) => {
      const result = await execute(...statement);
      if (isFirstStatement) {
        isFirstStatement = false;
        stall.holdsLock.resolve();
        await stall.resumed.promise;
      }
      return result;
    };

    return tx;
  }) as Client['transaction'];

  /** Stalls the next write transaction. `holdsLock` resolves once it has the write lock. */
  function stallNext() {
    const holdsLock = Promise.withResolvers<void>();
    const resumed = Promise.withResolvers<void>();
    nextStall = { holdsLock, resumed };
    return { holdsLock: holdsLock.promise, resume: resumed.resolve };
  }

  return { client, stallNext };
}

// sqld rolls back a write transaction that has held the lock for 5 s once another connection waits for it.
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

  async function raiseFence(): Promise<RunFence> {
    const fence = { runId: `run-${randomUUID()}`, generation: 1, ownerId: `owner-${randomUUID()}` };
    expect(await peer.raiseRunFence(fence)).toBe(true);
    return fence;
  }

  const admit = (store: MemoryStorage, thread: StorageThreadType, fence: RunFence) =>
    store.tryAdmitSignalRun!({ threadId: thread.id, resourceId: thread.resourceId, fence });

  /** How long another client takes to save a thread and admit a run to it. */
  async function timeOtherClient(): Promise<number> {
    const started = Date.now();
    const [thread, fence] = await Promise.all([newThread(), raiseFence()]);
    expect(await admit(peer, thread, fence)).toEqual({ acquired: true });
    return Date.now() - started;
  }

  it('a stalled admission delays other clients by at most 5 s, then fails and admits nothing', async () => {
    const thread = await newThread();
    const [stalled, other] = await Promise.all([raiseFence(), raiseFence()]);
    const { holdsLock, resume } = stalling.stallNext();
    const stalledAdmission = Promise.allSettled([admit(memory, thread, stalled)]);
    await holdsLock;

    try {
      expect(await timeOtherClient()).toBeLessThan(6_000);
      expect(await admit(peer, thread, other)).toEqual({ acquired: true });
    } finally {
      resume();
    }
    const [outcome] = await stalledAdmission;
    expect(outcome.status).toBe('rejected');
    expect(await peer.getSignalRun({ threadId: thread.id })).toBe(other.runId);
    expect(await admit(memory, thread, stalled)).toEqual({ acquired: false, holder: other.runId });
  }, 30_000);

  it('a short stall keeps its admission, and the other client waits for it', async () => {
    const thread = await newThread();
    const [stalled, other] = await Promise.all([raiseFence(), raiseFence()]);
    const { holdsLock, resume } = stalling.stallNext();
    const first = admit(memory, thread, stalled);
    await holdsLock;

    const second = admit(peer, thread, other);
    setTimeout(resume, 500);

    expect(await first).toEqual({ acquired: true });
    expect(await second).toEqual({ acquired: false, holder: stalled.runId });
  }, 30_000);
});
