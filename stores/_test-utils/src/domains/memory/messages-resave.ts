import { randomUUID } from 'node:crypto';
import type { StorageThreadType } from '@mastra/core/memory';
import type { MastraStorage, MemoryStorage } from '@mastra/core/storage';
import { beforeAll, describe, expect, it } from 'vitest';
import type { TestCapabilities } from '../../factory';
import { createSampleMessageV2 } from './data';

/** Messages saved again or imported late, which must not reorder a conversation or a thread list. */
export function createMessagesResaveTest({
  storage,
  capabilities = {},
}: {
  storage: MastraStorage;
  capabilities?: TestCapabilities;
}) {
  describe('Messages saved again or late', () => {
    let memory: MemoryStorage;

    beforeAll(async () => {
      memory = (await storage.getStore('memory'))!;
    });

    async function seedThread(resourceId = `owner-${randomUUID()}`): Promise<StorageThreadType> {
      const yesterday = new Date(Date.now() - 86_400_000);
      return memory.saveThread({
        thread: {
          id: `thread-${randomUUID()}`,
          resourceId,
          title: 'Thread',
          metadata: {},
          createdAt: yesterday,
          updatedAt: yesterday,
        },
      });
    }
    const messageAt = (thread: StorageThreadType, createdAt: Date) =>
      createSampleMessageV2({ threadId: thread.id, resourceId: thread.resourceId, createdAt });

    /** A conversation of two messages, the first of which is edited and saved again with a later date. */
    async function saveFirstAgain() {
      const thread = await seedThread();
      const first = messageAt(thread, new Date('2026-01-01T10:00:00.000Z'));
      const second = messageAt(thread, new Date('2026-01-01T10:01:00.000Z'));
      await memory.saveMessages({ messages: [first, second] });

      const parts = [{ type: 'text' as const, text: 'edited' }];
      const again = { ...first, content: { ...first.content, parts }, createdAt: new Date('2026-01-01T12:00:00.000Z') };
      const saved = await memory.saveMessages({ messages: [again] });
      return { thread, first, second, again, parts, saved };
    }

    it.skipIf(capabilities.savedMessagesKeepCreatedAt === false)(
      'keeps the place of a message in its conversation when it is saved again with a later date',
      async () => {
        const { thread, first, second, parts } = await saveFirstAgain();

        const { messages } = await memory.listMessages({ threadId: thread.id });
        expect(messages.map(({ id, createdAt }) => ({ id, createdAt: new Date(createdAt) }))).toEqual([
          { id: first.id, createdAt: first.createdAt },
          { id: second.id, createdAt: second.createdAt },
        ]);
        expect(messages[0]!.content.parts).toEqual(parts);
      },
    );

    it(`returns the ${capabilities.saveMessagesReturnsStoredDate ? 'stored' : 'given'} date of a message saved again`, async () => {
      const { first, again, saved } = await saveFirstAgain();
      const { createdAt } = capabilities.saveMessagesReturnsStoredDate ? first : again;
      expect(saved.messages.map(message => new Date(message.createdAt))).toEqual([createdAt]);
    });

    it('keeps a thread at the top of the list when older messages are imported into it', async () => {
      const active = await seedThread();
      const other = await seedThread(active.resourceId);
      const { updatedAt: renamedAt } = await memory.updateThread({ id: active.id, title: 'Renamed', metadata: {} });

      await memory.saveMessages({ messages: [messageAt(active, new Date(Date.now() - 365 * 86_400_000))] });

      const { threads } = await memory.listThreads({
        filter: { resourceId: active.resourceId },
        orderBy: { field: 'updatedAt', direction: 'DESC' },
      });
      expect(threads.map(thread => thread.id)).toEqual([active.id, other.id]);
      expect(new Date(threads[0]!.updatedAt).getTime()).toBeGreaterThanOrEqual(new Date(renamedAt).getTime());
    });
  });
}
