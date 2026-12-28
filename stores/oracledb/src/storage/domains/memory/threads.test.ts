import { MastraError } from '@mastra/core/error';
import { expect, it, vi } from 'vitest';
import { updateThreadMetadata } from './threads';
import type { MemoryContext } from './utils';

it('reports a failed Oracle metadata write as a storage error', async () => {
  const client = {
    oneOrNone: async () => ({ id: 'thread', resourceId: 'resource', createdAt: new Date(), updatedAt: new Date() }),
    none: vi.fn().mockRejectedValue(new Error('write failed')),
  };
  const ctx = { db: { tx: (fn: (tx: typeof client) => Promise<unknown>) => fn(client) } } as unknown as MemoryContext;
  await expect(updateThreadMetadata(ctx, { id: 'thread', update: () => ({ saved: true }) })).rejects.toBeInstanceOf(
    MastraError,
  );
  expect(client.none).toHaveBeenCalledOnce();
});
