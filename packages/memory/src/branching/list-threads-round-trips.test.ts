import { InMemoryStore } from '@mastra/core/storage';
import type { MemoryStorage } from '@mastra/core/storage';
import { describe, expect, it, vi } from 'vitest';

import { Memory } from '../index';

// https://github.com/mastra-ai/mastra/issues/33303
describe('Memory.listThreads round trips', () => {
  it('reads the page alongside the pending-branch lookup instead of after it', async () => {
    const storage = new InMemoryStore();
    const memory = new Memory({ storage });
    await memory.saveThread({ thread: { id: 't1', resourceId: 'r', createdAt: new Date(), updatedAt: new Date() } });
    const store = (await storage.getStore('memory')) as MemoryStorage;
    const listThreads = store.listThreads.bind(store);
    let inFlight = 0;
    let maxInFlight = 0;
    vi.spyOn(store, 'listThreads').mockImplementation(async input => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise(resolve => setTimeout(resolve, 10));
      try {
        return await listThreads(input);
      } finally {
        inFlight--;
      }
    });

    const result = await memory.listThreads({ filter: { resourceId: 'r' }, perPage: 10 });

    expect(result.threads.map(thread => thread.id)).toEqual(['t1']);
    expect(store.listThreads).toHaveBeenCalledTimes(2);
    expect(maxInFlight).toBe(2);
  });
});
