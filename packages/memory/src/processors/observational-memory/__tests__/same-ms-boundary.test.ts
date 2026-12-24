import { MessageList } from '@mastra/core/agent';
import type { MastraDBMessage } from '@mastra/core/agent';
import { InMemoryStore } from '@mastra/core/storage';
import { describe, expect, it, vi } from 'vitest';

import { BufferingCoordinator } from '../buffering-coordinator';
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
    const unobserved = async (messages: MastraDBMessage[], fields: object) => {
      const record = { id: 'record', threadId: 'thread', ...fields } as never;
      const fallbackCursor = await om.getBoundaryCursor(record, messages);
      return om.getUnobservedMessages(messages, record, { fallbackCursor }).map(msg => msg.id);
    };

    it('includes the tied unobserved message once an observed message identifies the boundary', async () => {
      expect(
        await unobserved([message('a', T), message('b', T)], { lastObservedAt: T, observedMessageIds: ['a'] }),
      ).toEqual(['b']);
    });

    it('includes the tied unobserved message when the observed one is no longer in the list', async () => {
      expect(await unobserved([message('b', T)], { lastObservedAt: T, observedMessageIds: ['a'] })).toEqual(['b']);
    });

    it('agrees with the prune rule when the record lists no ids but the thread cursor is on the boundary', async () => {
      const cursor = { createdAt: T.toISOString(), id: 'a' };
      const record = { lastObservedAt: T, observedMessageIds: [] };
      expect(
        om.getUnobservedMessages([message('b', T)], record as never, { fallbackCursor: cursor }).map(m => m.id),
      ).toEqual(['b']);
      expect(remainingIds([message('b', T)], record, cursor)).toEqual(['b']);
      expect(await unobserved([message('b', T)], record)).toEqual([]);
    });

    it('leaves out the cursor message when a buffered chunk supplies the only recorded ids', () => {
      const record = {
        lastObservedAt: T,
        observedMessageIds: [],
        bufferedObservationChunks: [{ messageIds: ['c'] }],
      };
      const later = new Date(T.getTime() + 5);
      const messages = [message('a', T), message('b', T), message('c', later), message('d', later)];
      const remaining = om.getUnobservedMessages(messages, record as never, {
        excludeBuffered: true,
        fallbackCursor: { createdAt: T.toISOString(), id: 'a' },
      });
      expect(remaining.map(m => m.id)).toEqual(['b', 'd']);
    });

    it('keeps excluding messages at the boundary when the record lists no observed ids', async () => {
      expect(await unobserved([message('x', T)], { lastObservedAt: T })).toEqual([]);
      expect(await unobserved([message('x', T)], { lastObservedAt: T, observedMessageIds: [] })).toEqual([]);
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

  it.each(['cur', 'other'])(
    'keeps and counts a tied message when the observed one is not in the list and is in thread "%s"',
    async observedIn => {
      const storage = new InMemoryStore().stores.memory;
      const resourceId = 'resource';
      for (const id of ['cur', 'other']) {
        await storage.saveThread({ thread: { id, resourceId, title: id, createdAt: T, updatedAt: T } });
      }
      const tied = { ...message('b', T), threadId: 'cur' };
      await storage.saveMessages({ messages: [{ ...message('a', T), threadId: observedIn }, tied] });
      const om = new ObservationalMemory({
        storage,
        scope: 'resource',
        observation: { model: 'openai/gpt-4o-mini', messageTokens: 1000 },
        reflection: { model: 'openai/gpt-4o-mini', observationTokens: 1000 },
      });
      const { id } = await om.getOrCreateRecord('cur', resourceId);
      await storage.updateActiveObservations({
        id,
        observations: '* observed a',
        tokenCount: 5,
        lastObservedAt: T,
        observedMessageIds: ['a'],
      });

      const kept = await om.pruneObserved({ threadId: 'cur', resourceId, messages: [tied] });
      expect(kept.map(m => m.id)).toEqual(['b']);
      const status = await om.getStatus({ threadId: 'cur', resourceId, messages: [tied] });
      expect(status.pendingTokens).toBeGreaterThan(0);
    },
  );
});

