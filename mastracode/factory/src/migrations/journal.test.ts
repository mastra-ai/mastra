import type { CollectionSchema, FactoryStorage } from '@mastra/core/storage';
import { describe, expect, it, vi } from 'vitest';
import { createSharedFactoryDatabaseForTests } from '../storage/test-utils.js';
import {
  bootstrapJournal,
  claimLease,
  CONTROL_MIGRATION_ID,
  emptyScopeRow,
  FACTORY_MIGRATIONS_SCHEMA,
  fenced,
  GLOBAL_SCOPE_KEY,
  MigrationLeaseLost,
  projectScopeKey,
  readLease,
  readScopeRows,
  releaseLease,
  renewLease,
  saveScopeRow,
} from './journal.js';
import type { MigrationLease } from './journal.js';

const PROBE_SCHEMA: CollectionSchema = {
  name: 'factory_migrations_probe',
  columns: { id: { type: 'text', primaryKey: true }, note: { type: 'text' } },
};

// Each test opens file-backed databases; shared CI runners can take seconds to do that.
vi.setConfig({ testTimeout: 30_000 });

async function twoClients(): Promise<[FactoryStorage, FactoryStorage]> {
  const database = await createSharedFactoryDatabaseForTests();
  const a = (await database.connect('migrations-a')).storage;
  const b = (await database.connect('migrations-b')).storage;
  return [a, b];
}

async function probeIds(storage: FactoryStorage): Promise<string[]> {
  const rows = await storage.ops.findMany<{ id: string }>(PROBE_SCHEMA.name, {}, { orderBy: [['id', 'asc']] });
  return rows.map(row => row.id);
}

function leaseOf(claim: Awaited<ReturnType<typeof claimLease>>): MigrationLease {
  if (!claim.claimed) throw new Error(`Expected a claim, lease held by ${claim.heldBy}`);
  return { owner: claim.owner, fence: claim.fence };
}

