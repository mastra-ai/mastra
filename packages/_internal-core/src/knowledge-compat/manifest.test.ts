import { expect, it } from 'vitest';
import { commitIndexBatch } from './manifest';

it('locks before reading versions and checks the entire batch before the first mutation', async () => {
  const calls: string[] = [];
  const batch = {
    namespace: 'test',
    changes: [
      { key: 'new', value: 'pending', expected: null },
      { key: 'old', value: null, expected: 'v1' },
    ],
  };
  const commit = (version: string) =>
    commitIndexBatch(batch, {
      async lock() {
        calls.push('lock');
      },
      async read(keys) {
        calls.push(`read:${keys.join(',')}`);
        return [{ key: 'old', value: 'existing', version }];
      },
      async put(record) {
        calls.push(`put:${record.key}`);
      },
      async remove(key) {
        calls.push(`remove:${key}`);
      },
    });
  await expect(commit('v2')).resolves.toBe(false);
  expect(calls).toEqual(['lock', 'read:new,old']);
  calls.length = 0;
  await expect(commit('v1')).resolves.toBe(true);
  expect(calls).toEqual(['lock', 'read:new,old', 'put:new', 'remove:old']);
});
