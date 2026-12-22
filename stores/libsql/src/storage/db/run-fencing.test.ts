import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createClient } from '@libsql/client';
import { MastraError } from '@mastra/core/error';
import type { MemoryStorage, RunFence, RunFenceScope, WorkflowsStorage } from '@mastra/core/storage';
import { isRunFenceConflictError, setRunFenceContext } from '@mastra/core/storage';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resetConnectionsAfterBusy } from '../../shared/reset-after-busy-client';
import { LibSQLStore } from '../index';
import type { SqliteClient, SqliteTransaction } from './client';
import { isLockError } from './utils';

/**
 * A client that counts statements refused because the database is locked,
 * and can stop the next fenced write right after its fence check.
 *
 * It wraps its connections the way a store-owned local client is wrapped, so a
 * refused statement doesn't leave its pooled connection unable to commit.
 */
function instrumentedClient(url: string, busyTimeoutMs: number) {
  const inner = resetConnectionsAfterBusy(createClient({ url, timeout: busyTimeoutMs })) as unknown as SqliteClient;
  let pause: { reached: () => void; released: Promise<void> } | undefined;
  let lockedOut = 0;
  const refused = (error: unknown) => {
    if (isLockError(error)) lockedOut++;
  };

  const isFenceCheck = (statement: Parameters<SqliteClient['execute']>[0]) =>
    typeof statement !== 'string' && statement.sql.startsWith('SELECT generation, ownerId FROM');
  const client: SqliteClient = {
    // A write made outside a transaction (a read-merge-write update) checks its fence on the
    // client, then sends one fenced statement; pause between the two.
    async execute(statement) {
      const result = await inner.execute(statement);
      if (isFenceCheck(statement) && pause) {
        const { reached, released } = pause;
        pause = undefined;
        reached();
        await released;
      }
      return result;
    },
    batch: (statements, mode) => inner.batch(statements, mode),
    async transaction(mode) {
      let tx: SqliteTransaction;
      try {
        tx = await inner.transaction(mode);
      } catch (error) {
        refused(error);
        throw error;
      }
      let fenceChecked = false;
      return {
        async execute(statement) {
          if (fenceChecked && pause) {
            const { reached, released } = pause;
            pause = undefined;
            reached();
            await released;
          }
          const result = await tx.execute(statement).catch((error: unknown) => {
            refused(error);
            throw error;
          });
          fenceChecked = isFenceCheck(statement);
          return result;
        },
        commit: () => tx.commit(),
        rollback: () => tx.rollback(),
        close: () => tx.close(),
        get closed() {
          return tx.closed;
        },
      };
    },
    close: () => inner.close(),
    get closed() {
      return inner.closed;
    },
    get protocol() {
      return inner.protocol;
    },
  };

  return {
    client,
    lockedOut: () => lockedOut,
    /** Stops the next fenced write after its fence check; resolves once it has stopped there. */
    pauseAfterNextFenceCheck() {
      let release!: () => void;
      const released = new Promise<void>(resolve => (release = resolve));
      const reached = new Promise<void>(resolve => (pause = { reached: resolve, released }));
      return { reached, release };
    },
  };
}

/**
 * A fenced write checks ownership and writes in one transaction. These tests
 * stop a write between those two steps and take the run over meanwhile: the
 * takeover must wait for the in-flight write, and every write after it must be
 * rejected. Two stores with their own connections to one database file stand
 * in for two processes. B's busy timeout is kept short, so its wait shows up as
 * lock retries rather than a synchronous busy wait that would stall the test.
 */
