import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { PersistableInMemoryMemory } from '../persistable-inmemory';

const createdAt = '2024-01-01T00:00:00.000Z';
const thread = {
  id: 'session-1',
  resourceId: 'resource_q1',
  title: 'Session 1',
  metadata: {},
  createdAt,
  updatedAt: createdAt,
};

describe('PersistableInMemoryMemory', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'persistable-inmemory-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('round-trips threads and messages through persist and hydrate', async () => {
    const writer = new PersistableInMemoryMemory();
    await writer.saveThread({ thread: { ...thread, createdAt: new Date(createdAt), updatedAt: new Date(createdAt) } });
    await writer.saveMessages({
      messages: [
        {
          id: 'm1',
          threadId: 'session-1',
          resourceId: 'resource_q1',
          role: 'user',
          createdAt: new Date(createdAt),
          content: { format: 2, parts: [{ type: 'text', text: 'My favorite color is blue' }] },
        },
      ],
    });
    await writer.persist(join(dir, 'db.json'));

    const reader = new PersistableInMemoryMemory({ readOnly: true });
    await reader.hydrate(join(dir, 'db.json'));

    const { messages } = await reader.listMessages({ threadId: 'session-1' });
    expect(messages.map(m => m.content.parts)).toEqual([[{ type: 'text', text: 'My favorite color is blue' }]]);
    expect(messages[0]!.createdAt).toEqual(new Date(createdAt));
  });

  it('reads data prepared by the old BenchmarkStore', async () => {
    await writeFile(
      join(dir, 'db.json'),
      JSON.stringify({
        mastra_threads: [['session-1', thread]],
        mastra_resources: [],
        mastra_messages: [
          [
            'm1',
            {
              id: 'm1',
              threadId: 'session-1',
              resourceId: 'resource_q1',
              role: 'user',
              type: 'text',
              createdAt,
              content: { format: 2, parts: [{ type: 'text', text: 'My favorite color is blue' }] },
            },
          ],
          ['m2', { id: 'm2', threadId: 'session-1', role: 'assistant', createdAt, content: 'Noted, blue.' }],
        ],
      }),
    );

    const store = new PersistableInMemoryMemory({ readOnly: true });
    await store.hydrate(join(dir, 'db.json'));

    expect(store.getStats()).toMatchObject({ threads: 1, messages: 2 });
    expect(await store.getThreadById({ threadId: 'session-1' })).toMatchObject({ resourceId: 'resource_q1' });
    const { messages } = await store.listMessages({ threadId: 'session-1' });
    expect(messages.map(m => [m.role, m.content.parts])).toEqual([
      ['user', [{ type: 'text', text: 'My favorite color is blue' }]],
      ['assistant', [{ type: 'text', text: 'Noted, blue.' }]],
    ]);
    expect(messages[0]!.createdAt).toEqual(new Date(createdAt));
  });
});