describe('migration journal', () => {
  it('bootstraps from two clients at once and keeps one control row', async () => {
    const [a, b] = await twoClients();
    await Promise.all([bootstrapJournal(a), bootstrapJournal(b)]);
    await bootstrapJournal(a);

    const controls = await a.ops.findMany(FACTORY_MIGRATIONS_SCHEMA.name, { migration_id: CONTROL_MIGRATION_ID });
    expect(controls).toHaveLength(1);
    expect(controls[0]).toMatchObject({ scope_key: GLOBAL_SCOPE_KEY, fence: 0, lease_owner: null });
  });

  it('lets exactly one of two racing claims win', async () => {
    const [a, b] = await twoClients();
    await bootstrapJournal(a);
    await bootstrapJournal(b);

    const [first, second] = await Promise.all([
      claimLease(a, { owner: 'runner-a', ttlMs: 60_000 }),
      claimLease(b, { owner: 'runner-b', ttlMs: 60_000 }),
    ]);
    const winners = [first, second].filter(claim => claim.claimed);
    const losers = [first, second].filter(claim => !claim.claimed);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    const winner = leaseOf(winners[0]!);
    expect(winner.fence).toBe(1);
    expect(losers[0]).toMatchObject({ claimed: false, heldBy: winner.owner });
    expect(await readLease(a.ops)).toMatchObject({ owner: winner.owner, fence: 1 });
  });

  it('renews and releases only while the lease is still held', async () => {
    const [a, b] = await twoClients();
    await bootstrapJournal(a);
    await bootstrapJournal(b);
    const start = Date.now();
    const lease = leaseOf(await claimLease(a, { owner: 'runner-a', ttlMs: 60_000, now: () => new Date(start) }));

    // Without the renewal the lease would have expired by the competing claim at +90s.
    await renewLease(a, lease, { ttlMs: 120_000, now: new Date(start) });
    expect(
      await claimLease(b, { owner: 'runner-b', ttlMs: 60_000, now: () => new Date(start + 90_000) }),
    ).toMatchObject({ claimed: false });

    expect(await releaseLease(a, lease)).toBe(true);
    expect(await readLease(a.ops)).toBeUndefined();
    const next = leaseOf(await claimLease(b, { owner: 'runner-b', ttlMs: 60_000 }));
    expect(next.fence).toBe(lease.fence + 1);

    await expect(renewLease(a, lease, { ttlMs: 60_000 })).rejects.toBeInstanceOf(MigrationLeaseLost);
    expect(await releaseLease(a, lease)).toBe(false);
    expect(await readLease(b.ops)).toMatchObject({ owner: 'runner-b', fence: next.fence });
  });

  it('lets an expired lease be taken over, and rolls back every write the stale owner makes after', async () => {
    const [a, b] = await twoClients();
    await a.ensureCollections([PROBE_SCHEMA]);
    await b.ensureCollections([PROBE_SCHEMA]);
    await bootstrapJournal(a);
    await bootstrapJournal(b);
    const start = Date.now();
    const stale = leaseOf(await claimLease(a, { owner: 'runner-a', ttlMs: 1_000, now: () => new Date(start) }));
    const takeover = leaseOf(
      await claimLease(b, { owner: 'runner-b', ttlMs: 60_000, now: () => new Date(start + 5_000) }),
    );
    expect(takeover.fence).toBe(stale.fence + 1);

    await expect(
      a.withTransaction(async ops => {
        await ops.insertOne(PROBE_SCHEMA.name, { id: 'stale-write', note: 'written before the fence check' });
        await fenced(ops, stale);
        await ops.insertOne(PROBE_SCHEMA.name, { id: 'stale-after', note: 'never reached' });
      }),
    ).rejects.toBeInstanceOf(MigrationLeaseLost);

    await b.withTransaction(async ops => {
      await fenced(ops, takeover);
      await ops.insertOne(PROBE_SCHEMA.name, { id: 'current-write', note: 'current owner' });
    });

    expect(await probeIds(a)).toEqual(['current-write']);
    expect(await probeIds(b)).toEqual(['current-write']);
  });

  it('keeps the lease with a holder that renews after a contender read it as expired', async () => {
    const [a, b] = await twoClients();
    await bootstrapJournal(a);
    await bootstrapJournal(b);
    const start = Date.parse('2026-01-01T00:00:00Z');
    const held = leaseOf(await claimLease(a, { owner: 'runner-a', ttlMs: 1_000, now: () => new Date(start) }));
    let renewed = false;
    // The contender's read sees the expired lease; the holder renews before the contender writes.
    const ops = new Proxy(b.ops, {
      get(target, name) {
        const value = Reflect.get(target, name, target);
        if (typeof value !== 'function') return value;
        if (name !== 'findOne') return value.bind(target);
        return async (...args: unknown[]) => {
          const row = await value.apply(target, args);
          if (!renewed) {
            renewed = true;
            await renewLease(a, held, { ttlMs: 60_000, now: new Date(start + 5_000) });
          }
          return row;
        };
      },
    });
    const contender = new Proxy(b, {
      get: (target, name) => (name === 'ops' ? ops : Reflect.get(target, name, target)),
    });

    const claim = await claimLease(contender, { owner: 'runner-b', ttlMs: 60_000, now: () => new Date(start + 5_000) });

    expect(renewed).toBe(true);
    expect(claim).toEqual({ claimed: false, heldBy: 'runner-a', expiresAt: new Date(start + 65_000) });
    expect(await readLease(a.ops, new Date(start + 5_000))).toEqual({
      owner: 'runner-a',
      expiresAt: new Date(start + 65_000),
      fence: held.fence,
    });
    await expect(fenced(a.ops, held)).resolves.toBeUndefined();
  });

  it('makes a takeover wait for a batch already open under the old fence', async () => {
    const [a, b] = await twoClients();
    await a.ensureCollections([PROBE_SCHEMA]);
    await b.ensureCollections([PROBE_SCHEMA]);
    await bootstrapJournal(a);
    await bootstrapJournal(b);
    const start = Date.now();
    const old = leaseOf(await claimLease(a, { owner: 'runner-a', ttlMs: 1_000, now: () => new Date(start) }));

    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    let fencedInBatch!: () => void;
    const batchFenced = new Promise<void>(resolve => (fencedInBatch = resolve));
    const events: string[] = [];

    const batch = a.withTransaction(async ops => {
      await fenced(ops, old);
      await ops.insertOne(PROBE_SCHEMA.name, { id: 'open-batch', note: 'old fence' });
      fencedInBatch();
      await held;
      events.push('batch-committing');
    });
    await batchFenced;

    const claim = claimLease(b, { owner: 'runner-b', ttlMs: 60_000, now: () => new Date(start + 5_000) }).then(
      result => {
        events.push('takeover');
        return result;
      },
    );
    try {
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(events).toEqual([]);
    } finally {
      // Settle both operations before the clients close, even when the assertion fails.
      release();
      await Promise.allSettled([batch, claim]);
    }
    await batch;
    const takeover = leaseOf(await claim);

    expect(events).toEqual(['batch-committing', 'takeover']);
    expect(takeover.fence).toBe(old.fence + 1);
    expect(await probeIds(b)).toEqual(['open-batch']);

    await expect(
      a.withTransaction(async ops => {
        await fenced(ops, old);
        await ops.insertOne(PROBE_SCHEMA.name, { id: 'after-takeover', note: 'stale' });
      }),
    ).rejects.toBeInstanceOf(MigrationLeaseLost);
    expect(await probeIds(b)).toEqual(['open-batch']);
  });

  it('keys every project apart, whatever characters its ids hold', async () => {
    const [a] = await twoClients();
    await bootstrapJournal(a);
    const pairs: [string, string][] = [
      ['org/a', 'project'],
      ['org', 'a/project'],
      ['org:a', 'project'],
      ['org', 'a:project'],
      ['org%2Fa', 'project'],
      ['__store__', ''],
    ];
    const keys = pairs.map(([org, project]) => projectScopeKey(org, project));
    expect(new Set([...keys, GLOBAL_SCOPE_KEY]).size).toBe(keys.length + 1);

    for (const key of keys) await saveScopeRow(a.ops, { ...emptyScopeRow('0001_probe', key), status: 'done' });
    await saveScopeRow(a.ops, { ...emptyScopeRow('0001_probe', keys[0]!), status: 'done', attempts: 2 });

    const rows = await readScopeRows(a.ops, ['0001_probe']);
    expect(rows.map(row => row.scope_key).sort()).toEqual([...keys].sort());
    expect(rows.find(row => row.scope_key === keys[0])).toMatchObject({ attempts: 2 });
  });

  it('bounds stored errors', async () => {
    const a = (await (await createSharedFactoryDatabaseForTests()).connect('migrations-a')).storage;
    await bootstrapJournal(a);
    const saved = await saveScopeRow(a.ops, {
      ...emptyScopeRow('0001_probe', GLOBAL_SCOPE_KEY),
      status: 'failed',
      error: 'x'.repeat(5_000),
    });
    expect(saved.error).toHaveLength(1_000);
  });
});
