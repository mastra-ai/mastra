import { randomUUID } from 'node:crypto';
import type { MemoryStorage, RunFence, WorkflowsStorage } from '@mastra/core/storage';
import {
  isRunFenceConflictError,
  TABLE_MEMORY_RUN_FENCES,
  TABLE_THREADS,
  TABLE_WORKFLOW_RUN_OWNERS,
  TABLE_WORKFLOW_SNAPSHOT,
} from '@mastra/core/storage';
import oracledb from 'oracledb';
import type { Connection } from 'oracledb';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { isOracleErrorCode } from '../../shared/connection';
import { qualifyName } from '../../vector/identifiers';
import { OracleStore } from '../index';

const connection = {
  user: process.env.ORACLE_DATABASE_USER ?? 'mastra_test',
  password: process.env.ORACLE_DATABASE_PASSWORD ?? 'mastra_test_password',
  connectString: process.env.ORACLE_DATABASE_CONNECT_STRING ?? 'localhost:1521/FREEPDB1',
};

const ORA_RESOURCE_BUSY = -54;

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

/**
 * A fenced write checks ownership and writes in one transaction. These tests
 * stop a write between those two steps and take the run over meanwhile: the
 * takeover must wait for the in-flight write, and every write after it must be
 * rejected. Two stores with their own pools stand in for two processes.
 *
 * The test user cannot read v$session, so instead of asking Oracle who blocks
 * whom, the tests see the in-flight write holding the claim row (a NOWAIT probe
 * fails with ORA-00054) and the takeover still pending while it does.
 */
