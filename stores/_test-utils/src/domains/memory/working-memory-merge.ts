import { randomUUID } from 'node:crypto';
import type { MastraStorage, MemoryStorage } from '@mastra/core/storage';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { TestCapabilities } from '../../factory';

/** `mergeResourceWorkingMemory` on stores that set `supportsAtomicWorkingMemoryMerge` (#24756). */
export function createWorkingMemoryMergeTest({
  storage,
  peerStorage,
  capabilities = {},
}: {
  storage: MastraStorage;
  peerStorage?: MastraStorage;
  capabilities?: TestCapabilities;
}) {
  describe('Working memory merge', () => {
    let memory: MemoryStorage;
    let peer: MemoryStorage;
    let resourceId: string;

    beforeAll(async () => {
      memory = (await storage.getStore('memory'))!;
      peer = peerStorage ? (await peerStorage.getStore('memory'))! : memory;
      // As for pending signals: with a peer, a missing flag must not skip these tests.
      if (peerStorage && !memory.supportsAtomicWorkingMemoryMerge && capabilities.workingMemoryMerge !== false) {
        throw new Error(
          `${storage.constructor.name} was given a peer storage but does not set supportsAtomicWorkingMemoryMerge`,
        );
      }
    });
    beforeEach(ctx => {
      if (!memory.supportsAtomicWorkingMemoryMerge) ctx.skip();
      resourceId = `resource-${randomUUID()}`;
    });

    const addField = (key: string) => (existing: string | undefined) =>
      JSON.stringify({ ...(existing ? JSON.parse(existing) : {}), [key]: true });

    it('keeps every field when two processes merge at once, including the first write', async () => {
      const keys = Array.from({ length: 24 }, (_, i) => `k${i}`);

      await Promise.all(
        keys.map((key, i) => (i % 2 ? peer : memory).mergeResourceWorkingMemory({ resourceId, merge: addField(key) })),
      );

      const { workingMemory } = (await memory.getResourceById({ resourceId }))!;
      expect(JSON.parse(workingMemory!)).toEqual(Object.fromEntries(keys.map(key => [key, true])));
    });

    it('keeps the resource metadata', async () => {
      await memory.updateResource({ resourceId, workingMemory: '{"a":1}', metadata: { owner: 'x' } });

      const merged = await peer.mergeResourceWorkingMemory({ resourceId, merge: addField('b') });

      expect(merged).toMatchObject({ metadata: { owner: 'x' }, workingMemory: '{"a":1,"b":true}' });
      expect(await memory.getResourceById({ resourceId })).toEqual(merged);
    });

    it('passes on the error the callback throws, and writes nothing', async () => {
      const boom = new Error('boom');
      const merge = () => {
        throw boom;
      };

      await expect(memory.mergeResourceWorkingMemory({ resourceId, merge })).rejects.toBe(boom);
      expect(await memory.getResourceById({ resourceId })).toBeNull();

      await memory.updateResource({ resourceId, workingMemory: '{"a":1}' });
      const stored = await memory.getResourceById({ resourceId });
      await expect(memory.mergeResourceWorkingMemory({ resourceId, merge })).rejects.toBe(boom);
      expect(await memory.getResourceById({ resourceId })).toEqual(stored);
    });
  });
}
