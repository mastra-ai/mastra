import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MockMemory } from './mock';
import type { StorageThreadType } from './types';

/**
 * MastraMemory's default `updateThreadMetadata`: a read through `getThreadById` and a whole save
 * through `saveThread`. Memories that keep threads behind an API (PlatformMemory) rely on it, and
 * core's state signal batching writes a step's tracking through it.
 */
class DefaultUpdateMemory extends MockMemory {
  override updateThreadMetadata(args: Parameters<MockMemory['updateThreadMetadata']>[0]) {
    // MastraMemory's default, which MockMemory overrides with its storage's update.
    return Object.getPrototypeOf(MockMemory.prototype).updateThreadMetadata.call(this, args);
  }
}

describe('MastraMemory.updateThreadMetadata default', () => {
  let memory: DefaultUpdateMemory;
  let thread: StorageThreadType;

  beforeEach(async () => {
    memory = new DefaultUpdateMemory();
    thread = await memory.saveThread({
      thread: {
        id: 'thread-1',
        resourceId: 'resource-1',
        title: 'Thread',
        metadata: { kept: 'yes', mastra: { other: 1 } },
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });
  });

  it('merges the patch at the top level and saves the thread once', async () => {
    const save = vi.spyOn(memory, 'saveThread');

    const updated = await memory.updateThreadMetadata({
      threadId: 'thread-1',
      update: latest => ({ mastra: { seen: latest.metadata?.kept } }),
    });

    expect(save).toHaveBeenCalledTimes(1);
    expect(updated?.metadata).toEqual({ kept: 'yes', mastra: { seen: 'yes' } });
    expect((await memory.getThreadById({ threadId: 'thread-1' }))?.metadata).toEqual({
      kept: 'yes',
      mastra: { seen: 'yes' },
    });
  });

  it('saves nothing and returns the thread when update skips', async () => {
    const save = vi.spyOn(memory, 'saveThread');

    const result = await memory.updateThreadMetadata({ threadId: 'thread-1', update: () => undefined });

    expect(save).not.toHaveBeenCalled();
    expect(result).toMatchObject({ id: 'thread-1', metadata: thread.metadata });
  });

  it('returns null and writes nothing for a thread of another resource', async () => {
    const save = vi.spyOn(memory, 'saveThread');
    const update = vi.fn(() => ({ a: 1 }));

    const result = await memory.updateThreadMetadata({ threadId: 'thread-1', resourceId: 'resource-2', update });

    expect(result).toBeNull();
    expect(update).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it('returns null for a thread that does not exist', async () => {
    const save = vi.spyOn(memory, 'saveThread');

    expect(await memory.updateThreadMetadata({ threadId: 'missing', update: () => ({ a: 1 }) })).toBeNull();
    expect(save).not.toHaveBeenCalled();
  });
});

/** A MockMemory subclass that keeps its threads outside its storage, behind its own thread methods. */
class ExternalThreadsMemory extends MockMemory {
  readonly external = new Map<string, StorageThreadType>();

  override async getThreadById({ threadId }: { threadId: string }) {
    const thread = this.external.get(threadId);
    return thread ? { ...thread, metadata: { ...thread.metadata } } : null;
  }

  override async saveThread({ thread }: { thread: StorageThreadType }) {
    this.external.set(thread.id, thread);
    return thread;
  }
}

describe('MockMemory.updateThreadMetadata', () => {
  // The method must write where this memory's own getThreadById and saveThread read and write.
  it('writes through a subclass that keeps its threads elsewhere and leaves the local row alone', async () => {
    const memory = new ExternalThreadsMemory();
    const store = (await memory.storage.getStore('memory'))!;
    const createdAt = new Date();
    const thread = { id: 'thread-1', resourceId: 'resource-1', title: 'Thread', createdAt, updatedAt: createdAt };
    await store.saveThread({ thread: { ...thread, metadata: { local: 'row' } } });
    await memory.saveThread({ thread: { ...thread, metadata: {} } });

    await memory.updateThreadMetadata({ threadId: 'thread-1', update: () => ({ tracked: true }) });

    expect(memory.external.get('thread-1')?.metadata).toEqual({ tracked: true });
    expect((await store.getThreadById({ threadId: 'thread-1' }))?.metadata).toEqual({ local: 'row' });
  });

  it('saves through a subclass that only replaces saveThread and leaves the local row alone', async () => {
    class ExternalSaveMemory extends MockMemory {
      readonly external = new Map<string, StorageThreadType>();
      override async saveThread({ thread }: { thread: StorageThreadType }) {
        this.external.set(thread.id, thread);
        return thread;
      }
    }
    const memory = new ExternalSaveMemory();
    const store = (await memory.storage.getStore('memory'))!;
    const createdAt = new Date();
    await store.saveThread({
      thread: {
        id: 'thread-1',
        resourceId: 'resource-1',
        title: 'Thread',
        metadata: { local: 'row' },
        createdAt,
        updatedAt: createdAt,
      },
    });

    await memory.updateThreadMetadata({ threadId: 'thread-1', update: () => ({ tracked: true }) });

    expect(memory.external.get('thread-1')?.metadata).toEqual({ local: 'row', tracked: true });
    expect((await store.getThreadById({ threadId: 'thread-1' }))?.metadata).toEqual({ local: 'row' });
  });

  it('saves through a saveThread set as a class field and leaves the local row alone', async () => {
    class FieldSaveMemory extends MockMemory {
      readonly external = new Map<string, StorageThreadType>();
      override saveThread = async ({ thread }: { thread: StorageThreadType }) => {
        this.external.set(thread.id, thread);
        return thread;
      };
    }
    const memory = new FieldSaveMemory();
    const store = (await memory.storage.getStore('memory'))!;
    const createdAt = new Date();
    await store.saveThread({
      thread: {
        id: 'thread-1',
        resourceId: 'resource-1',
        title: 'Thread',
        metadata: { local: 'row' },
        createdAt,
        updatedAt: createdAt,
      },
    });

    await memory.updateThreadMetadata({ threadId: 'thread-1', update: () => ({ tracked: true }) });

    expect(memory.external.get('thread-1')?.metadata).toEqual({ local: 'row', tracked: true });
    expect((await store.getThreadById({ threadId: 'thread-1' }))?.metadata).toEqual({ local: 'row' });
  });

  it('reads through a getThreadById set as a class field', async () => {
    class FieldReadMemory extends MockMemory {
      override getThreadById = async ({ threadId }: { threadId: string }) => {
        const thread = await MockMemory.prototype.getThreadById.call(this, { threadId });
        return thread ? { ...thread, metadata: { source: 'external' } } : null;
      };
    }
    const memory = new FieldReadMemory();
    const store = (await memory.storage.getStore('memory'))!;
    const createdAt = new Date();
    await store.saveThread({
      thread: {
        id: 'thread-1',
        resourceId: 'resource-1',
        title: 'Thread',
        metadata: { source: 'local' },
        createdAt,
        updatedAt: createdAt,
      },
    });
    const seen: unknown[] = [];

    await memory.updateThreadMetadata({
      threadId: 'thread-1',
      update: latest => {
        seen.push(latest.metadata?.source);
        return { tracked: true };
      },
    });

    expect(seen).toEqual(['external']);
    expect((await store.getThreadById({ threadId: 'thread-1' }))?.metadata).toEqual({
      source: 'external',
      tracked: true,
    });
  });

  it('reads through a subclass that only replaces getThreadById', async () => {
    class ExternalReadMemory extends MockMemory {
      override async getThreadById({ threadId }: { threadId: string }) {
        const thread = await super.getThreadById({ threadId });
        return thread ? { ...thread, metadata: { source: 'external' } } : null;
      }
    }
    const memory = new ExternalReadMemory();
    const store = (await memory.storage.getStore('memory'))!;
    const createdAt = new Date();
    await store.saveThread({
      thread: {
        id: 'thread-1',
        resourceId: 'resource-1',
        title: 'Thread',
        metadata: { source: 'local' },
        createdAt,
        updatedAt: createdAt,
      },
    });
    const seen: unknown[] = [];

    await memory.updateThreadMetadata({
      threadId: 'thread-1',
      update: latest => {
        seen.push(latest.metadata?.source);
        return { tracked: true };
      },
    });

    // The update was built from the subclass's read, not from the storage row.
    expect(seen).toEqual(['external']);
    expect((await store.getThreadById({ threadId: 'thread-1' }))?.metadata).toEqual({
      source: 'external',
      tracked: true,
    });
  });
});
