import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from '@libsql/client';
import type { ClaimRunOwnershipResult, RunOwnershipRecord } from '@mastra/core/storage';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SqliteClient, SqliteStatement, SqliteTransaction } from '../../db/client';
import { WorkflowsLibSQL } from './index';

const LEASE_MS = 60_000;
const isOwnerRead = ({ sql }: SqliteStatement) =>
  sql.trimStart().startsWith('SELECT generation, ownerId, leaseExpiresAt, updatedAt,') && sql.includes('run_owners');
const isOwnerMutation = ({ sql }: SqliteStatement) =>
  (sql.trimStart().startsWith('INSERT INTO') || sql.trimStart().startsWith('UPDATE')) && sql.includes('run_owners');

type Deferred = { reached: Promise<void>; release: () => void };

/** Pauses after the old transaction's first owner statement, or after the fixed batch's response. */
function instrumentOwnershipResponses(client: SqliteClient) {
  let pending: (Deferred & { markReached: () => void }) | undefined;
  let batches = 0;
  let transactions = 0;

  const pause = () => {
    if (!pending) return;
    const current = pending;
    pending = undefined;
    current.markReached();
    return current.reached;
  };
  const wrapExecute = (execute: SqliteClient['execute']) => async (statement: string | SqliteStatement) => {
    const result = await execute(statement);
    const normalized = typeof statement === 'string' ? { sql: statement } : statement;
    if (isOwnerRead(normalized) || isOwnerMutation(normalized)) await pause();
    return result;
  };
  const proxy = new Proxy(client, {
    get(target, property) {
      if (property === 'execute') return wrapExecute(target.execute.bind(target));
      if (property === 'transaction') {
        return async (mode?: 'write' | 'read' | 'deferred') => {
          transactions++;
          const transaction = await target.transaction(mode);
          return new Proxy(transaction, {
            get(tx, txProperty) {
              if (txProperty === 'execute') return wrapExecute(tx.execute.bind(tx));
              const value = Reflect.get(tx, txProperty, tx);
              return typeof value === 'function' ? value.bind(tx) : value;
            },
          }) satisfies SqliteTransaction;
        };
      }
      if (property === 'batch') {
        return async (statements: SqliteStatement[], mode?: 'write' | 'read' | 'deferred') => {
          const results = await target.batch(statements, mode);
          if (mode === 'write' && statements.some(isOwnerMutation)) {
            batches++;
            await pause();
          }
          return results;
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  return {
    client: proxy,
    pauseNextOwnershipOperation(): Deferred {
      let markReached!: () => void;
      let release!: () => void;
      const reachedSignal = new Promise<void>(resolve => (markReached = resolve));
      const released = new Promise<void>(resolve => (release = resolve));
      pending = { reached: released, release, markReached };
      return { reached: reachedSignal, release };
    },
    writeBatches: () => batches,
    interactiveTransactions: () => transactions,
  };
}

async function settleAfterProbe<T>(operation: Promise<T>, pause: Deferred, probe: () => Promise<unknown>): Promise<T> {
  const result = operation.then(
    value => ({ ok: true as const, value }),
    error => ({ ok: false as const, error }),
  );
  await pause.reached;
  try {
    await expect(probe()).resolves.toBeDefined();
  } finally {
    pause.release();
  }
  const settled = await result;
  if (!settled.ok) throw settled.error;
  return settled.value;
}

function expectClaimed(result: ClaimRunOwnershipResult, ownerId: string): RunOwnershipRecord {
  expect(result.acquired).toBe(true);
  if (!result.acquired) throw new Error('Expected the claim to be acquired');
  expect(result.record.ownerId).toBe(ownerId);
  return result.record;
}

describe('WorkflowsLibSQL ownership request atomicity', () => {
  let directory: string;
  let instrumented: ReturnType<typeof instrumentOwnershipResponses>;
  let workflows: WorkflowsLibSQL;
  let independent: SqliteClient;

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'libsql-ownership-atomicity-'));
    const url = `file:${join(directory, 'db.sqlite')}`;
    const raw = createClient({ url });
    await raw.execute('PRAGMA journal_mode=WAL');
    instrumented = instrumentOwnershipResponses(raw);
    workflows = new WorkflowsLibSQL({ client: instrumented.client });
    await workflows.init();
    independent = createClient({ url });
    await independent.execute('PRAGMA busy_timeout = 0');
    await independent.execute('CREATE TABLE unrelated (id INTEGER)');
  });

  afterEach(() => {
    independent.close();
    instrumented.client.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const independentWrite = () => independent.execute('INSERT INTO unrelated (id) VALUES (1)');

  it('does not hold the writer lock while a claim awaits its client response', async () => {
    const pause = instrumented.pauseNextOwnershipOperation();
    const claimed = await settleAfterProbe(
      workflows.claimRunOwnership({ runId: 'claim-lock', ownerId: 'a', leaseMs: LEASE_MS }),
      pause,
      independentWrite,
    );

    expect(claimed.acquired).toBe(true);
    expect(instrumented.writeBatches()).toBe(1);
    expect(instrumented.interactiveTransactions()).toBe(0);
  });

  it('does not hold the writer lock while a renewal awaits its client response', async () => {
    const initial = expectClaimed(
      await workflows.claimRunOwnership({ runId: 'renew-lock', ownerId: 'a', leaseMs: LEASE_MS }),
      'a',
    );
    const pause = instrumented.pauseNextOwnershipOperation();
    const renewed = await settleAfterProbe(
      workflows.renewRunOwnership({
        runId: initial.runId,
        generation: initial.generation,
        ownerId: initial.ownerId,
        leaseMs: LEASE_MS * 2,
      }),
      pause,
      independentWrite,
    );

    expect(renewed.renewed).toBe(true);
    expect(instrumented.writeBatches()).toBe(2);
    expect(instrumented.interactiveTransactions()).toBe(0);
  });
});

describe('WorkflowsLibSQL ownership contracts', () => {
  let directory: string;
  let clients: SqliteClient[];
  let workflows: WorkflowsLibSQL[];

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'libsql-ownership-contracts-'));
    const url = `file:${join(directory, 'db.sqlite')}`;
    clients = [createClient({ url }), createClient({ url })];
    await clients[0]!.execute('PRAGMA journal_mode=WAL');
    workflows = clients.map(client => new WorkflowsLibSQL({ client }));
    await workflows[0]!.init();
  });

  afterEach(() => {
    for (const client of clients) client.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const claim = (store: WorkflowsLibSQL, runId: string, ownerId: string, extra = {}) =>
    store.claimRunOwnership({ runId, ownerId, leaseMs: LEASE_MS, ...extra });

  it('lets only one expected-generation-zero claimer acquire an unowned run', async () => {
    const results = await Promise.all([
      claim(workflows[0]!, 'first-race', 'a', { expectedGeneration: 0 }),
      claim(workflows[1]!, 'first-race', 'b', { expectedGeneration: 0 }),
    ]);
    const winners = results.filter(result => result.acquired);
    const losers = results.filter(result => !result.acquired);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0]!.record).toEqual(winners[0]!.record);
  });

  it('lets only one forced claimer advance a generation observed by both', async () => {
    const first = expectClaimed(await claim(workflows[0]!, 'forced-race', 'a'), 'a');
    const results = await Promise.all([
      claim(workflows[0]!, 'forced-race', 'b', { force: true, expectedGeneration: first.generation }),
      claim(workflows[1]!, 'forced-race', 'c', { force: true, expectedGeneration: first.generation }),
    ]);
    const winners = results.filter(result => result.acquired);
    const losers = results.filter(result => !result.acquired);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(winners[0]!.record.generation).toBe(first.generation + 1);
    expect(losers[0]!.record).toEqual(winners[0]!.record);
  });

  it('refuses ordinary and generation-mismatched claims without changing the live record', async () => {
    const first = expectClaimed(await claim(workflows[0]!, 'refusals', 'a'), 'a');
    const ordinary = await claim(workflows[1]!, 'refusals', 'b');
    expect(ordinary).toEqual({ acquired: false, record: first });

    const forced = expectClaimed(
      await claim(workflows[1]!, 'refusals', 'b', { force: true, expectedGeneration: first.generation }),
      'b',
    );
    expect(forced.generation).toBe(first.generation + 1);
    const stale = await claim(workflows[0]!, 'refusals', 'c', {
      force: true,
      expectedGeneration: first.generation,
    });
    expect(stale).toEqual({ acquired: false, record: forced });
    expect(await workflows[0]!.getRunOwnership({ runId: 'refusals' })).toEqual(forced);
  });

  it('distinguishes a missing first claim from an unexpected positive generation', async () => {
    const missing = await claim(workflows[0]!, 'missing-positive', 'a', { expectedGeneration: 4 });
    expect(missing).toEqual({ acquired: false, record: null });
    expect(await workflows[0]!.getRunOwnership({ runId: 'missing-positive' })).toBeNull();

    const first = expectClaimed(await claim(workflows[0]!, 'missing-zero', 'a', { expectedGeneration: 0 }), 'a');
    const before = Date.now();
    expect(first.generation).toBeGreaterThanOrEqual(Math.max(1, before - 5_000));
    expect(first.leaseExpiresAt!.getTime()).toBeGreaterThan(Date.now());
    expect(first.updatedAt!.getTime()).toBeGreaterThan(0);
  });

  it('permits reacquisition of expired and released leases with the next generation', async () => {
    const expired = expectClaimed(await claim(workflows[0]!, 'expired', 'a'), 'a');
    await clients[0]!.execute({
      sql: 'UPDATE mastra_workflow_run_owners SET leaseExpiresAt = 1 WHERE runId = ?',
      args: ['expired'],
    });
    const reacquired = expectClaimed(
      await claim(workflows[1]!, 'expired', 'b', { expectedGeneration: expired.generation }),
      'b',
    );
    expect(reacquired.generation).toBe(expired.generation + 1);

    expect(await workflows[1]!.releaseRunOwnership(reacquired)).toBe(true);
    const releasedRecord = await workflows[1]!.getRunOwnership({ runId: 'expired' });
    expect(releasedRecord!.leaseExpiresAt).toBeNull();
    const afterRelease = expectClaimed(
      await claim(workflows[0]!, 'expired', 'c', { expectedGeneration: reacquired.generation }),
      'c',
    );
    expect(afterRelease.generation).toBe(reacquired.generation + 1);
  });

  it('renews only the current owner and returns the replacement record to a stale owner', async () => {
    const first = expectClaimed(await claim(workflows[0]!, 'renewal-fence', 'a'), 'a');
    const replacement = expectClaimed(
      await claim(workflows[1]!, 'renewal-fence', 'b', { force: true, expectedGeneration: first.generation }),
      'b',
    );
    const stale = await workflows[0]!.renewRunOwnership({ ...first, leaseMs: LEASE_MS * 2 });
    expect(stale).toEqual({ renewed: false, record: replacement });
    expect(await workflows[0]!.releaseRunOwnership(first)).toBe(false);

    const renewed = await workflows[1]!.renewRunOwnership({ ...replacement, leaseMs: LEASE_MS * 2 });
    expect(renewed.renewed).toBe(true);
    if (!renewed.renewed) throw new Error('Expected the current owner to renew');
    expect(renewed.record.generation).toBe(replacement.generation);
    expect(renewed.record.ownerId).toBe('b');
    expect(renewed.record.leaseExpiresAt!.getTime()).toBeGreaterThanOrEqual(replacement.leaseExpiresAt!.getTime());
  });

  it('does not resurrect a released lease and reports missing renewals as null', async () => {
    const first = expectClaimed(await claim(workflows[0]!, 'released-renewal', 'a'), 'a');
    expect(await workflows[0]!.releaseRunOwnership(first)).toBe(true);
    const released = await workflows[0]!.renewRunOwnership({ ...first, leaseMs: LEASE_MS * 2 });
    expect(released.renewed).toBe(false);
    expect(released.record).toMatchObject({ generation: first.generation, ownerId: 'a', leaseExpiresAt: null });

    const missing = await workflows[0]!.renewRunOwnership({
      runId: 'missing-renewal',
      generation: 10,
      ownerId: 'a',
      leaseMs: LEASE_MS,
    });
    expect(missing).toEqual({ renewed: false, record: null });
  });
});
