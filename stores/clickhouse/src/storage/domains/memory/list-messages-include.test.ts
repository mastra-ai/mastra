import { randomUUID } from 'node:crypto';
import type { MastraDBMessage } from '@mastra/core/memory';
import { beforeAll, describe, expect, it } from 'vitest';
import { MemoryStorageClickhouse } from './index';

const memory = new MemoryStorageClickhouse({
  url: process.env.CLICKHOUSE_URL || 'http://localhost:8123',
  username: process.env.CLICKHOUSE_USERNAME || 'default',
  password: process.env.CLICKHOUSE_PASSWORD || 'password',
});

async function createThread() {
  const id = randomUUID();
  const now = new Date();
  await memory.saveThread({ thread: { id, resourceId: 'resource', title: '', createdAt: now, updatedAt: now } });
  return id;
}

const message = (id: string, threadId: string, createdAt: Date): MastraDBMessage => ({
  id,
  threadId,
  resourceId: 'resource',
  role: 'user',
  type: 'text',
  content: { format: 2, parts: [{ type: 'text', text: id }] },
  createdAt,
});

describe('listMessages include (#34062)', () => {
  beforeAll(async () => {
    await memory.init();
  });

  it.each([
    ['a', 0, 0, ['a']],
    ['b', 0, 0, ['b']],
    ['a', 0, 1, ['a', 'b']],
    ['b', 1, 1, ['a', 'b', 'c']],
    ['c', 1, 1, ['b', 'c', 'd']],
    ['c', 5, 5, ['a', 'b', 'c', 'd']],
  ])('finds %s with %i before and %i after among tied messages', async (id, before, after, expected) => {
    const threadId = await createThread();
    const tied = new Date('2026-01-01T00:00:00.000Z');
    await memory.saveMessages({
      messages: [
        ...['a', 'b', 'c'].map(name => message(`${threadId}-${name}`, threadId, tied)),
        message(`${threadId}-d`, threadId, new Date('2026-01-01T00:00:01.000Z')),
      ],
    });

    for (const resourceId of [undefined, 'resource']) {
      const { messages } = await memory.listMessages({
        threadId,
        resourceId,
        perPage: 0,
        include: [{ id: `${threadId}-${id}`, withPreviousMessages: before, withNextMessages: after }],
      });
      expect(messages.map(m => m.id)).toEqual(expected.map(name => `${threadId}-${name}`));
    }
  });

  it.each([
    [1200, 0],
    [400, 1],
  ])('takes %i includes with %i message(s) either side', async (count, neighbours) => {
    const threadId = await createThread();
    const ids = Array.from({ length: count }, (_, i) => `${threadId}-${String(i).padStart(4, '0')}`);
    await memory.saveMessages({ messages: ids.map((id, i) => message(id, threadId, new Date(1767225600000 + i))) });

    const { messages } = await memory.listMessages({
      threadId,
      perPage: 0,
      include: ids.map(id => ({ id, withPreviousMessages: neighbours, withNextMessages: neighbours })),
    });
    expect(messages.map(m => m.id)).toEqual(ids);
  });

  it('takes 1,200 thread ids', async () => {
    const threadId = await createThread();
    await memory.saveMessages({ messages: [message(`${threadId}-a`, threadId, new Date())] });

    const { messages, total } = await memory.listMessages({
      threadId: [threadId, ...Array.from({ length: 1199 }, () => randomUUID())],
    });
    expect(messages.map(m => m.id)).toEqual([`${threadId}-a`]);
    expect(total).toBe(1);
  });
});
