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

describe('response boundaries in shared history', () => {
  function history(ownReply = false) {
    const list = new MessageList({ threadId: 'B', resourceId: 'shared' });
    if (ownReply)
      list.add({ ...assistantMessage('own', 'previous reply'), threadId: 'B', createdAt: new Date(1) }, 'memory');
    list.add({ ...assistantMessage('other', 'borrowed reply'), threadId: 'A', createdAt: new Date(2) }, 'memory');
    list.add({ role: 'user', content: 'next question' }, 'input');
    return list;
  }

  it('rotates without promoting another chat’s reply when the target is absent', () => {
    const list = history();
    const original = structuredClone(list.get.remembered.db());
    expect(original.map(m => m.id)).toEqual(['other']);
    expect(list.rotateResponseMessageId('missing')).not.toBe('missing');
    expect(list.get.response.db()).toEqual([]);
    expect(list.get.remembered.db()).toEqual(original);
  });

  it('skips a newer borrowed reply to seal the current chat’s previous reply', () => {
    const list = history(true);
    list.rotateResponseMessageId('missing');
    const messages = list.get.all.db();
    expect(messages.find(m => m.id === 'own')?.content.metadata?.mastra).toMatchObject({ responseBoundary: true });
    expect(messages.find(m => m.id === 'other')?.content.metadata?.mastra).toBeUndefined();
  });

  it.each([undefined, 'other'])('refuses a borrowed boundary with target %s', id => {
    const list = history();
    expect(list.markResponseMessageBoundary(id)).toBe(false);
    expect(list.get.response.db()).toEqual([]);
  });

  it('seals an in-flight response after observation moves it to memory', () => {
    const list = new MessageList({ threadId: 'B' });
    list.add({ ...assistantMessage('own', 'partial'), threadId: 'B' }, 'response');
    const state = list.serialize();
    list.deserialize({
      ...state,
      memoryMessages: ['own'],
      newResponseMessages: [],
      newResponseMessagesPersisted: ['own'],
    });
    expect(list.get.remembered.db().map(m => m.id)).toContain('own');
    expect(list.markResponseMessageBoundary()).toBe(true);
    expect(list.get.response.db()[0]?.content.metadata?.mastra).toMatchObject({ responseBoundary: true });
  });

  it.each([undefined, 'B'])('seals messages with missing ownership on a list for %s', threadId => {
    const list = new MessageList({ threadId });
    list.add(assistantMessage('own', 'partial'), 'response');
    expect(list.markResponseMessageBoundary()).toBe(true);
    expect(list.get.response.db()[0]?.content.metadata?.mastra).toMatchObject({ responseBoundary: true });
  });

  it.each(['open', 'enrich'])('does not %s a step on another chat’s reply', action => {
    const list = new MessageList({ threadId: 'B' });
    const borrowed = { ...assistantMessage('other', 'reply'), threadId: 'A' };
    if (action === 'enrich') borrowed.content.parts.push({ type: 'step-start' });
    list.add(borrowed, 'memory');
    const original = structuredClone(list.get.remembered.db());
    if (action === 'open') expect(list.openStepBoundary()).toEqual({ appended: false });
    else expect(list.enrichLastStepStart('model')).toBe(false);
    expect(list.get.response.db()).toEqual([]);
    expect(list.get.remembered.db()).toEqual(original);
  });
});
