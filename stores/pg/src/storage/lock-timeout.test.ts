import type { Pool } from 'pg';
import { expect, it } from 'vitest';
import { PoolAdapter } from './client';

it('restores lock_timeout when setting it times out on the client', async () => {
  const queries: string[] = [];
  const client = {
    processID: 1,
    query: async (sql: string) => {
      queries.push(sql);
      if (sql === 'SET lock_timeout = 200') throw new Error('Query read timeout');
      return { rows: [{ pid: 1, lock_timeout: 500 }] };
    },
    release: () => {},
  };
  const pool = { connect: async () => client } as unknown as Pool;

  await expect(new PoolAdapter(pool).noneWithLockTimeout('CREATE INDEX', 200)).rejects.toThrow('Query read timeout');
  expect(queries.slice(1)).toEqual(['SET lock_timeout = 200', 'SET lock_timeout = 500']);
});
