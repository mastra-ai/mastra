import { expect, it } from 'vitest';
import { commitIndexBatch } from './manifest';
import type { KnowledgeIndexRecord } from './manifest';

it('rejects the whole batch when a concurrent writer wins the namespace lock', async () => {
  const records = new Map<string, KnowledgeIndexRecord>();
  const winner = { key: 'old', value: 'concurrent', version: 'v2' };
  records.set('old', { ...winner, version: 'v1' });
  const commit = (expected: string) =>
    commitIndexBatch(
      {
        namespace: 'test',
        changes: [
          { key: 'new', value: 'pending', expected: null },
          { key: 'old', value: null, expected },
        ],
      },
      {
        async lock() {
          records.set('old', winner);
        },
        async read(keys) {
          return keys.flatMap(key => records.get(key) ?? []);
        },
        async put(written) {
          for (const record of written) records.set(record.key, record);
        },
        async remove(keys) {
          for (const key of keys) records.delete(key);
        },
      },
    );
  await expect(commit('v1')).resolves.toBe(false);
  expect([...records.values()]).toEqual([winner]);
  await expect(commit('v2')).resolves.toBe(true);
  expect([...records.values()]).toEqual([{ key: 'new', value: 'pending', version: expect.any(String) }]);
});
