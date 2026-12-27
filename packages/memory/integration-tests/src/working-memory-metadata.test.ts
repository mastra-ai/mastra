import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getThreadOMMetadata } from '@mastra/core/memory';
import { InMemoryStore } from '@mastra/core/storage';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { describe, expect, it } from 'vitest';

describe.each(['in-memory', 'libsql'])('%s thread working memory', adapter => {
  it.each(['updateWorkingMemory', '__experimental_updateWorkingMemoryVNext'] as const)(
    '%s preserves an observation committed just before the working-memory write',
    async method => {
      const dir = await mkdtemp(join(tmpdir(), 'working-memory-'));
      const storage =
        adapter === 'in-memory'
          ? new InMemoryStore()
          : new LibSQLStore({ id: randomUUID(), url: `file:${join(dir, 'test.db')}` });
      try {
        await storage.init();
        const memory = new Memory({ storage, options: { workingMemory: { enabled: true, scope: 'thread' } } });
        const store = (await storage.getStore('memory'))!;
        const threadId = randomUUID();
        const resourceId = randomUUID();
        await store.saveThread({
          thread: {
            id: threadId,
            resourceId,
            title: 'Test',
            metadata: { mastra: { om: { currentTask: 'old' } } },
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        });
        const cursor = { id: 'observed', createdAt: new Date().toISOString() };
        const patch = store.patchThread.bind(store);
        const update = store.updateThreadMetadata.bind(store);
        // Interleave once at the entry to either write API, before the store takes its lock.
        let committed = false;
        async function observe() {
          if (committed) return;
          committed = true;
          await update({ id: threadId, update: () => ({ mastra: { om: { lastObservedMessageCursor: cursor } } }) });
        }
        store.patchThread = async args => {
          await observe();
          return patch(args);
        };
        store.updateThreadMetadata = async args => {
          await observe();
          return update(args);
        };
        await memory[method]({ threadId, resourceId, workingMemory: 'notes' });
        const thread = await store.getThreadById({ threadId });
        expect(committed).toBe(true);
        expect(thread?.metadata?.workingMemory).toBe('notes');
        expect(getThreadOMMetadata(thread?.metadata)?.lastObservedMessageCursor).toEqual(cursor);
      } finally {
        if (storage instanceof LibSQLStore) await storage.close();
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});
