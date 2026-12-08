import type { MastraDBMessage } from '@mastra/core/agent';
import { InMemoryStore } from '@mastra/core/storage';
import { beforeEach, describe, expect, it } from 'vitest';

import { Memory } from './index';

/**
 * A caller that lists a page of history and asks for specific messages next to it (a
 * thread view jumping to a search hit) passes `include` to `recall`. It used to be
 * ignored, so the page came back without the messages the caller asked for.
 */
describe('recall honors the caller include', () => {
  const resourceId = 'include-user';
  const threadId = 'include-thread';
  let storage: InMemoryStore;
  let memory: Memory;

  const message = (id: string, minute: number, thread = threadId): MastraDBMessage =>
    ({
      id,
      role: minute % 2 === 0 ? 'assistant' : 'user',
      threadId: thread,
      resourceId,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute)),
      content: { format: 2, parts: [{ type: 'text', text: id }] },
    }) as MastraDBMessage;

  beforeEach(async () => {
    storage = new InMemoryStore();
    memory = new Memory({ storage });
    await memory.saveThread({
      thread: {
        id: threadId,
        resourceId,
        title: 'include',
        metadata: {},
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });
    await memory.saveMessages({ messages: [1, 2, 3, 4, 5, 6].map(n => message(`m${n}`, n)) });
  });

  it('returns the page plus the included messages and their context, as the store read does', async () => {
    const query = {
      threadId,
      resourceId,
      perPage: 1,
      page: 0,
      orderBy: { field: 'createdAt' as const, direction: 'DESC' as const },
      include: [{ id: 'm2', withPreviousMessages: 1 }],
    };
    const store = await (await storage.getStore('memory'))!.listMessages(query);
    const recalled = await memory.recall(query);

    expect(store.messages.map(m => m.id)).toEqual(['m6', 'm2', 'm1']);
    // recall returns oldest first whatever the query asked for.
    expect(recalled.messages.map(m => m.id)).toEqual(['m1', 'm2', 'm6']);
    expect(recalled).toMatchObject({ total: store.total, page: 0, perPage: 1, hasMore: store.hasMore });
  });

  it('leaves out an included message that belongs to another thread', async () => {
    await memory.saveThread({
      thread: { id: 'other', resourceId, title: 'other', metadata: {}, createdAt: new Date(), updatedAt: new Date() },
    });
    await memory.saveMessages({ messages: [message('o1', 1, 'other')] });

    const recalled = await memory.recall({
      threadId,
      resourceId,
      perPage: 1,
      orderBy: { field: 'createdAt', direction: 'DESC' },
      include: [{ id: 'o1' }, { id: 'm2' }],
    });

    expect(recalled.messages.map(m => m.id)).toEqual(['m2', 'm6']);
  });

  it('includes inherited messages on a branch and leaves out messages the branch cannot reach', async () => {
    const { thread: branch } = await memory.branchThread({ threadId, branchPointMessageId: 'm3' });
    await memory.saveMessages({ messages: [message('b7', 7, branch.id)] });

    const recalled = await memory.recall({
      threadId: branch.id,
      resourceId,
      perPage: 1,
      orderBy: { field: 'createdAt', direction: 'DESC' },
      include: [{ id: 'm1' }, { id: 'm5' }],
    });

    expect(recalled.messages.map(m => m.id)).toEqual(['m1', 'b7']);
    expect(recalled).toMatchObject({ total: 4, hasMore: true });
  });
});
