import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PostgresStore } from '../../index';
import type { MemoryPG } from './index';

describe('exact include ids (#33098)', () => {
  let store: PostgresStore;
  let memory: MemoryPG;
  const prefix = `exact-include-${Date.now()}`;
  const threadId = `${prefix}-thread`;
  const resourceId = `${prefix}-resource`;

  beforeAll(async () => {
    store = new PostgresStore({
      id: 'exact-include-test',
      connectionString: process.env.DB_URL || 'postgresql://postgres:postgres@localhost:5434/mastra',
    });
    await store.init();
    memory = (await store.getStore('memory')) as MemoryPG;
    await memory.saveThread({
      thread: { id: threadId, resourceId, title: 't', metadata: {}, createdAt: new Date(), updatedAt: new Date() },
    });
    const createdAt = new Date('2026-01-01T00:00:00.000Z');
    await memory.saveMessages({
      messages: ['a', 'b'].map(name => ({
        id: `${prefix}-${name}`,
        threadId,
        resourceId,
        role: 'user' as const,
        createdAt,
        content: { format: 2 as const, parts: [{ type: 'text' as const, text: name }] },
      })),
    });
  });

  afterAll(async () => {
    await memory.deleteThread({ threadId });
    await store.close();
  });

  it('returns only the requested row when another row shares its timestamp', async () => {
    const { messages } = await memory.listMessages({
      threadId: `${prefix}-other-thread`,
      resourceId,
      include: [{ id: `${prefix}-a` }],
      perPage: 0,
    });
    expect(messages.map(m => m.id)).toEqual([`${prefix}-a`]);
  });
});
