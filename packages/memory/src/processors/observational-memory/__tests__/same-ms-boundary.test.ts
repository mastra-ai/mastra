import { MessageList } from '@mastra/core/agent';
import type { MastraDBMessage } from '@mastra/core/agent';
import { InMemoryStore } from '@mastra/core/storage';
import { describe, expect, it } from 'vitest';

import { filterObservedMessages } from '../message-utils';
import { ObservationalMemory } from '../observational-memory';

const T = new Date('2026-01-01T10:00:00.000Z');

function message(id: string, at: Date): MastraDBMessage {
  return {
    id,
    role: 'user',
    createdAt: at,
    threadId: 'thread',
    resourceId: 'resource',
    content: { format: 2, parts: [{ type: 'text', text: `text-${id}` }] },
  };
}

function remainingIds(
  messages: MastraDBMessage[],
  record: { lastObservedAt: Date; observedMessageIds?: string[] },
  fallbackCursor?: { createdAt: string; id: string },
) {
  const messageList = new MessageList({ threadId: 'thread', resourceId: 'resource' });
  for (const msg of messages) messageList.add(msg, 'memory');
  filterObservedMessages({ messageList, record: record as never, fallbackCursor });
  return messageList.get.all.db().map(msg => msg.id);
}

describe('#27261 messages saved in the same millisecond as the observation boundary', () => {
  it('keeps an unobserved message that shares the boundary millisecond when the observed one is identified by id', () => {
    const ids = remainingIds([message('a', T), message('b', T)], { lastObservedAt: T, observedMessageIds: ['a'] });
    expect(ids).toEqual(['b']);
  });

  it('keeps it when the boundary message is only known from the thread cursor', () => {
    const ids = remainingIds(
      [message('a', T), message('b', T)],
      { lastObservedAt: T },
      { createdAt: T.toISOString(), id: 'a' },
    );
    expect(ids).toEqual(['b']);
  });

  it('still removes the observed message, everything older, and everything at the boundary when no boundary message is known', () => {
    const older = new Date(T.getTime() - 1);
    expect(
      remainingIds([message('old', older), message('a', T)], { lastObservedAt: T, observedMessageIds: ['a'] }),
    ).toEqual([]);
    expect(remainingIds([message('old', older), message('x', T)], { lastObservedAt: T })).toEqual([]);
  });

  it('still removes a same-millisecond message that has its own observed id', () => {
    const ids = remainingIds([message('a', T), message('b', T), message('c', T)], {
      lastObservedAt: T,
      observedMessageIds: ['a', 'b'],
    });
    expect(ids).toEqual(['c']);
  });

  describe('the Observer input', () => {
    const om = new ObservationalMemory({
      storage: new InMemoryStore().stores.memory,
      scope: 'thread',
      observation: { model: 'openai/gpt-4o-mini', messageTokens: 1000 },
      reflection: { model: 'openai/gpt-4o-mini', observationTokens: 1000 },
    });
    const unobserved = (messages: MastraDBMessage[], record: object) =>
      om.getUnobservedMessages(messages, record as never).map(msg => msg.id);

    it('includes the tied unobserved message once an observed message identifies the boundary', () => {
      expect(unobserved([message('a', T), message('b', T)], { lastObservedAt: T, observedMessageIds: ['a'] })).toEqual([
        'b',
      ]);
    });

    it('includes the tied unobserved message when the observed one is no longer in the list', () => {
      expect(unobserved([message('b', T)], { lastObservedAt: T, observedMessageIds: ['a'] })).toEqual(['b']);
    });

    it('agrees with the prune rule when the record lists no ids but the thread cursor is on the boundary', () => {
      const cursor = { createdAt: T.toISOString(), id: 'a' };
      const record = { lastObservedAt: T, observedMessageIds: [] };
      expect(
        om.getUnobservedMessages([message('b', T)], record as never, { fallbackCursor: cursor }).map(m => m.id),
      ).toEqual(['b']);
      expect(remainingIds([message('b', T)], record, cursor)).toEqual(['b']);
      expect(unobserved([message('b', T)], record)).toEqual([]);
    });

    it('keeps excluding messages at the boundary when the record lists no observed ids', () => {
      expect(unobserved([message('x', T)], { lastObservedAt: T })).toEqual([]);
      expect(unobserved([message('x', T)], { lastObservedAt: T, observedMessageIds: [] })).toEqual([]);
    });
  });
});

describe('#27261 other threads in resource scope', () => {
  it('includes a message saved in the boundary millisecond of another thread', async () => {
    const storage = new InMemoryStore().stores.memory;
    const resourceId = 'resource';
    for (const id of ['cur', 'other']) {
      await storage.saveThread({
        thread: {
          id,
          resourceId,
          title: id,
          metadata:
            id === 'other'
              ? {
                  mastra: {
                    om: {
                      lastObservedAt: T.toISOString(),
                      lastObservedMessageCursor: { createdAt: T.toISOString(), id: 'a' },
                    },
                  },
                }
              : {},
          createdAt: T,
          updatedAt: T,
        },
      });
    }
    await storage.saveMessages({ messages: [{ ...message('tied', T), threadId: 'other' }] });
    const om = new ObservationalMemory({
      storage,
      scope: 'resource',
      observation: { model: 'openai/gpt-4o-mini', messageTokens: 1000 },
      reflection: { model: 'openai/gpt-4o-mini', observationTokens: 1000 },
    });
    expect(await om.getOtherThreadsContext(resourceId, 'cur')).toContain('text-tied');
  });
});