describe.runIf(process.env.RUN_ORACLE_STORAGE_INTEGRATION === 'true')(
  'Oracle run fencing: a takeover racing an in-flight write',
  () => {
    const LEASE_MS = 30_000;
    // Long enough for an unblocked claim to finish many times over.
    const STILL_WAITING_MS = 1_000;
    const heldLocks = new Set<() => Promise<void>>();
    let storeA: OracleStore;
    let storeB: OracleStore;
    let probe: Connection;

    beforeAll(async () => {
      storeA = new OracleStore({ id: 'run-fence-a', ...connection, skipDefaultIndexes: true });
      storeB = new OracleStore({ id: 'run-fence-b', ...connection, skipDefaultIndexes: true });
      await storeA.init();
      await storeB.init();
      probe = await oracledb.getConnection(connection);
    });

    // A failed assertion must not leave a lock behind for the next test to hang on.
    afterEach(async () => {
      await Promise.all([...heldLocks].map(release => release()));
    });

    afterAll(async () => {
      await probe?.close().catch(() => {});
      await Promise.all([storeA, storeB].map(store => store?.close().catch(() => {})));
    });

    /** Holds a row lock on a separate connection until `release` is called. */
    async function lockRow(table: string, where: string, binds: Record<string, string>) {
      const holder = await oracledb.getConnection(connection);
      await holder.execute(`SELECT 1 FROM ${qualifyName(table)} WHERE ${where} FOR UPDATE`, binds);
      const release = async () => {
        if (!heldLocks.delete(release)) return;
        await holder.rollback();
        await holder.close();
      };
      heldLocks.add(release);
      return release;
    }

    /**
     * Resolves true once another session holds the run's claim row, or false if
     * `settled()` turns true first. A probe that gets the lock lets go at once.
     */
    async function claimRowHeld(table: string, runId: string, settled: () => boolean): Promise<boolean> {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        if (settled()) return false;
        try {
          await probe.execute(`SELECT 1 FROM ${qualifyName(table)} WHERE "runId" = :runId FOR UPDATE NOWAIT`, {
            runId,
          });
          await probe.rollback();
        } catch (error) {
          if (isOracleErrorCode(error, [ORA_RESOURCE_BUSY])) return true;
          throw error;
        }
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      throw new Error(`nothing locked the claim row of run ${runId} within 10s`);
    }

    function track<T>(promise: Promise<T>) {
      const state = { settled: false };
      const tracked = promise.finally(() => {
        state.settled = true;
      });
      return { promise: tracked, settled: () => state.settled };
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

    it('workflows: a forced claim waits for the in-flight write, and later writes are rejected', async () => {
      const workflowsA = (await storeA.getStore('workflows')) as WorkflowsStorage;
      const workflowsB = (await storeB.getStore('workflows')) as WorkflowsStorage;
      const workflowName = 'run-fence-race';
      const runId = randomUUID();

      const claimA = await workflowsA.claimRunOwnership({ runId, ownerId: 'a', leaseMs: LEASE_MS });
      expect(claimA.acquired).toBe(true);
      const fenceA: RunFence = { runId, generation: claimA.record!.generation, ownerId: 'a' };
      await workflowsA.persistWorkflowSnapshot({ workflowName, runId, snapshot: snapshot(runId, {}), fence: fenceA });

      // A passes its ownership check, then waits on the snapshot row.
      const releaseSnapshot = await lockRow(
        TABLE_WORKFLOW_SNAPSHOT,
        'workflow_name = :workflowName AND run_id = :runId',
        {
          workflowName,
          runId,
        },
      );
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
      expect(await claimRowHeld(TABLE_WORKFLOW_RUN_OWNERS, runId, writeA.settled)).toBe(true);

      // B's takeover has to wait for A's transaction. B reads the run as soon as
      // its claim returns, so the read shows whether A committed first.
      const claimB = track(
        workflowsB
          .claimRunOwnership({ runId, ownerId: 'b', leaseMs: LEASE_MS, force: true })
          .then(async claimed => ({ claimed, loaded: await workflowsB.loadWorkflowSnapshot({ workflowName, runId }) })),
      );
      await new Promise(resolve => setTimeout(resolve, STILL_WAITING_MS));
      expect(claimB.settled()).toBe(false);
      expect(writeA.settled()).toBe(false);

      await releaseSnapshot();
      await writeA.promise;
      const { claimed, loaded } = await claimB.promise;
      expect(claimed).toMatchObject({ acquired: true, record: { generation: fenceA.generation + 1, ownerId: 'b' } });

      // A's write landed before the takeover; nothing from A lands after it.
      expect((loaded?.context as any)['step-a']?.output).toBe('from-a');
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

    it.each(['callback', 'metadata', 'title'])(
      'memory: a waiting %s update preserves concurrent metadata',
      async kind => {
        const a = (await storeA.getStore('memory'))!;
        const b = (await storeB.getStore('memory'))!;
        const id = randomUUID();
        const fence = { runId: randomUUID(), generation: 1, ownerId: 'b' };
        await b.raiseRunFence(fence);
        await a.saveThread({
          thread: {
            id,
            resourceId: 'resource',
            title: 'initial',
            metadata: { mastra: { initial: true } },
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        });
        // Hold both writers after their fence checks but before either can change the thread.
        const release = await lockRow(TABLE_THREADS, 'id = :id', { id });
        const firstFence = { runId: randomUUID(), generation: 1, ownerId: 'a' };
        await a.raiseRunFence(firstFence);
        const first = track(
          a.updateThreadMetadata({
            id,
            fence: firstFence,
            update: thread => ({ mastra: Object.assign({}, thread.metadata?.mastra, { a: true }) }),
          }),
        );
        expect(await claimRowHeld(TABLE_MEMORY_RUN_FENCES, firstFence.runId, first.settled)).toBe(true);
        const second = track(
          kind === 'callback'
            ? b.updateThreadMetadata({
                id,
                fence,
                update: thread => ({ mastra: Object.assign({}, thread.metadata?.mastra, { b: true }) }),
              })
            : b.updateThread({ id, fence, ...(kind === 'title' ? { title: 'new' } : { metadata: { b: true } }) }),
        );
        expect(await claimRowHeld(TABLE_MEMORY_RUN_FENCES, fence.runId, second.settled)).toBe(true);
        await release();
        await Promise.all([first.promise, second.promise]);
        const saved = await b.getThreadById({ threadId: id });
        expect(saved?.metadata).toEqual({
          mastra: { initial: true, a: true, ...(kind === 'callback' ? { b: true } : {}) },
          ...(kind === 'metadata' ? { b: true } : {}),
        });
        expect(saved?.title).toBe(kind === 'title' ? 'new' : 'initial');
        const failure = new Error('callback failed');
        await expect(
          a.updateThreadMetadata({
            id,
            update: () => {
              throw failure;
            },
          }),
        ).rejects.toBe(failure);
        expect(
          await b.updateThreadMetadata({
            id,
            resourceId: 'different',
            update: () => {
              throw failure;
            },
          }),
        ).toBeNull();
        expect((await b.updateThreadMetadata({ id, update: () => ({ ok: true }) }))?.metadata?.ok).toBe(true);
      },
    );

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
        thread: {
          id: threadId,
          resourceId: 'resource',
          title: 'initial',
          metadata: {},
          createdAt: now,
          updatedAt: now,
        },
        fence: fenceA,
      });

      // A passes its fence check, then waits on the thread row.
      const releaseThread = await lockRow(TABLE_THREADS, 'id = :threadId', { threadId });
      const writeA = track(memoryA.updateThread({ id: threadId, title: 'from-a', fence: fenceA }));
      expect(await claimRowHeld(TABLE_MEMORY_RUN_FENCES, runId, writeA.settled)).toBe(true);

      // B's fence raise has to wait for A's transaction. B reads the thread as
      // soon as its raise returns, so the read shows whether A committed first.
      const raiseB = track(
        memoryB
          .raiseRunFence(fenceB)
          .then(async raised => ({ raised, thread: await memoryB.getThreadById({ threadId }) })),
      );
      await new Promise(resolve => setTimeout(resolve, STILL_WAITING_MS));
      expect(raiseB.settled()).toBe(false);
      expect(writeA.settled()).toBe(false);

      await releaseThread();
      await writeA.promise;
      const { raised, thread } = await raiseB.promise;
      expect(raised).toBe(true);

      // A's write landed before the raise; nothing from A lands after it.
      expect(thread?.title).toBe('from-a');
      await expectFenceConflict(memoryA.updateThread({ id: threadId, title: 'stale', fence: fenceA }));
      expect((await memoryB.getThreadById({ threadId }))?.title).toBe('from-a');
    });
  },
);
