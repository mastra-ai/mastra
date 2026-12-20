import { InMemoryStore } from '@mastra/core/storage';
import type { MemoryStorage } from '@mastra/core/storage';
import { describe, expect, it, vi } from 'vitest';

import { Memory } from '../index';
import { MASTRA_THREAD_BRANCH_METADATA_KEY, MASTRA_THREAD_BRANCH_STATE_METADATA_KEY } from './core-compat';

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

  it('does not trust a page holding a pending row the concurrent lookup missed', async () => {
    const storage = new InMemoryStore();
    const memory = new Memory({ storage });
    const store = (await storage.getStore('memory')) as MemoryStorage;
    for (let i = 0; i < 11; i++) {
      await store.saveThread({
        thread: {
          id: `t${i}`,
          resourceId: 'r',
          createdAt: new Date(1_000 + i),
          updatedAt: new Date(1_000 + i),
          metadata:
            i === 5
              ? {
                  [MASTRA_THREAD_BRANCH_STATE_METADATA_KEY]: 'pending',
                  [MASTRA_THREAD_BRANCH_METADATA_KEY]: { state: 'pending' },
                }
              : undefined,
        },
      });
    }
    const listThreads = store.listThreads.bind(store);
    let pageRead!: () => void;
    const pageDone = new Promise<void>(resolve => (pageRead = resolve));
    let calls = 0;
    // The page read sees t5 pending; the branch then becomes ready before the lookup runs.
    vi.spyOn(store, 'listThreads').mockImplementation(async input => {
      if (input.filter?.metadata?.[MASTRA_THREAD_BRANCH_STATE_METADATA_KEY] === 'pending') {
        await pageDone;
        await store.saveThread({
          thread: { id: 't5', resourceId: 'r', createdAt: new Date(1_005), updatedAt: new Date(1_005) },
        });
        return listThreads(input);
      }
      const result = await listThreads(input);
      if (calls++ === 0) pageRead();
      return result;
    });

    const result = await memory.listThreads({ filter: { resourceId: 'r' }, page: 0, perPage: 10 });

    expect(result.threads).toHaveLength(10);
    expect(result.total).toBe(11);
  });
});
