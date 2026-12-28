import { describe, expect, it } from 'vitest';

import { MessageList } from '../message-list';
import type { MastraDBMessage } from '../state/types';

function assistantMessage(id: string, text: string): MastraDBMessage {
  return {
    id,
    role: 'assistant',
    createdAt: new Date(),
    content: {
      format: 2,
      parts: [{ type: 'text', text }],
    },
  };
}

describe('MessageList response message rotation', () => {
  it('keeps a recalled boundary when the stored message is loaded again', () => {
    const list = new MessageList();
    list.add(assistantMessage('previous', 'old'), 'memory');
    list.rotateResponseMessageId();
    list.add(assistantMessage('previous', 'updated'), 'memory');
    expect(list.get.all.db()[0]?.content.metadata?.mastra).toMatchObject({ responseBoundary: true });
  });

  it.each([
    ['Given a rotated response id, When the next response arrives, Then it lands in its own message', 'response-1'],
    [
      'Given a seal target that is not in the list, When the id rotates, Then the tail is sealed anyway',
      'never-persisted',
    ],
  ] as const)('%s', (_title, input) => {
    const messageList = new MessageList({
      threadId: 'thread-1',
      generateMessageId: context => (context?.role === 'assistant' ? 'response-2' : 'user-1'),
    });
    messageList.add({ role: 'user', content: 'hi' }, 'input');
    messageList.add(assistantMessage('response-1', 'first'), 'response');

    const nextMessageId = messageList.rotateResponseMessageId(input);
    messageList.add(assistantMessage(nextMessageId, 'second'), 'response');

    const assistantMessages = messageList.get.all.db().filter(message => message.role === 'assistant');
    expect(assistantMessages.map(message => message.id)).toEqual(['response-1', 'response-2']);
  });
});
