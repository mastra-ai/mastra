import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Client } from '@libsql/client';
import { createClient } from '@libsql/client';
import { ErrorCategory, ErrorDomain, MastraError } from '@mastra/core/error';
import type { RunFence } from '@mastra/core/storage';
import { isRunFenceConflictError } from '@mastra/core/storage';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { gateIfLocalFile } from '../../../shared/file-transaction-gate';
import { resetConnectionsAfterBusy } from '../../../shared/reset-after-busy-client';
import { MemoryLibSQL } from './index';

const ROUNDS = 25;
const THREAD_ID = 'thread-1';
const RESOURCE_ID = 'resource-1';

function expectedKeys(): Record<string, unknown> {
  const expected: Record<string, unknown> = { seed: true };
  for (let i = 0; i < ROUNDS; i++) {
    expected[`a${i}`] = i;
    expected[`b${i}`] = i;
  }
  return expected;
}

async function storedMetadata(store: MemoryLibSQL): Promise<Record<string, unknown>> {
  const thread = await store.getThreadById({ threadId: THREAD_ID });
  return thread!.metadata as Record<string, unknown>;
}

async function seedThread(store: MemoryLibSQL): Promise<void> {
  await store.deleteThread({ threadId: THREAD_ID });
  await store.saveThread({
    thread: {
      id: THREAD_ID,
      resourceId: RESOURCE_ID,
      title: 'Test thread',
      metadata: { seed: true },
      createdAt: new Date('2025-01-01T00:00:00.000Z'),
      updatedAt: new Date('2025-01-01T00:00:00.000Z'),
    },
  });
}

async function runConcurrentUpdateThread(a: MemoryLibSQL, b: MemoryLibSQL) {
  for (let i = 0; i < ROUNDS; i++) {
    await Promise.all([
      a.updateThread({ id: THREAD_ID, metadata: { [`a${i}`]: i } }),
      b.updateThread({ id: THREAD_ID, metadata: { [`b${i}`]: i } }),
    ]);
  }
}

async function runConcurrentUpdateThreadMetadata(a: MemoryLibSQL, b: MemoryLibSQL) {
  for (let i = 0; i < ROUNDS; i++) {
    await Promise.all([
      a.updateThreadMetadata({
        id: THREAD_ID,
        resourceId: RESOURCE_ID,
        update: thread => ({ ...thread.metadata, [`a${i}`]: i }),
      }),
      b.updateThreadMetadata({
        id: THREAD_ID,
        resourceId: RESOURCE_ID,
        update: thread => ({ ...thread.metadata, [`b${i}`]: i }),
      }),
    ]);
  }
}

/**
 * Two stores with their own connections to one database file stand in for two writers. Without an
 * atomic read-modify-write both read the same snapshot and the later write drops the other's keys.
 * The clients are wrapped the way `LibSQLStore` wraps a local `file:` client.
 */