describe('#27261 buffering when every unobserved message shares the boundary millisecond', () => {
  const threadId = 'thread';
  const resourceId = 'resource';
  // Long enough to cross one buffer interval (1,000 tokens) but not the 10,000 token threshold.
  const longText = 'alpha beta gamma delta '.repeat(400);

  async function setup(tiedText = longText) {
    BufferingCoordinator.lastBufferedAtTime.clear();
    BufferingCoordinator.lastBufferedBoundary.clear();
    const storage = new InMemoryStore().stores.memory;
    await storage.saveThread({ thread: { id: threadId, resourceId, title: 't', createdAt: T, updatedAt: T } });
    const om = new ObservationalMemory({
      storage,
      scope: 'thread',
      observation: { model: 'openai/gpt-4o-mini', messageTokens: 10_000, bufferTokens: 1_000, blockAfter: 1.2 },
      reflection: { model: 'openai/gpt-4o-mini', observationTokens: 1_000_000 },
    });
    const observed: string[][] = [];
    vi.spyOn(om.observer, 'call').mockImplementation(async (_context, messages) => {
      observed.push(messages.map(m => m.id));
      return { observations: '* user asked something' } as Awaited<ReturnType<typeof om.observer.call>>;
    });
    const tied = message('b', T);
    tied.content.parts = [{ type: 'text', text: tiedText }];
    await storage.saveMessages({ messages: [message('a', T), tied] });
    const { id } = await om.getOrCreateRecord(threadId, resourceId);
    await storage.updateActiveObservations({
      id,
      observations: '* observed a',
      tokenCount: 10,
      lastObservedAt: T,
      observedMessageIds: ['a'],
    });
    const record = async () => (await storage.getObservationalMemory(threadId, resourceId))!;
    const chunkIds = async () => ((await record()).bufferedObservationChunks ?? []).map(chunk => chunk.messageIds);
    const later = message('c', new Date(T.getTime() + 5));
    later.content.parts = [{ type: 'text', text: longText }];
    return { storage, om, observed, tied, later, record, chunkIds };
  }

  it('buffer() makes no Observer call, then buffers the message with the next newer one', async () => {
    const { storage, om, observed, tied, later, record, chunkIds } = await setup();

    expect((await om.buffer({ threadId, resourceId, skipMinimumTokenCheck: true })).buffered).toBe(false);
    expect(observed).toEqual([]);
    expect(await chunkIds()).toEqual([]);
    expect(om.getUnobservedMessages([message('a', T), tied], await record()).map(m => m.id)).toEqual(['b']);

    await storage.saveMessages({ messages: [later] });
    expect((await om.buffer({ threadId, resourceId, skipMinimumTokenCheck: true })).buffered).toBe(true);
    expect(observed).toEqual([['b', 'c']]);
    expect(await chunkIds()).toEqual([['b', 'c']]);
  });

  it('triggerAsyncBuffering() makes no Observer call, then buffers the message with the next newer one', async () => {
    const { storage, om, observed, tied, later, record, chunkIds } = await setup();
    const trigger = async (pendingTokens: number, unobservedMessages: MastraDBMessage[]) => {
      await om.triggerAsyncBuffering({
        threadId,
        resourceId,
        record: await record(),
        pendingTokens,
        unbufferedPendingTokens: pendingTokens,
        unobservedMessages,
        threshold: 10_000,
      });
      await om.settled({ threadId, resourceId });
    };

    await trigger(1_600, [tied]);
    expect(observed).toEqual([]);
    expect(await chunkIds()).toEqual([]);

    await storage.saveMessages({ messages: [later] });
    await trigger(3_200, [tied, later]);
    expect(observed).toEqual([['b', 'c']]);
    expect(await chunkIds()).toEqual([['b', 'c']]);
  });

  async function runSteps(om: ObservationalMemory, messages: MastraDBMessage[], steps: number) {
    const messageList = new MessageList({ threadId, resourceId });
    for (const m of messages) messageList.add(m, 'memory');
    const turn = om.beginTurn({ threadId, resourceId, messageList });
    await turn.start();
    for (let step = 0; step < steps; step++) {
      await turn.step(step).prepare();
      await om.settled({ threadId, resourceId });
    }
    await turn.end();
    await om.settled({ threadId, resourceId });
    return messageList;
  }

  it('does not try to buffer the message again on every step, and keeps it in context', async () => {
    const { om, observed, tied } = await setup();
    const buffer = vi.spyOn(om, 'buffer');
    const messageList = await runSteps(om, [message('a', T), tied], 3);

    expect(buffer).toHaveBeenCalledTimes(1);
    expect(observed).toEqual([]);
    expect(messageList.get.all.db().map(m => m.id)).toContain('b');
  });

  it('still observes the message when it alone passes the blocking threshold', async () => {
    const { om, observed, tied, record } = await setup(longText.repeat(12));
    await runSteps(om, [message('a', T), tied], 1);

    expect(observed.flat()).toEqual(['b']);
    expect((await record()).observedMessageIds).toEqual(expect.arrayContaining(['a', 'b']));
  });
});
