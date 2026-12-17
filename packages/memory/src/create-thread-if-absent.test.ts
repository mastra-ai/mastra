import { InMemoryStore } from '@mastra/core/storage';
import { describe, expect, it } from 'vitest';
import { Memory } from './index';

// Thread admission creates a new conversation's thread without overwriting one another caller created first
// (COR-1713). The creation goes through Memory, so what saveThread applies to a new thread applies here too.

describe('Memory.createThreadIfAbsent', () => {
  it('creates a thread once; a second caller gets the stored thread unchanged', async () => {
    const storage = new InMemoryStore();
    const memory = new Memory({ storage });
    expect(await memory.canCreateThreadIfAbsent()).toBe(true);

    const first = await memory.createThreadIfAbsent({ threadId: 't-1', resourceId: 'alice', title: 'Refund' });
    const second = await memory.createThreadIfAbsent({ threadId: 't-1', resourceId: 'mallory', title: 'Mine now' });

    expect(first).toMatchObject({ created: true, thread: { resourceId: 'alice', title: 'Refund' } });
    expect(second).toMatchObject({ created: false, thread: { resourceId: 'alice', title: 'Refund' } });
    expect(await memory.getThreadById({ threadId: 't-1' })).toMatchObject({ resourceId: 'alice', title: 'Refund' });
  });

  it('applies working memory carried in the new thread metadata, as saveThread does', async () => {
    const storage = new InMemoryStore();
    const memory = new Memory({ storage, options: { workingMemory: { enabled: true } } });
    await memory.createThreadIfAbsent({
      threadId: 't-2',
      resourceId: 'alice',
      metadata: { workingMemory: '# Customer\n- prefers email' },
    });
    const resource = await (await storage.getStore('memory'))!.getResourceById({ resourceId: 'alice' });
    expect(resource?.workingMemory).toContain('prefers email');
  });

  it('a memory that saves threads its own way is never bypassed', async () => {
    class AuditedMemory extends Memory {
      override async saveThread(args: Parameters<Memory['saveThread']>[0]) {
        return super.saveThread(args);
      }
    }
    const memory = new AuditedMemory({ storage: new InMemoryStore() });
    expect(await memory.canCreateThreadIfAbsent()).toBe(false);
    expect(await memory.createThreadIfAbsent({ threadId: 't-3', resourceId: 'alice' })).toBeUndefined();
    expect(await memory.getThreadById({ threadId: 't-3' })).toBeNull();
  });
});
