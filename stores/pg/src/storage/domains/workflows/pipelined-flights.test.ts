import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import {
  createRunFencingTests,
  createWorkflowStepGuardTests,
  createWorkflowsTests,
} from '@internal/storage-test-utils';
import {
  isRunFenceConflictError,
  isWorkflowStepConflictError,
  setRunFenceContext,
  TABLE_WORKFLOW_RUN_OWNERS,
  TABLE_WORKFLOW_SNAPSHOT,
} from '@mastra/core/storage';
import type { RunFence, RunFenceScope, WorkflowRunHeader, WorkflowsStorage } from '@mastra/core/storage';
import type { StepResult } from '@mastra/core/workflows';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PostgresStore } from '../..';
import { runFencedFlight } from '../../db/run-fencing';
import { connectionString, TEST_CONFIG } from '../../test-utils';

/** A statement as a connection was asked to send it, and how many earlier ones on it were still unanswered. */
type Sent = { client: PoolClient; sql: string; unanswered: number };

/**
 * Records what each connection of `pool` is asked to send. A statement sent while an earlier one on
 * the same connection is unanswered travels in the same round trip, which only a pipelined
 * connection does. Wraps `client.query` in both its forms, since `pool.query` passes a callback.
 *
 * The first statement matching `failing.next` is recorded as issued, but the server gets one that
 * fails (division by zero), so the transaction really aborts there.
 */
function recordSent(pool: Pool, failing: { next?: RegExp } = {}): Sent[] {
  const sent: Sent[] = [];
  pool.on('connect', client => {
    const query = client.query.bind(client) as (...args: unknown[]) => unknown;
    let unanswered = 0;
    (client as { query: unknown }).query = (...args: unknown[]) => {
      const text = typeof args[0] === 'string' ? args[0] : ((args[0] as { text?: string } | undefined)?.text ?? '');
      sent.push({ client, sql: text.trim(), unanswered });
      unanswered++;
      const answered = () => {
        unanswered--;
      };
      const callback = typeof args.at(-1) === 'function' ? (args.pop() as (...a: unknown[]) => void) : undefined;
      if (failing.next?.test(text.trim())) {
        failing.next = undefined;
        args.splice(0, args.length, 'SELECT 1/0');
      }
      if (callback) {
        return query(...args, (...reply: unknown[]) => {
          answered();
          callback(...reply);
        });
      }
      const result = query(...args) as Promise<unknown>;
      result.then(answered, answered);
      return result;
    };
  });
  return sent;
}

/**
 * The round trips of the last transaction in `sent`: its statements from `BEGIN` through `COMMIT` or
 * `ROLLBACK` on its connection, split where a statement went out with nothing unanswered.
 */
function roundTrips(sent: Sent[]): string[][] {
  const begin = sent.findLastIndex(statement => statement.sql.startsWith('BEGIN'));
  if (begin < 0) throw new Error('no transaction was sent');
  const { client } = sent[begin]!;
  const trips: string[][] = [];
  for (const statement of sent.slice(begin).filter(s => s.client === client)) {
    if (statement.unanswered === 0) trips.push([]);
    trips.at(-1)!.push(statement.sql);
    if (statement.sql === 'COMMIT' || statement.sql === 'ROLLBACK') break;
  }
  return trips;
}

const sizes = (trips: string[][]) => trips.map(trip => trip.length);

/** What a statement is, by its SQL: control, fence check, lock, plain read, or the kind of write. */
function kindOf(sql: string): string {
  if (/^(BEGIN|COMMIT|ROLLBACK)\b/.test(sql)) return sql.split(/\s/)[0]!;
  if (/^SELECT[\s\S]*\bFOR SHARE\b/.test(sql)) return 'fence';
  if (/^SELECT[\s\S]*\bFOR (UPDATE|KEY SHARE)\b/.test(sql)) return 'lock';
  if (/^SELECT\b/.test(sql)) return 'read';
  if (/^INSERT[\s\S]*\bON CONFLICT\b/.test(sql)) return 'upsert';
  if (/^WITH\b/.test(sql)) return 'append';
  return sql.split(/\s/)[0]!.toLowerCase();
}

const kinds = (trips: string[][]) => trips.map(trip => trip.map(kindOf));

const workflowName = 'wf-flights';

const header = (runId: string, status = 'running') =>
  ({
    runId,
    status,
    activePaths: [],
    activeStepsPath: {},
    suspendedPaths: {},
    resumeLabels: {},
    serializedStepGraph: [],
    waitingPaths: {},
    timestamp: 1,
  }) as unknown as WorkflowRunHeader;

const running = (eventId: string) =>
  ({ status: 'running', payload: {}, startedAt: 1, metadata: { startedBy: eventId } }) as StepResult<
    any,
    any,
    any,
    any
  >;

const succeeded = (eventId: string, output: unknown = 'done') =>
  ({
    status: 'success',
    output,
    payload: {},
    startedAt: 1,
    endedAt: 2,
    metadata: { startedBy: eventId },
  }) as StepResult<any, any, any, any>;

// Stands in for the durable runtime's scope, as the run-fencing conformance suite does.
const scopes = new AsyncLocalStorage<RunFenceScope | undefined>();
const fenceContext = setRunFenceContext({ current: () => scopes.getStore(), run: (s, f) => scopes.run(s, f) });

/** Runs `write` in a scope that gives every write `fence` and records the conflicts storage reports. */
async function inFenceScope<T>(
  fence: RunFence,
  write: () => Promise<T>,
): Promise<{ error: unknown; conflicts: RunFence[] }> {
  const conflicts: RunFence[] = [];
  const scope: RunFenceScope = { fenceFor: () => fence, onConflict: f => conflicts.push(f) };
  const error = await fenceContext.run(scope, write).then(
    () => undefined,
    (e: unknown) => e,
  );
  return { error, conflicts };
}

