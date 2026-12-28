import { expect, it, vi } from 'vitest';
import { StoreOperationsMySQL } from '../operations';
import { useDisposableDatabase } from './test-database';
import { KnowledgeMySQL } from './index';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

const { database, pool } = await useDisposableDatabase('knowledge_contention');
const store = new KnowledgeMySQL({ pool, operations: new StoreOperationsMySQL({ pool, database }) });

it('creates root scopes from many concurrent writers without surfacing deadlocks', async () => {
  await store.init();
  for (let round = 0; round < 20; round++) {
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, index) =>
        store.materializeScope({
          address: `org:round-${round}-${index}`,
          declaration: 'org:$orgId',
          name: `round-${round}-${index}`,
          provenance: { author: 'host' },
        }),
      ),
    );
    expect(results.filter(result => result.status === 'rejected')).toEqual([]);
  }
});
