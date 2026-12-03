import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { isRunFenceConflictError, setRunFenceContext, TABLE_WORKFLOW_RUN_OWNERS } from '@mastra/core/storage';
import type { RunFence, RunFenceScope, WorkflowsStorage } from '@mastra/core/storage';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PostgresStore } from '../..';
import { runFencedFlight } from '../../db/run-fencing';
import { connectionString } from '../../test-utils';

/** A statement as a connection was asked to send it, and how many earlier ones on it were still unanswered. */
type Sent = { client: PoolClient; sql: string; unanswered: number };

/**
 * Records what each connection of `pool` is asked to send. A statement sent while an earlier one on
 * the same connection is unanswered travels in the same round trip, which only a pipelined
 * connection does. Wraps `client.query` in both its forms, since `pool.query` passes a callback.
 */
function recordSent(pool: Pool): Sent[] {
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
  const sent = recordSent(pool);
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

  beforeAll(async () => {
    await store.init();
    workflows = (await store.getStore('workflows'))!;
    await store.db.none(`CREATE TABLE "${schemaName}".flight_scratch (id int PRIMARY KEY)`);
  });

  beforeEach(() => {
    sent.length = 0;
  });

  afterAll(async () => {
    try {
      await store.db.none(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    } finally {
      await store.close();
    }
  });

  describe('a fence check as the first member of a flight', () => {
    const scratch = `"${schemaName}".flight_scratch`;

    it("rejects a stale writer's flight once and rolls back the statements sent with it", async () => {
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
      // The check and the insert behind it go out together on a pipelined connection.
      expect(sizes(roundTrips(sent))).toEqual(pipeline ? [3, 1] : [1, 1, 1, 1]);
      expect(roundTrips(sent).at(-1)).toEqual(['ROLLBACK']);
    });

    it("returns only the results of the flight's own members for the current writer", async () => {
      const { current } = await takenOver(`run-${randomUUID()}`);
      sent.length = 0;

      const results = await store.db.tx(t =>
        runFencedFlight(t, owners, current, 'flightTest', () => [t.one<{ n: number }>('SELECT 7 AS n')] as const),
      );

      expect(results).toEqual([{ n: 7 }]);
      expect(sizes(roundTrips(sent))).toEqual(pipeline ? [3, 1] : [1, 1, 1, 1]);
    });
  });
});