describe.each([
  { mode: 'pipelined', pipeline: true },
  { mode: 'plain', pipeline: false },
])('workflow writes on a $mode pool', ({ mode, pipeline }) => {
  const schemaName = `flights_${mode}_${Date.now()}`;
  // A user-supplied pool: the store detects pipelining on the connections it checks out.
  const pool = new Pool({ connectionString, pipeline });
  const failing: { next?: RegExp } = {};
  const sent = recordSent(pool, failing);
  const store = new PostgresStore({ id: `flights-${mode}`, pool, schemaName });
  const owners = `"${schemaName}".${TABLE_WORKFLOW_RUN_OWNERS}`;
  let workflows: WorkflowsStorage;

  /** A run claimed by `owner-a` and then taken over by `owner-b`: `stale` is a's fence, `current` b's. */
  const takenOver = async (runId: string) => {
    const a = await workflows.claimRunOwnership({ runId, ownerId: 'owner-a', leaseMs: 60_000 });
    const b = await workflows.claimRunOwnership({ runId, ownerId: 'owner-b', leaseMs: 60_000, force: true });
    if (!a.acquired || !b.acquired) throw new Error('claim failed');
    return {
      stale: { runId, ownerId: 'owner-a', generation: a.record.generation },
      current: { runId, ownerId: 'owner-b', generation: b.record.generation },
    };
  };

  /**
   * `perTrip` round trips on a pipelined pool; on a plain one, `plain` statements one per round trip,
   * which is what `main` sends there. A flight sends some statements only in case they are needed
   * when they travel together, so `plain` can be fewer than the pipelined statements.
   */
  const expected = (perTrip: number[], plain = perTrip.reduce((sum, n) => sum + n, 0)) =>
    pipeline ? perTrip : Array<number>(plain).fill(1);
  /** The statement kinds of each round trip on a pipelined pool; one statement per round trip, in the same order, on a plain one. */
  const expectedKinds = (perTrip: string[][]) => (pipeline ? perTrip : perTrip.flat().map(kind => [kind]));
  /** Runs `write` and returns the round trips of its transaction. */
  const tripsOf = async (write: () => Promise<unknown>) => {
    sent.length = 0;
    await write();
    return sizes(roundTrips(sent));
  };
  const rejection = (promise: Promise<unknown>) =>
    promise.then(
      () => undefined,
      (error: unknown) => error,
    );

  /** A stored storage v2 run with `steps`. */
  const storedRun = async (steps: Record<string, StepResult<any, any, any, any>> = {}, status = 'running') => {
    const runId = `run-${randomUUID()}`;
    await workflows.writeWorkflowRunCheckpoint({
      workflowName,
      runId,
      header: header(runId, status),
      steps,
      state: {},
    });
    return runId;
  };

  beforeAll(async () => {
    await store.init();
    workflows = (await store.getStore('workflows'))!;
    await store.db.none(`CREATE TABLE "${schemaName}".flight_scratch (id int PRIMARY KEY)`);
  });

  beforeEach(() => {
    sent.length = 0;
    failing.next = undefined;
  });

  afterAll(async () => {
    try {
      await store.db.none(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    } finally {
      await store.close();
      // The store doesn't end a pool it was given.
      await pool.end();
    }
  });

  describe('a fence check as the first member of a flight', () => {
    const scratch = `"${schemaName}".flight_scratch`;

    it("rejects a stale writer's flight once, rolling back what went with the check or sending nothing behind it", async () => {
      const { stale } = await takenOver(`run-${randomUUID()}`);
      sent.length = 0;

      const { error, conflicts } = await inFenceScope(stale, () =>
        store.db.tx(t =>
          runFencedFlight(t, owners, stale, 'flightTest', () => [t.none(`INSERT INTO ${scratch} VALUES (1)`)]),
        ),
      );

      expect(isRunFenceConflictError(error)).toBe(true);
      expect(conflicts).toEqual([stale]);
      expect((await store.db.any(`SELECT id FROM ${scratch}`)).length).toBe(0);
      // The check and the insert behind it go out together on a pipelined connection, after BEGIN's
      // reply, since the flight writes; on a plain one the check runs alone first and the insert is
      // never sent, as without flights.
      expect(sizes(roundTrips(sent))).toEqual(pipeline ? [1, 2, 1] : [1, 1, 1]);
      expect(roundTrips(sent).at(-1)).toEqual(['ROLLBACK']);
    });

    // The flight throws the rejection first in position order, so the fence check must come first:
    // behind a statement the server fails, its conflict would be lost and onConflict would not fire.
    it("reports a stale writer's conflict, not the error of a statement that fails on the server", async () => {
      const { stale } = await takenOver(`run-${randomUUID()}`);
      sent.length = 0;

      const { error, conflicts } = await inFenceScope(stale, () =>
        store.db.tx(t =>
          runFencedFlight(t, owners, stale, 'flightTest', () => [
            t.none(`INSERT INTO ${scratch} VALUES (2)`),
            t.none('SELECT 1/0'),
          ]),
        ),
      );

      expect(isRunFenceConflictError(error)).toBe(true);
      expect(conflicts).toEqual([stale]);
      expect((await store.db.any(`SELECT id FROM ${scratch}`)).length).toBe(0);
    });

    it("returns only the results of the flight's own members for the current writer", async () => {
      const { current } = await takenOver(`run-${randomUUID()}`);
      sent.length = 0;

      // Only reads and locks before BEGIN is confirmed, so BEGIN may go with them.
      const results = await store.db.tx(
        t => runFencedFlight(t, owners, current, 'flightTest', () => [t.one<{ n: number }>('SELECT 7 AS n')] as const),
        { readOnlyUntilBegin: true },
      );

      expect(results).toEqual([{ n: 7 }]);
      expect(sizes(roundTrips(sent))).toEqual(pipeline ? [3, 1] : [1, 1, 1, 1]);
    });
  });

  describe('a guarded append', () => {
    it('starts a step in two round trips: fence, lock and guard read, then the append with COMMIT', async () => {
      const runId = await storedRun();
      const { current } = await takenOver(runId);

      const trips = await tripsOf(() =>
        workflows.appendWorkflowRunEntries({
          workflowName,
          runId,
          steps: { first: running('e1') },
          startGuard: { eventId: 'e1' },
          fence: current,
        }),
      );

      expect(trips).toEqual(expected([4, 2]));
      expect(kinds(roundTrips(sent))).toEqual(
        expectedKinds([
          ['BEGIN', 'fence', 'lock', 'read'],
          ['append', 'COMMIT'],
        ]),
      );
      const steps = await workflows.loadWorkflowRunSteps({ workflowName, runId, stepIds: ['first'] });
      expect(steps?.first).toMatchObject({ status: 'running', metadata: { startedBy: 'e1' } });
    });

    it('applies a header patch in two round trips', async () => {
      const runId = await storedRun();

      let result: Awaited<ReturnType<WorkflowsStorage['appendWorkflowRunEntries']>> = null;
      const trips = await tripsOf(async () => {
        result = await workflows.appendWorkflowRunEntries({
          workflowName,
          runId,
          steps: { first: succeeded('e1') },
          headerPatch: { status: 'success', expectedStatus: 'running' },
        });
      });

      expect(trips).toEqual(expected([2, 2]));
      expect(result).toMatchObject({ headerApplied: true, header: { status: 'success' } });
      expect((await workflows.loadWorkflowRunHeader({ workflowName, runId }))?.header.status).toBe('success');
    });

    it('throws missing for a run that is not stored, and writes nothing', async () => {
      const runId = `run-${randomUUID()}`;

      sent.length = 0;
      const error = await rejection(
        workflows.appendWorkflowRunEntries({
          workflowName,
          runId,
          steps: { first: running('e1') },
          startGuard: { eventId: 'e1' },
        }),
      );

      expect(isWorkflowStepConflictError(error) && error.reason).toBe('missing');
      // Plain: BEGIN, lock, ROLLBACK; the guard read goes with the lock only when they travel together.
      expect(sizes(roundTrips(sent))).toEqual(expected([3, 1], 3));
      expect(roundTrips(sent).at(-1)).toEqual(['ROLLBACK']);
      expect(await workflows.loadWorkflowRunHeader({ workflowName, runId })).toBeNull();
    });

    it('reads the whole run in a third round trip for a delivery that already completed', async () => {
      const runId = await storedRun({ first: succeeded('e1', 'kept') });

      sent.length = 0;
      const error = await rejection(
        workflows.appendWorkflowRunEntries({
          workflowName,
          runId,
          steps: { first: running('e1') },
          startGuard: { eventId: 'e1' },
        }),
      );

      expect(isWorkflowStepConflictError(error) && error.reason).toBe('completed');
      expect(isWorkflowStepConflictError(error) && error.storedSnapshot?.context.first).toMatchObject({
        output: 'kept',
      });
      expect(sizes(roundTrips(sent))).toEqual(expected([3, 1, 1]));
    });

    it("rejects a stale writer's append with one conflict, ahead of the guard's own rejection", async () => {
      // A run that isn't stored: the guard would throw missing, but the fence check comes first.
      const { stale } = await takenOver(`run-${randomUUID()}`);

      sent.length = 0;
      const { error, conflicts } = await inFenceScope(stale, () =>
        workflows.appendWorkflowRunEntries({
          workflowName,
          runId: stale.runId,
          steps: { first: running('e1') },
          startGuard: { eventId: 'e1' },
        }),
      );

      expect(isRunFenceConflictError(error)).toBe(true);
      expect(conflicts).toEqual([stale]);
      // Plain: BEGIN, the fence check alone, ROLLBACK.
      expect(sizes(roundTrips(sent))).toEqual(expected([4, 1], 3));
    });
  });

  describe('a continuing append', () => {
    it('starts a step and marks its predecessor in two round trips: fence, lock and guard read, then the append with COMMIT', async () => {
      const runId = await storedRun({ prev: succeeded('e0', 'kept') });
      const { current } = await takenOver(runId);

      const trips = await tripsOf(() =>
        workflows.appendWorkflowRunEntriesContinuing({
          workflowName,
          runId,
          steps: { next: running('e1') },
          startGuard: { eventId: 'e1' },
          continued: { stepId: 'prev', eventId: 'e0' },
          fence: current,
        }),
      );

      expect(trips).toEqual(expected([4, 2]));
      expect(kinds(roundTrips(sent))).toEqual(
        expectedKinds([
          ['BEGIN', 'fence', 'lock', 'read'],
          ['append', 'COMMIT'],
        ]),
      );
      const steps = await workflows.loadWorkflowRunSteps({ workflowName, runId, stepIds: ['prev', 'next'] });
      expect(steps?.next).toMatchObject({ status: 'running', metadata: { startedBy: 'e1' } });
      expect(steps?.prev).toMatchObject({ output: 'kept', metadata: { startedBy: 'e0', __continuationStarted: true } });
    });

    it('prunes a step by name in two round trips: lock and guard read, then the append with COMMIT', async () => {
      const runId = await storedRun({ first: succeeded('e1', 'kept') });

      const trips = await tripsOf(() =>
        workflows.appendWorkflowRunEntriesContinuing({
          workflowName,
          runId,
          steps: {},
          completionGuard: { eventId: 'e1', pruneOnly: true },
          continued: { stepId: 'first' },
        }),
      );

      expect(trips).toEqual(expected([3, 2]));
      expect(kinds(roundTrips(sent))).toEqual(
        expectedKinds([
          ['BEGIN', 'lock', 'read'],
          ['append', 'COMMIT'],
        ]),
      );
      const steps = await workflows.loadWorkflowRunSteps({ workflowName, runId, stepIds: ['first'] });
      expect(steps?.first).toMatchObject({
        output: 'kept',
        metadata: { startedBy: 'e1', __continuationStarted: true },
      });
    });

    it("rejects a stale writer's continuing append with one conflict", async () => {
      const runId = await storedRun({ prev: succeeded('e0') });
      const { stale } = await takenOver(runId);

      sent.length = 0;
      const { error, conflicts } = await inFenceScope(stale, () =>
        workflows.appendWorkflowRunEntriesContinuing({
          workflowName,
          runId,
          steps: { next: running('e1') },
          startGuard: { eventId: 'e1' },
          continued: { stepId: 'prev', eventId: 'e0' },
        }),
      );

      expect(isRunFenceConflictError(error)).toBe(true);
      expect(conflicts).toEqual([stale]);
      // Plain: BEGIN, the fence check alone, ROLLBACK.
      expect(sizes(roundTrips(sent))).toEqual(expected([4, 1], 3));
    });
  });

  describe('a step result merge', () => {
    it('merges in two round trips: fence, lock and step read, then the append with COMMIT', async () => {
      // A foreach step's output merges element by element with the stored one, which the first flight read.
      const runId = await storedRun({ first: succeeded('e1', ['a', null]) });
      const { current } = await takenOver(runId);

      let merged: Awaited<ReturnType<WorkflowsStorage['mergeWorkflowRunStepResult']>> = null;
      const trips = await tripsOf(async () => {
        merged = await workflows.mergeWorkflowRunStepResult({
          workflowName,
          runId,
          stepId: 'first',
          result: succeeded('e1', [null, 'b']),
          fence: current,
        });
      });

      expect(trips).toEqual(expected([4, 2]));
      expect(merged).toMatchObject({ result: { status: 'success', output: ['a', 'b'] } });
      const steps = await workflows.loadWorkflowRunSteps({ workflowName, runId, stepIds: ['first'] });
      expect(steps?.first).toEqual(merged!.result);
    });

    it('returns null for a run that is not stored, and sends no append', async () => {
      const runId = `run-${randomUUID()}`;
      let merged: unknown = 'not returned';
      const trips = await tripsOf(async () => {
        merged = await workflows.mergeWorkflowRunStepResult({
          workflowName,
          runId,
          stepId: 'first',
          result: succeeded('e1'),
        });
      });
      expect(merged).toBeNull();
      // Plain: BEGIN, lock, COMMIT; the step read goes with the lock only when they travel together.
      expect(trips).toEqual(expected([3, 1], 3));
    });

    it("rejects a stale writer's merge with one conflict and writes nothing", async () => {
      const runId = await storedRun({ first: succeeded('e1', 'kept') });
      const { stale } = await takenOver(runId);

      sent.length = 0;
      const { error, conflicts } = await inFenceScope(stale, () =>
        workflows.mergeWorkflowRunStepResult({
          workflowName,
          runId,
          stepId: 'first',
          result: succeeded('e1', 'stale'),
        }),
      );

      expect(isRunFenceConflictError(error)).toBe(true);
      expect(conflicts).toEqual([stale]);
      expect(sizes(roundTrips(sent))).toEqual(expected([4, 1], 3));
      const steps = await workflows.loadWorkflowRunSteps({ workflowName, runId, stepIds: ['first'] });
      expect(steps?.first).toMatchObject({ output: 'kept' });
    });
  });

  describe('a checkpoint', () => {
    const checkpoint = (runId: string, extra: Partial<Parameters<WorkflowsStorage['writeWorkflowRunCheckpoint']>[0]>) =>
      workflows.writeWorkflowRunCheckpoint({
        workflowName,
        runId,
        header: header(runId),
        steps: { first: succeeded('e1', 'new') },
        state: { n: 2 },
        ...extra,
      });
    const stateShared = async (runId: string) =>
      (
        await store.db.one<{ stateShared: boolean }>(
          `SELECT "stateShared" FROM "${schemaName}".mastra_workflow_runs WHERE workflow_name = $1 AND run_id = $2`,
          [workflowName, runId],
        )
      ).stateShared;

    // Its first flight holds the header upsert, a write, so BEGIN goes alone and is awaited first.
    it('writes in three round trips: BEGIN, fence and upsert, then the entries with COMMIT', async () => {
      const runId = await storedRun({ first: succeeded('e1', 'old') });
      const { current } = await takenOver(runId);

      expect(await tripsOf(() => checkpoint(runId, { fence: current }))).toEqual(expected([1, 2, 3]));
      expect(kinds(roundTrips(sent))).toEqual(
        expectedKinds([['BEGIN'], ['fence', 'upsert'], ['delete', 'insert', 'COMMIT']]),
      );
      const steps = await workflows.loadWorkflowRunSteps({ workflowName, runId, stepIds: ['first'] });
      expect(steps?.first).toMatchObject({ output: 'new' });
      expect(await workflows.loadWorkflowRunState({ workflowName, runId })).toEqual({ n: 2 });
    });

    it('writes nothing when expectedStatus rejects it, and sends no entries', async () => {
      const runId = await storedRun({ first: succeeded('e1', 'old') }, 'success');

      let result: unknown = 'not returned';
      const trips = await tripsOf(async () => {
        result = await checkpoint(runId, { expectedStatus: 'running' });
      });

      expect(result).toBeNull();
      // BEGIN, the upsert, then COMMIT: no DELETE or INSERT of entries.
      expect(trips).toEqual(expected([1, 1, 1]));
      expect(roundTrips(sent).at(-1)).toEqual(['COMMIT']);
      expect((await workflows.loadWorkflowRunHeader({ workflowName, runId }))?.header.status).toBe('success');
      const steps = await workflows.loadWorkflowRunSteps({ workflowName, runId, stepIds: ['first'] });
      expect(steps?.first).toMatchObject({ output: 'old' });
    });

    describe('that builds on the state of another run', () => {
      const baseRun = async () => {
        const runId = `base-${randomUUID()}`;
        const { lastSeq } = (await checkpoint(runId, { steps: {}, state: { n: 1 } }))!;
        return { runId, stateBase: { workflowName, runId, seq: lastSeq } };
      };

      it('writes in four round trips: BEGIN, base lock and upsert, base update and check, then the entries', async () => {
        const base = await baseRun();
        const runId = `run-${randomUUID()}`;

        const trips = await tripsOf(() => checkpoint(runId, { state: undefined, stateBase: base.stateBase }));

        expect(trips).toEqual(expected([1, 2, 2, 3]));
        expect(kinds(roundTrips(sent))).toEqual(
          expectedKinds([['BEGIN'], ['lock', 'upsert'], ['update', 'read'], ['delete', 'insert', 'COMMIT']]),
        );
        expect(await stateShared(base.runId)).toBe(true);
        expect(await workflows.loadWorkflowRunState({ workflowName, runId })).toEqual({ n: 1 });
      });

      it('sends neither the base update nor the entries when expectedStatus rejects it', async () => {
        const base = await baseRun();
        const runId = await storedRun({}, 'success');

        let result: unknown = 'not returned';
        const trips = await tripsOf(async () => {
          result = await checkpoint(runId, { state: undefined, stateBase: base.stateBase, expectedStatus: 'running' });
        });

        expect(result).toBeNull();
        expect(trips).toEqual(expected([1, 2, 1]));
        expect(await stateShared(base.runId)).toBe(false);
      });

      it('rolls back when the version it builds on is not stored', async () => {
        const base = await baseRun();
        const runId = `run-${randomUUID()}`;

        sent.length = 0;
        const error = await rejection(
          checkpoint(runId, { state: undefined, stateBase: { ...base.stateBase, seq: base.stateBase.seq + 5 } }),
        );

        expect(String((error as { cause?: unknown }).cause ?? error)).toMatch(/which is not stored/);
        expect(sizes(roundTrips(sent))).toEqual(expected([1, 2, 2, 1]));
        expect(roundTrips(sent).at(-1)).toEqual(['ROLLBACK']);
        expect(await workflows.loadWorkflowRunHeader({ workflowName, runId })).toBeNull();
        expect(await stateShared(base.runId)).toBe(false);
      });
    });

    it("rejects a stale writer's checkpoint with one conflict and leaves the run unwritten", async () => {
      const { stale } = await takenOver(`run-${randomUUID()}`);

      sent.length = 0;
      const { error, conflicts } = await inFenceScope(stale, () => checkpoint(stale.runId, {}));

      expect(isRunFenceConflictError(error)).toBe(true);
      expect(conflicts).toEqual([stale]);
      expect(sizes(roundTrips(sent))).toEqual(expected([1, 2, 1], 3));
      expect(await workflows.loadWorkflowRunHeader({ workflowName, runId: stale.runId })).toBeNull();
    });
  });

  describe('a header update', () => {
    it('updates in two round trips: fence and lock, then the UPDATE with COMMIT', async () => {
      const runId = await storedRun();
      const { current } = await takenOver(runId);

      let updated: Awaited<ReturnType<WorkflowsStorage['updateWorkflowRunHeader']>>;
      const trips = await tripsOf(async () => {
        updated = await workflows.updateWorkflowRunHeader({
          workflowName,
          runId,
          opts: { status: 'success', expectedStatus: 'running' },
          fence: current,
        });
      });

      expect(trips).toEqual(expected([3, 2]));
      // The fence check before the run lock: claim row first, then the run row, as a claim locks them.
      expect(kinds(roundTrips(sent))).toEqual(
        expectedKinds([
          ['BEGIN', 'fence', 'lock'],
          ['update', 'COMMIT'],
        ]),
      );
      expect(updated!).toMatchObject({ header: { status: 'success' } });
      expect((await workflows.loadWorkflowRunHeader({ workflowName, runId }))?.header.status).toBe('success');
    });

    it('sends no UPDATE for a run that is not stored', async () => {
      let updated: unknown = 'not returned';
      const trips = await tripsOf(async () => {
        updated = await workflows.updateWorkflowRunHeader({
          workflowName,
          runId: `run-${randomUUID()}`,
          opts: { status: 'failed' },
        });
      });

      expect(updated).toBeUndefined();
      expect(kinds(roundTrips(sent))).toEqual(expectedKinds([['BEGIN', 'lock'], ['COMMIT']]));
    });

    it('sends no UPDATE when expectedStatus does not match', async () => {
      const runId = await storedRun({}, 'success');

      let updated: unknown = 'not returned';
      const trips = await tripsOf(async () => {
        updated = await workflows.updateWorkflowRunHeader({
          workflowName,
          runId,
          opts: { status: 'failed', expectedStatus: 'running' },
        });
      });

      expect(updated).toBeUndefined();
      expect(trips).toEqual(expected([2, 1]));
      expect((await workflows.loadWorkflowRunHeader({ workflowName, runId }))?.header.status).toBe('success');
    });

    it("rejects a stale writer's update with one conflict", async () => {
      const runId = await storedRun();
      const { stale } = await takenOver(runId);

      sent.length = 0;
      const { error, conflicts } = await inFenceScope(stale, () =>
        workflows.updateWorkflowRunHeader({ workflowName, runId, opts: { status: 'failed' } }),
      );

      expect(isRunFenceConflictError(error)).toBe(true);
      expect(conflicts).toEqual([stale]);
      expect(sizes(roundTrips(sent))).toEqual(expected([3, 1], 3));
      expect((await workflows.loadWorkflowRunHeader({ workflowName, runId }))?.header.status).toBe('running');
    });
  });

  describe('a run ownership claim', () => {
    const claim = (runId: string, ownerId: string, force = false) =>
      workflows.claimRunOwnership({ runId, ownerId, leaseMs: 60_000, force });

    it('takes a first claim in three round trips: lock, insert, COMMIT', async () => {
      const runId = `run-${randomUUID()}`;
      let result: Awaited<ReturnType<WorkflowsStorage['claimRunOwnership']>> | undefined;
      const trips = await tripsOf(async () => {
        result = await claim(runId, 'owner-a');
      });

      expect(trips).toEqual(expected([2, 1, 1]));
      expect(result).toMatchObject({ acquired: true, record: { ownerId: 'owner-a' } });
    });

    it('takes over a claimed run in two round trips: lock, then the update and the read with COMMIT', async () => {
      const runId = `run-${randomUUID()}`;
      const first = await claim(runId, 'owner-a');

      let result: Awaited<ReturnType<WorkflowsStorage['claimRunOwnership']>> | undefined;
      const trips = await tripsOf(async () => {
        result = await claim(runId, 'owner-b', true);
      });

      // Plain: BEGIN, lock, UPDATE, COMMIT; the owner read goes with the UPDATE only when they travel together.
      expect(trips).toEqual(expected([2, 3], 4));
      expect(result).toMatchObject({
        acquired: true,
        record: { ownerId: 'owner-b', generation: first.record!.generation + 1 },
      });
      expect(await workflows.getRunOwnership({ runId })).toMatchObject({ ownerId: 'owner-b' });
    });

    it('returns the current owner of a live claim it refuses, in the same two round trips', async () => {
      const runId = `run-${randomUUID()}`;
      const first = await claim(runId, 'owner-a');

      let result: Awaited<ReturnType<WorkflowsStorage['claimRunOwnership']>> | undefined;
      const trips = await tripsOf(async () => {
        result = await claim(runId, 'owner-b');
      });

      expect(trips).toEqual(expected([2, 3]));
      expect(result).toEqual({ acquired: false, record: first.record });
    });
  });

  describe('a storage v2 state update', () => {
    it('updates in three round trips: fence and lock, the UPDATE, then COMMIT', async () => {
      const runId = await storedRun({ first: succeeded('e1') });
      const { current } = await takenOver(runId);

      let updated: Awaited<ReturnType<WorkflowsStorage['updateWorkflowState']>>;
      const trips = await tripsOf(async () => {
        updated = await workflows.updateWorkflowState({
          workflowName,
          runId,
          opts: { status: 'success' },
          fence: current,
          storageVersion: 2,
        });
      });

      expect(trips).toEqual(expected([3, 1, 1]));
      expect(updated!).toMatchObject({ status: 'success', context: { first: { status: 'success' } } });
    });

    it('sends no UPDATE for a run that is not stored', async () => {
      let updated: unknown = 'not returned';
      const trips = await tripsOf(async () => {
        updated = await workflows.updateWorkflowState({
          workflowName,
          runId: `run-${randomUUID()}`,
          opts: { status: 'failed' },
          storageVersion: 2,
        });
      });

      expect(updated).toBeUndefined();
      expect(kinds(roundTrips(sent))).toEqual(expectedKinds([['BEGIN', 'lock'], ['COMMIT']]));
    });

    it("rejects a stale writer's update with one conflict", async () => {
      const runId = await storedRun();
      const { stale } = await takenOver(runId);

      sent.length = 0;
      const { error, conflicts } = await inFenceScope(stale, () =>
        workflows.updateWorkflowState({ workflowName, runId, opts: { status: 'failed' }, storageVersion: 2 }),
      );

      expect(isRunFenceConflictError(error)).toBe(true);
      expect(conflicts).toEqual([stale]);
      expect(sizes(roundTrips(sent))).toEqual(expected([3, 1], 3));
      expect((await workflows.loadWorkflowRunHeader({ workflowName, runId }))?.header.status).toBe('running');
    });
  });

  describe('a run delete', () => {
    it('deletes a storage v2 run in two round trips: fence and lock, then the DELETEs with COMMIT', async () => {
      const runId = await storedRun({ first: succeeded('e1') });
      const { current } = await takenOver(runId);

      const trips = await tripsOf(() =>
        workflows.deleteWorkflowRunById({ workflowName, runId, storageVersion: 2, fence: current }),
      );

      expect(trips).toEqual(expected([3, 3]));
      expect(kinds(roundTrips(sent))).toEqual(
        expectedKinds([
          ['BEGIN', 'fence', 'lock'],
          ['delete', 'delete', 'COMMIT'],
        ]),
      );
      expect(await workflows.loadWorkflowRunHeader({ workflowName, runId })).toBeNull();
    });

    it('deletes an unguarded run of either storage version in two round trips: lock, then the DELETEs with COMMIT', async () => {
      const runId = await storedRun({}, 'success');

      await tripsOf(() => workflows.deleteWorkflowRunById({ workflowName, runId }));

      expect(kinds(roundTrips(sent))).toEqual(
        expectedKinds([
          ['BEGIN', 'lock'],
          ['delete', 'delete', 'delete', 'COMMIT'],
        ]),
      );
      expect(await workflows.loadWorkflowRunHeader({ workflowName, runId })).toBeNull();
    });

    it('locks the v1 record of a guarded delete only after the run passed its guard', async () => {
      const runId = await storedRun({}, 'success');

      await tripsOf(() => workflows.deleteWorkflowRunById({ workflowName, runId, expectedStatus: 'success' }));

      // The run's two tables: there is no v1 record to delete.
      expect(kinds(roundTrips(sent))).toEqual(
        expectedKinds([['BEGIN', 'lock'], ['lock'], ['delete', 'delete', 'COMMIT']]),
      );
      expect(await workflows.loadWorkflowRunHeader({ workflowName, runId })).toBeNull();
    });

    it('deletes nothing and waits on no v1 record lock when the guard does not match', async () => {
      const runId = `run-${randomUUID()}`;
      await workflows.persistWorkflowSnapshot({
        workflowName,
        runId,
        snapshot: { ...header(runId, 'running'), context: {} } as never,
      });
      await workflows.writeWorkflowRunCheckpoint({
        workflowName,
        runId,
        header: header(runId, 'running'),
        steps: {},
        state: {},
      });
      // A store whose pool gives up on a lock after 200 ms, as a caller's pool may.
      const timingOut = new Pool({ connectionString, pipeline, options: '-c lock_timeout=200' });
      const timingOutStore = new PostgresStore({ id: `flights-${mode}-lock-timeout`, pool: timingOut, schemaName });
      const holder = await pool.connect();
      try {
        await timingOutStore.init();
        const timingOutWorkflows = (await timingOutStore.getStore('workflows'))!;
        await holder.query('BEGIN');
        await holder.query(
          `SELECT 1 FROM "${schemaName}".${TABLE_WORKFLOW_SNAPSHOT} WHERE run_id = $1 AND workflow_name = $2 FOR UPDATE`,
          [runId, workflowName],
        );

        await timingOutWorkflows.deleteWorkflowRunById({ workflowName, runId, expectedStatus: 'success' });
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined);
        holder.release();
        await timingOutStore.close();
        await timingOut.end();
      }
      expect(await workflows.loadWorkflowRunHeader({ workflowName, runId })).not.toBeNull();
      expect(await workflows.loadWorkflowSnapshot({ workflowName, runId })).not.toBeNull();
    });

    it('detaches the runs built on its state before the DELETEs go out with COMMIT', async () => {
      const base = `base-${randomUUID()}`;
      const { lastSeq } = (await workflows.writeWorkflowRunCheckpoint({
        workflowName,
        runId: base,
        header: header(base),
        steps: {},
        state: { n: 1 },
      }))!;
      const child = `child-${randomUUID()}`;
      await workflows.writeWorkflowRunCheckpoint({
        workflowName,
        runId: child,
        header: header(child),
        steps: {},
        stateBase: { workflowName, runId: base, seq: lastSeq },
      });

      const trips = await tripsOf(() =>
        workflows.deleteWorkflowRunById({ workflowName, runId: base, storageVersion: 2 }),
      );

      // BEGIN and the lock; the detach reads the children, the base's state, and rewrites the child's
      // entry, one statement at a time; then both DELETEs with COMMIT.
      expect(trips).toEqual(expected([2, 1, 1, 1, 3]));
      expect(await workflows.loadWorkflowRunHeader({ workflowName, runId: base })).toBeNull();
      expect(await workflows.loadWorkflowRunState({ workflowName, runId: child })).toEqual({ n: 1 });
    });

    it('deletes nothing when the guard does not match', async () => {
      const runId = await storedRun({}, 'running');

      const trips = await tripsOf(() =>
        workflows.deleteWorkflowRunById({ workflowName, runId, expectedStatus: 'success' }),
      );

      // BEGIN and the run lock, then COMMIT: the v1 record is never locked.
      expect(trips).toEqual(expected([2, 1]));
      expect(kinds(roundTrips(sent))).toEqual(expectedKinds([['BEGIN', 'lock'], ['COMMIT']]));
      expect(await workflows.loadWorkflowRunHeader({ workflowName, runId })).not.toBeNull();
    });

    it("rejects a stale writer's delete with one conflict", async () => {
      const runId = await storedRun();
      const { stale } = await takenOver(runId);

      sent.length = 0;
      const { error, conflicts } = await inFenceScope(stale, () =>
        workflows.deleteWorkflowRunById({ workflowName, runId, storageVersion: 2 }),
      );

      expect(isRunFenceConflictError(error)).toBe(true);
      expect(conflicts).toEqual([stale]);
      expect(sizes(roundTrips(sent))).toEqual(expected([3, 1], 3));
      expect(await workflows.loadWorkflowRunHeader({ workflowName, runId })).not.toBeNull();
    });
  });

  describe('dropping unused state entries', () => {
    const drafts = async (runId: string) =>
      (
        await store.db.one<{ n: number }>(
          `SELECT count(*)::int AS n FROM "${schemaName}".mastra_workflow_run_entries
           WHERE workflow_name = $1 AND run_id = $2 AND kind = 'state-draft'`,
          [workflowName, runId],
        )
      ).n;
    /** A run with a state draft no other run builds on, which is unused. */
    const runWithUnusedDraft = async () => {
      const runId = await storedRun();
      await workflows.appendWorkflowRunStateDraft({ workflowName, runId, state: { n: 1 } });
      const { lastSeq } = (await workflows.loadWorkflowRunHeader({ workflowName, runId }))!;
      return { runId, lastSeq };
    };

    it('drops them in two round trips: lock and reads, then the DELETE with COMMIT', async () => {
      const { runId, lastSeq } = await runWithUnusedDraft();
      expect(await drafts(runId)).toBe(1);

      const trips = await tripsOf(() =>
        workflows.dropUnusedStateEntries({ workflowName, runId, expectedLastSeq: lastSeq }),
      );

      expect(trips).toEqual(expected([4, 2]));
      // The reads after the run lock, so they see every reference committed before the lock was granted.
      expect(kinds(roundTrips(sent))).toEqual(
        expectedKinds([
          ['BEGIN', 'lock', 'read', 'read'],
          ['delete', 'COMMIT'],
        ]),
      );
      expect(await drafts(runId)).toBe(0);
    });

    it('sends no DELETE when the run was written since', async () => {
      const { runId, lastSeq } = await runWithUnusedDraft();

      const trips = await tripsOf(() =>
        workflows.dropUnusedStateEntries({ workflowName, runId, expectedLastSeq: lastSeq - 1 }),
      );

      // Plain: BEGIN, lock, COMMIT; the two reads go with the lock only when they travel together.
      expect(trips).toEqual(expected([4, 1], 3));
      expect(await drafts(runId)).toBe(1);
    });
  });

  // Without pipelining a flight stops at a statement the server fails, as when each statement is
  // awaited in turn, and sends nothing behind it. Pipelined, the statements behind it are already on
  // their way and fail with 25P02 on the server.
  describe('a statement that fails on the server', () => {
    /** The SQLSTATE of `error` or of an error in its `cause` chain. */
    const sqlStateOf = (error: unknown): string | undefined => {
      for (let current = error; current; current = (current as { cause?: unknown }).cause) {
        const code = (current as { code?: unknown }).code;
        if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
      }
      return undefined;
    };
    const checkpoint = (runId: string, extra: Partial<Parameters<WorkflowsStorage['writeWorkflowRunCheckpoint']>[0]>) =>
      workflows.writeWorkflowRunCheckpoint({
        workflowName,
        runId,
        header: header(runId),
        steps: { first: succeeded('e1', 'new') },
        state: { n: 2 },
        ...extra,
      });

    it("stops a checkpoint's entries at a failed DELETE", async () => {
      const runId = await storedRun({ first: succeeded('e1', 'old') });
      failing.next = /^DELETE FROM \S*mastra_workflow_run_entries\b/;
      sent.length = 0;

      const error = await rejection(checkpoint(runId, {}));

      expect(sqlStateOf(error)).toBe('22012');
      expect(kinds(roundTrips(sent))).toEqual(
        pipeline
          ? [['BEGIN'], ['upsert'], ['delete', 'insert', 'COMMIT']]
          : [['BEGIN'], ['upsert'], ['delete'], ['ROLLBACK']],
      );
      const steps = await workflows.loadWorkflowRunSteps({ workflowName, runId, stepIds: ['first'] });
      expect(steps?.first).toMatchObject({ output: 'old' });
    });

    it('stops a checkpoint on a state base at a failed base lock', async () => {
      const baseId = `base-${randomUUID()}`;
      const { lastSeq } = (await checkpoint(baseId, { steps: {}, state: { n: 1 } }))!;
      const runId = `run-${randomUUID()}`;
      failing.next = /FOR KEY SHARE$/;
      sent.length = 0;

      const error = await rejection(
        checkpoint(runId, { state: undefined, stateBase: { workflowName, runId: baseId, seq: lastSeq } }),
      );

      expect(sqlStateOf(error)).toBe('22012');
      expect(kinds(roundTrips(sent))).toEqual(
        pipeline ? [['BEGIN'], ['lock', 'upsert'], ['ROLLBACK']] : [['BEGIN'], ['lock'], ['ROLLBACK']],
      );
      expect(await workflows.loadWorkflowRunHeader({ workflowName, runId })).toBeNull();
    });

    it('stops dropping unused state entries at a failed entries read', async () => {
      const runId = await storedRun();
      await workflows.appendWorkflowRunStateDraft({ workflowName, runId, state: { n: 1 } });
      const { lastSeq } = (await workflows.loadWorkflowRunHeader({ workflowName, runId }))!;
      failing.next = /^SELECT seq, kind, payload/;
      sent.length = 0;

      // It logs the failure and returns.
      await workflows.dropUnusedStateEntries({ workflowName, runId, expectedLastSeq: lastSeq });

      expect(kinds(roundTrips(sent))).toEqual(
        pipeline ? [['BEGIN', 'lock', 'read', 'read'], ['ROLLBACK']] : [['BEGIN'], ['lock'], ['read'], ['ROLLBACK']],
      );
    });

    it("stops a run delete's DELETEs at the first one that fails", async () => {
      const runId = await storedRun({ first: succeeded('e1') });
      failing.next = /^DELETE FROM \S*mastra_workflow_runs\b/;
      sent.length = 0;

      const error = await rejection(workflows.deleteWorkflowRunById({ workflowName, runId, storageVersion: 2 }));

      expect(sqlStateOf(error)).toBe('22012');
      expect(kinds(roundTrips(sent))).toEqual(
        pipeline
          ? [
              ['BEGIN', 'lock'],
              ['delete', 'delete', 'COMMIT'],
            ]
          : [['BEGIN'], ['lock'], ['delete'], ['ROLLBACK']],
      );
      expect(await workflows.loadWorkflowRunHeader({ workflowName, runId })).not.toBeNull();
    });
  });
});

