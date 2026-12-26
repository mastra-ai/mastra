import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import type { DurableObjectStorage } from '@cloudflare/workers-types';
import { createSampleThread } from '@internal/storage-test-utils';
import type { MastraDBMessage, StorageThreadType } from '@mastra/core/memory';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { CloudflareDOStorage } from '../index';
import { startDurableObject } from './__tests__/workerd';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const messageOf = (thread: StorageThreadType, text: string): MastraDBMessage => ({
  id: randomUUID(),
  threadId: thread.id,
  resourceId: thread.resourceId,
  role: 'user',
  createdAt: new Date(),
  content: { format: 2, parts: [{ type: 'text', text }] },
});

describe('in a Durable Object', async () => {
  const object = await startDurableObject();
  const store = object.createStore('durability_');
  const other = object.createStore('durability_', 'other');
  beforeAll(() => store.init());
  afterAll(() => object.stop());

  it('keeps every metadata key and working memory entry written at the same time', async () => {
    const memory = (await store.getStore('memory'))!;
    const otherMemory = (await other.getStore('memory'))!;
    const thread = await memory.saveThread({ thread: createSampleThread() as StorageThreadType });
    const resourceId = randomUUID();
    const keys = Array.from({ length: 10 }, (_, i) => `key${i}`);
    await Promise.all(
      keys.flatMap((key, i) => {
        const target = i % 2 ? memory : otherMemory;
        return [
          target.updateThreadMetadata({ id: thread.id, update: () => ({ [key]: i }) }),
          target.mergeResourceWorkingMemory({
            resourceId,
            merge: existing => JSON.stringify({ ...JSON.parse(existing ?? '{}'), [key]: i }),
          }),
        ];
      }),
    );

    const expected = Object.fromEntries(keys.map((key, i) => [key, i]));
    expect((await memory.getThreadById({ threadId: thread.id }))?.metadata).toMatchObject(expected);
    // Working memory is text, also when it holds a JSON document.
    expect(JSON.parse((await memory.getResourceById({ resourceId }))!.workingMemory!)).toEqual(expected);
  });

  it.each(['a stored', 'a new'])('keeps the metadata of %s resource when only working memory is saved', async kind => {
    const memory = (await store.getStore('memory'))!;
    const resourceId = randomUUID();
    if (kind === 'a stored') await memory.updateResource({ resourceId, metadata: { plan: 'free' } });

    // Both read before either writes, and the working memory is written last.
    await object.callTogether(memory, 'updateResource', [
      { resourceId, metadata: { plan: 'pro' } },
      { resourceId, workingMemory: 'notes' },
    ]);

    expect(await memory.getResourceById({ resourceId })).toMatchObject({
      workingMemory: 'notes',
      metadata: { plan: 'pro' },
    });
  });

  it('saves none of a batch of messages when one of them fails', async () => {
    const memory = (await store.getStore('memory'))!;
    const thread = await memory.saveThread({ thread: createSampleThread() as StorageThreadType });
    // More than a Durable Object stores in one value
    const messages = [messageOf(thread, 'small'), messageOf(thread, 'x'.repeat(10_000_000))];
    await expect(memory.saveMessages({ messages })).rejects.toThrow();
    expect((await memory.listMessages({ threadId: thread.id })).messages).toEqual([]);
  });

  it('refuses to save a thread of another resource, and moves it with its messages', async () => {
    const memory = (await store.getStore('memory'))!;
    const thread = await memory.saveThread({ thread: createSampleThread() as StorageThreadType });
    await memory.saveMessages({ messages: [messageOf(thread, 'hi')] });

    await expect(memory.saveThread({ thread: { ...thread, resourceId: 'someone-else' } })).rejects.toMatchObject({
      id: expect.stringContaining('RESOURCE_ID_MISMATCH'),
    });

    await memory.updateThreadResourceId({ threadId: thread.id, resourceId: 'new-owner' });
    const { messages } = await memory.listMessages({ threadId: thread.id });
    expect(messages.map(message => message.resourceId)).toEqual(['new-owner']);
    expect((await memory.getThreadById({ threadId: thread.id }))?.resourceId).toBe('new-owner');
  });
});

/** Stands in for `ctx.storage`, so that two stores can run in this process. */
function sqliteStorage(): DurableObjectStorage {
  const db = new DatabaseSync(':memory:');
  return {
    sql: {
      exec: (query: string, ...bindings: SQLInputValue[]) => {
        const rows = db.prepare(query).all(...bindings);
        return { toArray: () => rows };
      },
    },
    transactionSync<T>(body: () => T): T {
      db.exec('BEGIN');
      try {
        const result = body();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  } as never;
}

it('initializes two stores that start together in one object', async () => {
  const storage = sqliteStorage();
  const stores = [new CloudflareDOStorage({ storage }), new CloudflareDOStorage({ storage })];
  await Promise.all(stores.map(store => store.init()));

  const memory = (await stores[1]!.getStore('memory'))!;
  const thread = await memory.saveThread({ thread: createSampleThread() as StorageThreadType });
  expect(await memory.getThreadById({ threadId: thread.id })).toMatchObject({ id: thread.id });
});

describe('with the deprecated `sql` option', () => {
  it('leaves the durable features off and keeps saving threads', async () => {
    const store = new CloudflareDOStorage({ sql: sqliteStorage().sql });
    await store.init();
    const memory = (await store.getStore('memory'))!;
    const workflows = (await store.getStore('workflows'))!;

    expect(memory.supportsPendingSignals).toBe(false);
    expect(memory.supportsAtomicWorkingMemoryMerge).toBe(false);
    expect(memory.tryAdmitSignalRun).toBeUndefined();
    expect(workflows.supportsConcurrentUpdates()).toBe(false);
    expect(workflows.supportsWorkflowStepGuards()).toBe(false);
    expect(workflows.supportsRunJournal()).toBe(false);

    const thread = await memory.saveThread({ thread: createSampleThread() as StorageThreadType });
    await memory.saveMessages({ messages: [messageOf(thread, 'hi')] });
    expect((await memory.listMessages({ threadId: thread.id })).messages).toHaveLength(1);
  });
});

describe('the code shared with @mastra/cloudflare-d1', () => {
  const here = new URL('./transactions/', import.meta.url);
  const d1 = new URL('../../../../cloudflare-d1/src/storage/transactions/', import.meta.url);

  it.each(readdirSync(d1))('is the same in both packages: %s', file => {
    expect(readFileSync(new URL(file, here), 'utf8')).toBe(readFileSync(new URL(file, d1), 'utf8'));
  });
});
