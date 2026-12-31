import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContinuedResultTransferTest, createWorkflowStepGuardTests } from '@internal/storage-test-utils';
import type { RecordedTransfers } from '@internal/storage-test-utils';
import { createClient } from '@libsql/client';
import type { Client } from '@libsql/client';
import { afterAll, beforeAll, describe, expect } from 'vitest';
import { LibSQLStore } from '../../index';

// COR-1596: independent workers must not replace a committed occurrence with a stale delivery.
// Two stores on one database file, as workers share one database: each holds its own
// connection, so the guards are checked under the database's write lock, not this
// process's write queue.
describe('LibSQL workflow occurrence guards', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mastra-step-guard-'));
  const url = `file:${join(dir, 'runs.db')}`;
  const stores = ['a', 'b'].map(id => new LibSQLStore({ id: `step-guard-${id}`, url }));

  beforeAll(async () => {
    for (const store of stores) {
      await store.init();
      expect((await store.getStore('workflows'))!.supportsWorkflowStepGuards()).toBe(true);
    }
  });
  afterAll(async () => {
    await Promise.all(stores.map(store => store.close()));
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  createWorkflowStepGuardTests({ storage: stores[0]!, peerStorage: stores[1]! });
});

// What crosses between the store and the database, recorded on the libSQL client the store uses:
// every statement's arguments and every result, with blobs (JSONB payloads) read as text.
function recordingClient(client: Client): { client: Client; transfers: RecordedTransfers } {
  let seen: string[] = [];
  const decoder = new TextDecoder();
  const text = (value: unknown) =>
    JSON.stringify(value, (_key, item) =>
      item instanceof ArrayBuffer
        ? decoder.decode(item)
        : ArrayBuffer.isView(item)
          ? decoder.decode(item)
          : typeof item === 'bigint'
            ? String(item)
            : item,
    );
  const recorded = <T extends object>(target: T): T =>
    new Proxy(target, {
      get(object, property) {
        const value = Reflect.get(object, property, object);
        if (typeof value !== 'function') return value;
        if (property === 'transaction') {
          return async (...args: unknown[]) => recorded(await value.apply(object, args));
        }
        if (property !== 'execute' && property !== 'batch') return value.bind(object);
        return async (...args: unknown[]) => {
          seen.push(text(args));
          const result = await value.apply(object, args);
          seen.push(text(result));
          return result;
        };
      },
    });
  return {
    client: recorded(client),
    transfers: {
      reset: () => {
        seen = [];
      },
      seen: () => seen.join('\n'),
    },
  };
}

describe('LibSQL continued step results', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mastra-continued-'));
  const { client, transfers } = recordingClient(createClient({ url: `file:${join(dir, 'runs.db')}` }));
  const store = new LibSQLStore({ id: 'continued-transfer', client });

  beforeAll(() => store.init());
  afterAll(async () => {
    await store.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  createContinuedResultTransferTest({ storage: store, transfers });
});