describe('MemoryLibSQL thread metadata concurrency', () => {
  let tmpDir: string;
  let clients: Client[];
  let a: MemoryLibSQL;
  let b: MemoryLibSQL;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'libsql-thread-metadata-'));
    const url = `file:${join(tmpDir, 'db.sqlite')}`;
    clients = [0, 1].map(() =>
      gateIfLocalFile(resetConnectionsAfterBusy(createClient({ url, timeout: 5_000 }), { maxWaitMs: 5_000 }), url, {
        maxWaitMs: 5_000,
      }),
    );
    [a, b] = clients.map(client => new MemoryLibSQL({ client, maxRetries: 5, initialBackoffMs: 10 })) as [
      MemoryLibSQL,
      MemoryLibSQL,
    ];
    await a.init();
    await b.init();
  });

  afterAll(() => {
    for (const client of clients) client.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await seedThread(a);
  });

  it('updateThread keeps every key when two writers update the same thread concurrently', async () => {
    await runConcurrentUpdateThread(a, b);
    expect(await storedMetadata(a)).toEqual(expectedKeys());
  });

  it('updateThreadMetadata keeps every key when two writers update the same thread concurrently', async () => {
    await runConcurrentUpdateThreadMetadata(a, b);
    expect(await storedMetadata(a)).toEqual(expectedKeys());
  });

  it('updateThread with metadata throws the 404 NOT_FOUND error for a missing thread', async () => {
    await expect(a.updateThread({ id: 'missing', metadata: { x: 1 } })).rejects.toMatchObject({
      id: 'MASTRA_STORAGE_LIBSQL_UPDATE_THREAD_NOT_FOUND',
      details: { status: 404 },
    });
  });

  it('updateThreadMetadata returns null for a missing thread or a mismatched resourceId', async () => {
    expect(await a.updateThreadMetadata({ id: 'missing', update: () => ({ x: 1 }) })).toBeNull();
    expect(
      await a.updateThreadMetadata({ id: THREAD_ID, resourceId: 'other-resource', update: () => ({ x: 1 }) }),
    ).toBeNull();
    expect(await storedMetadata(a)).toEqual({ seed: true });
  });

  it('updateThreadMetadata writes nothing when update returns undefined', async () => {
    const before = await a.getThreadById({ threadId: THREAD_ID });
    const result = await a.updateThreadMetadata({ id: THREAD_ID, update: () => undefined });

    expect(result?.updatedAt).toEqual(before!.updatedAt);
    expect((await a.getThreadById({ threadId: THREAD_ID }))?.updatedAt).toEqual(before!.updatedAt);
  });

  it('updateThreadMetadata passes an error thrown by update through unchanged', async () => {
    const thrown = new MastraError({
      id: 'TEST_THREAD_METADATA_CALLBACK_ERROR',
      domain: ErrorDomain.STORAGE,
      category: ErrorCategory.USER,
      text: 'callback failed',
    });

    await expect(
      a.updateThreadMetadata({
        id: THREAD_ID,
        update: () => {
          throw thrown;
        },
      }),
    ).rejects.toBe(thrown);
    expect(await storedMetadata(a)).toEqual({ seed: true });
  });

  it('updateThreadMetadata passes a plain error thrown by update through unchanged', async () => {
    const thrown = new Error('callback failed');

    await expect(
      a.updateThreadMetadata({
        id: THREAD_ID,
        update: () => {
          throw thrown;
        },
      }),
    ).rejects.toBe(thrown);
    expect(await storedMetadata(a)).toEqual({ seed: true });
  });

  it('updateThreadMetadata does not retry an update that throws a lock-shaped error', async () => {
    const thrown = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
    let calls = 0;

    await expect(
      a.updateThreadMetadata({
        id: THREAD_ID,
        update: () => {
          calls++;
          throw thrown;
        },
      }),
    ).rejects.toBe(thrown);
    expect(calls).toBe(1);
    expect(await storedMetadata(a)).toEqual({ seed: true });
  });

  it('updateThreadMetadata with a stale fence still returns null for a missing thread and the thread for a no-op', async () => {
    const fenceA: RunFence = { runId: 'run-2', generation: 1, ownerId: 'a' };
    const fenceB: RunFence = { runId: 'run-2', generation: 2, ownerId: 'b' };
    await a.raiseRunFence(fenceA);
    await b.raiseRunFence(fenceB);
    const before = await a.getThreadById({ threadId: THREAD_ID });

    expect(await a.updateThreadMetadata({ id: 'missing', update: () => ({ x: 1 }), fence: fenceA })).toBeNull();
    const unchanged = await a.updateThreadMetadata({ id: THREAD_ID, update: () => undefined, fence: fenceA });
    expect(unchanged?.updatedAt).toEqual(before!.updatedAt);
    expect(await storedMetadata(a)).toEqual({ seed: true });
  });

  it('updateThreadMetadata rejects a stale fence', async () => {
    const fenceA: RunFence = { runId: 'run-1', generation: 1, ownerId: 'a' };
    const fenceB: RunFence = { runId: 'run-1', generation: 2, ownerId: 'b' };
    await a.raiseRunFence(fenceA);
    await b.raiseRunFence(fenceB);

    const error = await a.updateThreadMetadata({ id: THREAD_ID, update: () => ({ stale: true }), fence: fenceA }).then(
      () => undefined,
      (e: unknown) => e,
    );

    expect(isRunFenceConflictError(error)).toBe(true);
    expect(await storedMetadata(a)).toEqual({ seed: true });
  });
});

/**
 * Built from a `url`, each domain makes its own client through `resolveClient`. Without the same
 * wrapping `LibSQLStore` applies, a write transaction held by one client stalls the other in
 * SQLite's busy handler and the update fails instead of merging.
 */
describe('MemoryLibSQL url-built stores on one file', () => {
  let tmpDir: string;
  let a: MemoryLibSQL;
  let b: MemoryLibSQL;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'libsql-thread-metadata-url-'));
    const url = `file:${join(tmpDir, 'db.sqlite')}`;
    a = new MemoryLibSQL({ url, maxRetries: 5, initialBackoffMs: 10 });
    b = new MemoryLibSQL({ url, maxRetries: 5, initialBackoffMs: 10 });
    await a.init();
    await b.init();
  });

  afterAll(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await seedThread(a);
  });

  it('updateThread keeps every key', async () => {
    await runConcurrentUpdateThread(a, b);
    expect(await storedMetadata(a)).toEqual(expectedKeys());
  });

  it('updateThreadMetadata keeps every key', async () => {
    await runConcurrentUpdateThreadMetadata(a, b);
    expect(await storedMetadata(a)).toEqual(expectedKeys());
  });
});