// CI runs no job with PG_TEST_PIPELINE, so the shared workflows, run fencing and step guard suites
// run here once more on pipelined connections. The other files cover the plain ones.
describe('Postgres workflows conformance on pipelined connections', () => {
  const schemaName = `flights_conformance_${Date.now()}`;
  const config = { ...TEST_CONFIG, pipeline: true, schemaName } as typeof TEST_CONFIG;
  const storage = new PostgresStore({ ...config, id: 'flights-conformance' });
  // The step guard suite races writes across a second store, standing in for another process.
  const peerStorage = new PostgresStore({ ...config, id: 'flights-conformance-peer' });

  beforeAll(async () => {
    await storage.init();
    await peerStorage.init();
    const client = await storage.pool.connect();
    client.release();
    expect(client.pipeline).toBe(true);
  });

  afterAll(async () => {
    try {
      await storage.db.none(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    } finally {
      await Promise.all([storage.close(), peerStorage.close()]);
    }
  });

  createWorkflowsTests({ storage });
  createRunFencingTests({ storage });
  createWorkflowStepGuardTests({ storage, peerStorage });
});

/**
 * The methods that pass `readOnlyUntilBegin` promise that nothing they send before `BEGIN` is
 * confirmed writes; the client can't check it. Behind a `BEGIN` the server refuses, what was sent
 * runs outside any transaction, so a write there would persist while the method reports failure.
 */
describe('workflow writes behind a BEGIN the server refuses, on a pipelined pool', () => {
  const schemaName = `flights_failed_begin_${Date.now()}`;
  const setupStore = new PostgresStore({ id: 'flights-failed-begin-setup', connectionString, schemaName });
  let setup: WorkflowsStorage;
  // A live session does not refuse a plain BEGIN, so the failing pool sends one the server rejects.
  const brokenBegin = 'BEGIN ISOLATION LEVEL no_such_level';

  /**
   * A pipelined pool of one connection that sends `brokenBegin` for `BEGIN` and records the other
   * statements its connection is asked to send. `pid` is that connection's backend.
   */
  const failingStore = () => {
    const pool = new Pool({ connectionString, pipeline: true, max: 1 });
    const sent: string[] = [];
    const backend: { pid?: number; brokenBegins: number } = { brokenBegins: 0 };
    pool.on('connect', client => {
      client.on('error', () => undefined);
      backend.pid = (client as unknown as { processID: number }).processID;
      const query = client.query.bind(client) as (...args: unknown[]) => unknown;
      (client as { query: unknown }).query = (...args: unknown[]) => {
        if (args[0] === 'BEGIN') {
          backend.brokenBegins++;
          return query(brokenBegin, ...args.slice(1));
        }
        sent.push(typeof args[0] === 'string' ? args[0].trim() : '');
        return query(...args);
      };
    });
    const store = new PostgresStore({ id: 'flights-failed-begin', pool, schemaName, disableInit: true });
    return { pool, store, sent, backend };
  };

  /** Every row of the schema's workflow tables, to compare before and after. */
  const storedRows = async () =>
    setupStore.db.one(
      `SELECT
         (SELECT json_agg(r ORDER BY r.run_id) FROM "${schemaName}".mastra_workflow_runs r) AS runs,
         (SELECT json_agg(e ORDER BY e.run_id, e.seq) FROM "${schemaName}".mastra_workflow_run_entries e) AS entries,
         (SELECT json_agg(o ORDER BY o."runId") FROM "${schemaName}".${TABLE_WORKFLOW_RUN_OWNERS} o) AS owners,
         (SELECT json_agg(s ORDER BY s.run_id) FROM "${schemaName}".mastra_workflow_snapshot s) AS snapshots`,
    );

  /** A stored run with a first step, claimed by one owner. */
  const claimedRun = async () => {
    const runId = `run-${randomUUID()}`;
    await setup.writeWorkflowRunCheckpoint({
      workflowName,
      runId,
      header: header(runId, 'success'),
      steps: { first: succeeded('e1', ['a', null]) },
      state: {},
    });
    const claim = await setup.claimRunOwnership({ runId, ownerId: 'owner', leaseMs: 60_000 });
    if (!claim.acquired) throw new Error('claim failed');
    return { runId, fence: { runId, ownerId: 'owner', generation: claim.record.generation } };
  };

  beforeAll(async () => {
    await setupStore.init();
    setup = (await setupStore.getStore('workflows'))!;
  });

  afterAll(async () => {
    try {
      await setupStore.db.none(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    } finally {
      await setupStore.close();
    }
  });

  type Write = (w: WorkflowsStorage, run: { runId: string; fence: RunFence }) => Promise<unknown>;
  const dropUnused: Write = async (w, { runId }) => {
    const { lastSeq } = (await setup.loadWorkflowRunHeader({ workflowName, runId }))!;
    return w.dropUnusedStateEntries({ workflowName, runId, expectedLastSeq: lastSeq });
  };
  const promised: [string, Write][] = [
    [
      'a guarded append',
      (w, { runId, fence }) =>
        w.appendWorkflowRunEntries({
          workflowName,
          runId,
          steps: { second: running('e2') },
          startGuard: { eventId: 'e2' },
          fence,
        }),
    ],
    [
      'an append with a header patch',
      (w, { runId }) =>
        w.appendWorkflowRunEntries({ workflowName, runId, steps: { second: succeeded('e2') }, headerPatch: {} }),
    ],
    [
      'a step result merge',
      (w, { runId, fence }) =>
        w.mergeWorkflowRunStepResult({
          workflowName,
          runId,
          stepId: 'first',
          result: succeeded('e1', [null, 'b']),
          fence,
        }),
    ],
    [
      'a header update',
      (w, { runId, fence }) => w.updateWorkflowRunHeader({ workflowName, runId, opts: { status: 'failed' }, fence }),
    ],
    [
      'a claim of a claimed run',
      (w, { runId }) => w.claimRunOwnership({ runId, ownerId: 'taker', leaseMs: 60_000, force: true }),
    ],
    ['a first claim', w => w.claimRunOwnership({ runId: `run-${randomUUID()}`, ownerId: 'owner', leaseMs: 60_000 })],
    [
      'a storage v2 state update',
      (w, { runId, fence }) =>
        w.updateWorkflowState({ workflowName, runId, opts: { status: 'failed' }, fence, storageVersion: 2 }),
    ],
    [
      'a guarded delete',
      (w, { runId, fence }) => w.deleteWorkflowRunById({ workflowName, runId, expectedStatus: 'success', fence }),
    ],
    ['dropping unused state entries', dropUnused],
  ];
  // Its first flight holds the header upsert, so it must not send anything before BEGIN is confirmed.
  const awaited: [string, Write][] = [
    [
      'a checkpoint',
      (w, { runId, fence }) =>
        w.writeWorkflowRunCheckpoint({
          workflowName,
          runId,
          header: header(runId, 'failed'),
          steps: {},
          state: { n: 1 },
          fence,
        }),
    ],
  ];

  /** Runs `write` on a failing store and returns what its connection sent behind BEGIN, once all of it ran. */
  const behindRefusedBegin = async (write: Write) => {
    const run = await claimedRun();
    await setup.appendWorkflowRunStateDraft({ workflowName, runId: run.runId, state: { unused: true } });
    const { pool, store, sent, backend } = failingStore();
    try {
      const before = await storedRows();
      const failed = await write((await store.getStore('workflows'))!, run).then(
        () => false,
        () => true,
      );
      // dropUnusedStateEntries logs its failures instead of throwing them.
      expect(failed).toBe(write !== dropUnused);
      // A live backend got the refused BEGIN, so the write failed there and not on connecting.
      expect(backend.pid).toBeGreaterThan(0);
      expect(backend.brokenBegins).toBe(1);
      // The failed BEGIN destroys the connection; the server runs what it already received before
      // its backend exits, so once the backend is gone, every statement sent behind BEGIN has run.
      await vi.waitFor(
        async () =>
          expect(
            (await setupStore.db.oneOrNone('SELECT 1 FROM pg_stat_activity WHERE pid = $1', [backend.pid])) ?? null,
          ).toBeNull(),
        { timeout: 5_000, interval: 20 },
      );
      expect(await storedRows()).toEqual(before);
      return sent;
    } finally {
      await pool.end();
    }
  };

  it.each(promised)('%s sends only SELECTs behind BEGIN and writes nothing', async (_, write) => {
    const sent = await behindRefusedBegin(write);
    // It did send its first flight early, and that flight only reads and locks.
    expect(sent.length).toBeGreaterThan(0);
    for (const sql of sent) expect(sql).toMatch(/^SELECT\b/);
  });

  it.each(awaited)('%s sends nothing behind BEGIN', async (_, write) => {
    const sent = await behindRefusedBegin(write);
    for (const sql of sent) expect(sql).toMatch(/^SELECT\b/);
    expect(sent).toEqual([]);
  });
});
