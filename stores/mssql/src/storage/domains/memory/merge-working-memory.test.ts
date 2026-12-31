import { randomUUID } from 'node:crypto';
import type { MemoryStorage } from '@mastra/core/storage';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestDatabase } from '../../test-database';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

// Each store has its own pool, so several stores stand in for several processes sharing one database.
describe.each([false, true])('MSSQL atomic working memory merge (row versioning %s)', async rowVersioning => {
  const db = await createTestDatabase('wm_merge', { rowVersioning });
  let memories: MemoryStorage[];

  const addField = (key: string) => (existing: string | undefined) =>
    JSON.stringify({ ...(existing ? JSON.parse(existing) : {}), [key]: true });

  beforeAll(async () => {
    const stores = [db.openStore(), db.openStore(), db.openStore()];
    for (const store of stores) await store.init();
    memories = await Promise.all(stores.map(async store => (await store.getStore('memory'))!));
  });
  afterAll(() => db.drop());

  it('keeps every field when many processes merge disjoint fields at once, including the first write', async () => {
    const resourceId = `resource-${randomUUID()}`;
    const keys = Array.from({ length: 24 }, (_, i) => `k${i}`);

    await Promise.all(
      keys.map((key, i) => memories[i % 3]!.mergeResourceWorkingMemory({ resourceId, merge: addField(key) })),
    );

    const resource = await memories[0]!.getResourceById({ resourceId });
    expect(Object.keys(JSON.parse(resource!.workingMemory!)).sort()).toEqual([...keys].sort());
  });

  it('preserves resource metadata', async () => {
    const resourceId = `resource-${randomUUID()}`;
    await memories[0]!.updateResource({ resourceId, workingMemory: '{"a":1}', metadata: { owner: 'x' } });

    const result = await memories[1]!.mergeResourceWorkingMemory({ resourceId, merge: addField('b') });

    const resource = await memories[0]!.getResourceById({ resourceId });
    expect(resource!.metadata).toEqual({ owner: 'x' });
    expect(JSON.parse(resource!.workingMemory!)).toEqual({ a: 1, b: true });
    expect(result).toEqual(resource);
  });

  it('writes nothing and passes the error on when the merge callback throws', async () => {
    const stored = `resource-${randomUUID()}`;
    const missing = `resource-${randomUUID()}`;
    await memories[0]!.updateResource({ resourceId: stored, workingMemory: '{"a":1}' });

    const boom = new Error('boom');
    const merge = () => {
      throw boom;
    };
    for (const resourceId of [stored, missing]) {
      await expect(memories[0]!.mergeResourceWorkingMemory({ resourceId, merge })).rejects.toBe(boom);
    }

    expect((await memories[0]!.getResourceById({ resourceId: stored }))!.workingMemory).toBe('{"a":1}');
    expect(await memories[0]!.getResourceById({ resourceId: missing })).toBeNull();
  });
});
