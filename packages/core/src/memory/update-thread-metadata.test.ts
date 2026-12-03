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
