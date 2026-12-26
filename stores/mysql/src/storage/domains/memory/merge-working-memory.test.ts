import { randomUUID } from 'node:crypto';
import type { MemoryStorage } from '@mastra/core/storage';
import { beforeAll, describe, expect, it } from 'vitest';
import { useStoreDatabase } from '../../test-utils';

// Several stores with their own pools stand in for several processes sharing one database (#24756).
describe('MySQL atomic working memory merge', async () => {
  const { open } = await useStoreDatabase('wm_merge');
  const stores = [0, 1, 2].map(index => open(`wm-merge-${index}`));
  let memories: MemoryStorage[];

  const addField = (key: string) => (existing: string | undefined) =>
    JSON.stringify({ ...(existing ? JSON.parse(existing) : {}), [key]: true });

  beforeAll(async () => {
    for (const store of stores) await store.init();
    memories = await Promise.all(stores.map(async store => (await store.getStore('memory'))!));
  });

  it('keeps every field when many processes merge disjoint fields at once, including the first write', async () => {
    const resourceId = `resource-${randomUUID()}`;
    const keys = Array.from({ length: 24 }, (_, i) => `k${i}`);

    await Promise.all(
      keys.map((key, i) =>
        memories[i % memories.length]!.mergeResourceWorkingMemory({ resourceId, merge: addField(key) }),
      ),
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
    expect(result.workingMemory).toBe(resource!.workingMemory);
  });

  it('writes nothing when the merge callback throws', async () => {
    const boom = new Error('boom');
    const merge = () => {
      throw boom;
    };
    const stored = `resource-${randomUUID()}`;
    await memories[0]!.updateResource({ resourceId: stored, workingMemory: '{"a":1}' });
    await expect(memories[0]!.mergeResourceWorkingMemory({ resourceId: stored, merge })).rejects.toBe(boom);
    expect((await memories[0]!.getResourceById({ resourceId: stored }))!.workingMemory).toBe('{"a":1}');

    const missing = `resource-${randomUUID()}`;
    await expect(memories[0]!.mergeResourceWorkingMemory({ resourceId: missing, merge })).rejects.toBe(boom);
    expect(await memories[0]!.getResourceById({ resourceId: missing })).toBeNull();
  });
});
