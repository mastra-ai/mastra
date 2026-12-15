import type { MemoryStorage, StorageListThreadsInput, StorageListThreadsOutput } from '@mastra/core/storage';
import { InMemoryStore } from '@mastra/core/storage';
import { describe, expect, it, vi } from 'vitest';
import { Memory } from '../index';

const resourceId = 'resource';

type ListWithBranchState = (
  args: StorageListThreadsInput,
) => Promise<StorageListThreadsOutput & { branchedThreadIds?: string[] }>;

function listWithBranchState(memory: Memory, args: StorageListThreadsInput) {
  return (
    memory as unknown as { __mastraListThreadsWithBranchState: ListWithBranchState }
  ).__mastraListThreadsWithBranchState.call(memory, args);
}

async function seed(memory: Memory) {
  for (const id of ['a', 'b']) {
    await memory.createThread({ threadId: id, resourceId, title: id });
  }
  await memory.saveMessages({
    messages: [
      {
        id: 'm1',
        threadId: 'a',
        resourceId,
        role: 'user',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        content: { format: 2, parts: [{ type: 'text', text: 'm1' }] },
      },
    ],
  });
  const { thread } = await memory.branchThread({ threadId: 'a', branchPointMessageId: 'm1' });
  return thread;
}

describe('__mastraListThreadsWithBranchState', () => {
  it('returns the listThreads page and names only the branched threads', async () => {
    const memory = new Memory({ storage: new InMemoryStore() });
    const branch = await seed(memory);
    const args = { filter: { resourceId }, perPage: false as const };

    const { branchedThreadIds, ...result } = await listWithBranchState(memory, args);

    expect(result).toEqual(await memory.listThreads(args));
    expect(branchedThreadIds).toEqual([branch.id]);
    for (const thread of result.threads) {
      expect(Object.keys(thread.metadata ?? {}).some(key => key.startsWith('__mastra_thread_branch'))).toBe(false);
    }
  });

  it('answers a finite page without listing the store from the caller', async () => {
    const memory = new Memory({ storage: new InMemoryStore() });
    const store = (await memory.storage.getStore('memory')) as MemoryStorage;
    const branch = await seed(memory);
    const listThreads = vi.spyOn(store, 'listThreads');
    const args = { filter: { resourceId }, page: 0, perPage: 10 };

    const { branchedThreadIds, ...result } = await listWithBranchState(memory, args);

    expect(result).toEqual(await memory.listThreads(args));
    expect(branchedThreadIds).toEqual([branch.id]);
    // The built-in store excludes pending branches inside the page read, so the caller never
    // lists the store itself.
    expect(listThreads).not.toHaveBeenCalled();
  });

  it('defers to an overridden listThreads and reports unknown branch state', async () => {
    class CustomMemory extends Memory {
      override async listThreads(args: StorageListThreadsInput) {
        const result = await super.listThreads(args);
        return { ...result, threads: result.threads.filter(thread => thread.id !== 'b') };
      }
    }
    const memory = new CustomMemory({ storage: new InMemoryStore() });
    await seed(memory);

    const { branchedThreadIds, threads } = await listWithBranchState(memory, {
      filter: { resourceId },
      perPage: false,
    });

    expect(branchedThreadIds).toBeUndefined();
    expect(threads.map(thread => thread.id)).not.toContain('b');
  });

  it.each(['getBranchHistory', '__mastraGetThreadBranchAuthorizationCandidates'] as const)(
    'reports unknown branch state when a subclass overrides %s',
    async method => {
      class CustomMemory extends Memory {}
      Object.defineProperty(CustomMemory.prototype, method, {
        value: function (this: Memory, ...args: unknown[]) {
          return (Memory.prototype as any)[method].apply(this, args);
        },
      });
      const memory = new CustomMemory({ storage: new InMemoryStore() });
      await seed(memory);
      const args = { filter: { resourceId }, perPage: false as const };

      const { branchedThreadIds, ...result } = await listWithBranchState(memory, args);

      expect(branchedThreadIds).toBeUndefined();
      expect(result).toEqual(await memory.listThreads(args));
    },
  );
});