describe('LibSQL run fencing: a takeover racing an in-flight write', () => {
  const LEASE_MS = 30_000;
  let tmpDir: string;
  let a: ReturnType<typeof instrumentedClient>;
  let b: ReturnType<typeof instrumentedClient>;
  let storeA: LibSQLStore;
  let storeB: LibSQLStore;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'libsql-run-fencing-'));
    const url = `file:${path.join(tmpDir, 'run-fencing.db')}`;
    a = instrumentedClient(url, 5_000);
    b = instrumentedClient(url, 1);
    await a.client.execute('PRAGMA journal_mode=WAL');
    storeA = new LibSQLStore({ id: 'run-fence-a', client: a.client });
    storeB = new LibSQLStore({ id: 'run-fence-b', client: b.client, initialBackoffMs: 10, maxRetries: 20 });
    await storeA.init();
    await storeB.init();
  });

  afterAll(async () => {
    await Promise.all([storeA, storeB].map(store => store?.close().catch(() => {})));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function track<T>(promise: Promise<T>) {
    const state = { settled: false };
    const tracked = promise.finally(() => {
      state.settled = true;
    });
    return { promise: tracked, settled: () => state.settled };
  }

  /** Resolves true once B has been locked out of a write, or false if `settled()` turns true first. */
  async function bLockedOut(settled: () => boolean): Promise<boolean> {
    const before = b.lockedOut();
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      if (b.lockedOut() > before) return true;
      if (settled()) return false;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw new Error('B was neither locked out nor done within 2s');
  }

  async function expectFenceConflict(write: Promise<unknown>) {
    const error = await write.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(isRunFenceConflictError(error)).toBe(true);
  }

  const snapshot = (runId: string, value: Record<string, unknown>) =>
    ({
      runId,
      status: 'running',
      value,
      context: {},
      activePaths: [],
      activeStepsPath: {},
      serializedStepGraph: [],
      suspendedPaths: {},
      waitingPaths: {},
      resumeLabels: {},
      timestamp: Date.now(),
    }) as any;

  // updateWorkflowResults reads and merges outside any transaction (#33146), so a takeover
  // never waits on it; its single conditional write is what the fence gates.
  it('workflows: a forced claim does not wait for a paused update, which is then rejected', async () => {
    const workflowsA = (await storeA.getStore('workflows')) as WorkflowsStorage;
    const workflowsB = (await storeB.getStore('workflows')) as WorkflowsStorage;
    const workflowName = 'run-fence-race';
    const runId = randomUUID();

    const claimA = await workflowsA.claimRunOwnership({ runId, ownerId: 'a', leaseMs: LEASE_MS });
    expect(claimA.acquired).toBe(true);
    const fenceA: RunFence = { runId, generation: claimA.record!.generation, ownerId: 'a' };
    await workflowsA.persistWorkflowSnapshot({ workflowName, runId, snapshot: snapshot(runId, {}), fence: fenceA });

    // A passes its ownership check, then stops before writing.
    const pause = a.pauseAfterNextFenceCheck();
    const writeA = track(
      workflowsA.updateWorkflowResults({
        workflowName,
        runId,
        stepId: 'step-a',
        result: { status: 'success', output: 'from-a', payload: {}, startedAt: 1, endedAt: 2 } as any,
        requestContext: {},
        fence: fenceA,
      }),
    );
    await pause.reached;

    const lockedOutBefore = b.lockedOut();
    const claimed = await workflowsB.claimRunOwnership({ runId, ownerId: 'b', leaseMs: LEASE_MS, force: true });
    expect(b.lockedOut()).toBe(lockedOutBefore);
    expect(claimed).toMatchObject({ acquired: true, record: { generation: fenceA.generation + 1, ownerId: 'b' } });

    pause.release();
    await expectFenceConflict(writeA.promise);
    const loaded = await workflowsB.loadWorkflowSnapshot({ workflowName, runId });
    expect((loaded?.context as any)['step-a']).toBeUndefined();
    await expectFenceConflict(
      workflowsA.persistWorkflowSnapshot({
        workflowName,
        runId,
        snapshot: snapshot(runId, { stale: true }),
        fence: fenceA,
      }),
    );
    expect((await workflowsB.loadWorkflowSnapshot({ workflowName, runId }))?.value).toEqual({});
  });

  // A writer that lost the run must learn so even when its value can't be serialized, as when the
  // fence was checked before serializing. A current writer gets the store's own error.
  it('workflows: a draft that cannot be serialized reports a stale fence first, and writes nothing', async () => {
    const workflowsA = (await storeA.getStore('workflows')) as WorkflowsStorage;
    const workflowName = 'run-fence-unserializable';
    const runId = randomUUID();
    await workflowsA.appendWorkflowRunEntries({ workflowName, runId, header: snapshot(runId, {}), steps: {} });
    const claim = async (ownerId: string): Promise<RunFence> => {
      const { record } = await workflowsA.claimRunOwnership({ runId, ownerId, leaseMs: LEASE_MS, force: true });
      return { runId, ownerId, generation: record!.generation };
    };
    const stale = await claim('a');
    const current = await claim('b');
    const stored = await workflowsA.loadWorkflowRunHeader({ workflowName, runId });
    const scopes = new AsyncLocalStorage<RunFenceScope | undefined>();
    const context = setRunFenceContext({ current: () => scopes.getStore(), run: (s, f) => scopes.run(s, f) });
    const draft = (fence: RunFence) =>
      context.run({ fenceFor: () => fence }, () =>
        workflowsA.appendWorkflowRunStateDraft({
          workflowName,
          runId,
          state: {
            value: {
              toJSON() {
                throw new Error('cannot serialize');
              },
            },
          },
        }),
      );

    await expectFenceConflict(draft(stale));
    await expect(draft(current)).rejects.toSatisfy(
      error => error instanceof MastraError && !isRunFenceConflictError(error),
    );
    expect((await workflowsA.loadWorkflowRunHeader({ workflowName, runId }))!.lastSeq).toBe(stored!.lastSeq);
  });

  it('memory: raising the fence waits for the in-flight write, and later writes are rejected', async () => {
    const memoryA = (await storeA.getStore('memory')) as MemoryStorage;
    const memoryB = (await storeB.getStore('memory')) as MemoryStorage;
    const runId = randomUUID();
    const threadId = randomUUID();
    const fenceA: RunFence = { runId, generation: 1, ownerId: 'a' };
    const fenceB: RunFence = { runId, generation: 2, ownerId: 'b' };

    expect(await memoryA.raiseRunFence(fenceA)).toBe(true);
    const now = new Date();
    await memoryA.saveThread({
      thread: { id: threadId, resourceId: 'resource', title: 'initial', metadata: {}, createdAt: now, updatedAt: now },
      fence: fenceA,
    });

    // A passes its fence check, then stops before writing.
    const pause = a.pauseAfterNextFenceCheck();
    const writeA = track(memoryA.updateThread({ id: threadId, title: 'from-a', fence: fenceA }));
    await pause.reached;

    // B's fence raise has to wait for A's transaction. B reads the thread as
    // soon as its raise returns, so the read shows whether A committed first.
    const raiseB = track(
      memoryB
        .raiseRunFence(fenceB)
        .then(async raised => ({ raised, thread: await memoryB.getThreadById({ threadId }) })),
    );
    expect(await bLockedOut(raiseB.settled)).toBe(true);

    pause.release();
    await writeA.promise;
    const { raised, thread } = await raiseB.promise;
    expect(raised).toBe(true);

    // A's write landed before the raise; nothing from A lands after it.
    expect(thread?.title).toBe('from-a');
    await expectFenceConflict(memoryA.updateThread({ id: threadId, title: 'stale', fence: fenceA }));
    expect((await memoryB.getThreadById({ threadId }))?.title).toBe('from-a');
  });
});
