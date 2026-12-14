import { createContinuedResultTransferTest, createWorkflowStepGuardTests } from '@internal/storage-test-utils';
import type { RecordedTransfers } from '@internal/storage-test-utils';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect } from 'vitest';
import { PostgresStore } from '../../index';
import { connectionString, TEST_CONFIG } from '../../test-utils';

// COR-1469: independent workers must not replace a committed occurrence with a stale delivery.
describe('Postgres workflow occurrence guards', () => {
  const schemaName = `step_guard_${Date.now()}`;
  const stores = ['a', 'b'].map(id => new PostgresStore({ ...TEST_CONFIG, id: `step-guard-${id}`, schemaName }));

  beforeAll(async () => {
    for (const store of stores) {
      await store.init();
      expect((await store.getStore('workflows'))!.supportsWorkflowStepGuards()).toBe(true);
    }
  });
  afterAll(async () => {
    await stores[0]!.db.none(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    await Promise.all(stores.map(store => store.close()));
  });

  createWorkflowStepGuardTests({ storage: stores[0]!, peerStorage: stores[1]! });
});

// What crosses between the store and the database, recorded on the pool the store uses: every
// query's arguments and returned rows, on the pool and on each client it hands out.
function recordingPool(pool: Pool): RecordedTransfers {
  let seen: string[] = [];
  const text = (value: unknown) =>
    JSON.stringify(value, (_key, item) => (typeof item === 'bigint' ? String(item) : item));
  const recorded = <T extends { query: (...args: any[]) => any }>(target: T) => {
    const query = target.query;
    target.query = (async (...args: unknown[]) => {
      seen.push(text(args));
      const result = await query.apply(target, args);
      seen.push(text(result?.rows ?? result));
      return result;
    }) as T['query'];
  };
  recorded(pool);
  const clients = new WeakSet<PoolClient>();
  const record = (client: PoolClient | undefined) => {
    if (client && !clients.has(client)) {
      clients.add(client);
      recorded(client);
    }
  };
  const connect = pool.connect;
  // `pool.query` takes its client through the callback form.
  pool.connect = ((callback?: (error: Error | undefined, client: PoolClient | undefined, done: any) => void) => {
    if (callback) {
      return connect.call(pool, (error: Error | undefined, client: PoolClient | undefined, done: any) => {
        record(client);
        callback(error, client, done);
      });
    }
    return connect.call(pool).then(client => {
      record(client);
      return client;
    });
  }) as Pool['connect'];
  return {
    reset: () => {
      seen = [];
    },
    seen: () => seen.join('\n'),
  };
}

describe('Postgres continued step results', () => {
  const schemaName = `continued_transfer_${Date.now()}`;
  const pool = new Pool({ connectionString });
  const transfers = recordingPool(pool);
  const store = new PostgresStore({ id: 'continued-transfer', pool, schemaName });

  beforeAll(() => store.init());
  afterAll(async () => {
    await store.db.none(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    await store.close();
    await pool.end();
  });

  createContinuedResultTransferTest({ storage: store, transfers });
});
