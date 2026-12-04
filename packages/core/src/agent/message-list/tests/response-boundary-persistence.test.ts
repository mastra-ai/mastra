import { describe, expect, it } from 'vitest';

import { MockMemory } from '../../../memory/mock';
import { InMemoryStore } from '../../../storage';
import { SaveQueueManager } from '../../save-queue';
import { MessageList } from '../message-list';

describe('MessageList response boundary after a save', () => {
  it.each([
    ['the same list', false],
    ['a list restored from a snapshot', true],
  ])(
    'Given a saved response in %s, When a signal rotates the id without a seal target and the list saves again, Then the stored row carries the boundary',
    async (_, restore) => {
      const storage = new InMemoryStore();
      const memory = new MockMemory({ storage });
      const threadId = 'thread-boundary';
      const resourceId = 'resource-boundary';
      await memory.createThread({ threadId, resourceId });
      const memoryStore = (await storage.getStore('memory'))!;
      const manager = new SaveQueueManager({ memory });
      let list = new MessageList({
        threadId,
        resourceId,
        generateMessageId: context => (context?.role === 'assistant' ? 'response-2' : 'user-1'),
      });
      list.add({ role: 'user', content: 'hi' }, 'input');
      list.add(
        {
          id: 'response-1',
          role: 'assistant',
          createdAt: new Date(),
          threadId,
          resourceId,
          content: { format: 2, parts: [{ type: 'text', text: 'first step' }] },
        },
        'response',
      );
      await manager.flushMessages(list, threadId);
      if (restore) {
        list = new MessageList({ threadId, resourceId }).deserialize(list.serialize());
      }

      list.rotateResponseMessageId();
      await manager.flushMessages(list, threadId);

      const rows = await memoryStore.listMessages({ threadId, perPage: false });
      const stored = rows.messages.find(message => message.id === 'response-1');
      expect(stored?.content.metadata?.mastra).toMatchObject({ responseBoundary: true });
    },
  );
});
