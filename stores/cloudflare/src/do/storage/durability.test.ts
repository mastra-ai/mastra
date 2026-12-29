import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import type { DurableObjectStorage } from '@cloudflare/workers-types';
import { createSampleThread } from '@internal/storage-test-utils';
import { Mastra } from '@mastra/core/mastra';
import type { MastraDBMessage, StorageThreadType } from '@mastra/core/memory';
import { createTool } from '@mastra/core/tools';
import * as workflowsApi from '@mastra/core/workflows';
import * as evented from '@mastra/core/workflows/evented';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';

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

  it.each([
    ['default', 1],
    ['default', 2],
    ['evented', 1],
    ['evented', 2],
  ] as const)('stores the canceled status of a suspended run, %s engine, storage v%i', async (engine, version) => {
    const id = `cancel-${engine}-${version}`;
    const { createStep, createWorkflow } = engine === 'evented' ? evented : workflowsApi;
    const wait = createStep({
      id: 'wait',
      inputSchema: z.any(),
      outputSchema: z.any(),
      execute: async ({ suspend }: any) => suspend({}),
    });
    const options = { storageVersion: version };
    const workflow = createWorkflow({ id, inputSchema: z.any(), outputSchema: z.any(), options })
      .then(wait as any)
      .commit();
    const mastra = new Mastra({ logger: false, storage: store, workflows: { [id]: workflow as any } });
    await mastra.startWorkers();
    onTestFinished(() => mastra.stopWorkers());

    const run = await workflow.createRun();
    expect((await run.start({ inputData: {} })).status).toBe('suspended');
    await (await workflow.createRun({ runId: run.runId })).cancel();

    const workflows = (await other.getStore('workflows'))!;
    expect(await workflows.loadWorkflowRunStatus({ workflowName: id, runId: run.runId })).toBe('canceled');
    expect((await workflows.loadWorkflowRunHeader({ workflowName: id, runId: run.runId })) !== null).toBe(
      version === 2,
    );
  });

  it('loads and runs a dynamic workflow in a Mastra instance started later', async () => {
    const start = async (storage: CloudflareDOStorage) => {
      const double = createTool({
        id: 'double',
        description: 'Doubles a number',
        inputSchema: z.object({ value: z.number() }),
        outputSchema: z.object({ doubled: z.number() }),
        execute: async ({ value }) => ({ doubled: value * 2 }),
      });
      const mastra = new Mastra({ logger: false, storage, tools: { double } });
      await mastra.startWorkers();
      onTestFinished(() => mastra.stopWorkers());
      return mastra;
    };
    const schemaOf = (property: string) => ({
      type: 'object',
      properties: { [property]: { type: 'number' } },
      required: [property],
    });
    const first = await start(store);
    await first.addDynamicWorkflow({
      id: 'dynamic',
      inputSchema: schemaOf('value'),
      outputSchema: schemaOf('doubled'),
      graph: [{ type: 'tool', id: 'double', toolId: 'double' }],
    });

    const later = await start(other);
    const run = await later.getWorkflow('dynamic').createRun();
    expect(await run.start({ inputData: { value: 21 } })).toMatchObject({ status: 'success', result: { doubled: 42 } });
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

    const definitions = (await store.getStore('workflowDefinitions'))!;
    const definition = { id: 'dynamic', inputSchema: false, outputSchema: {}, graph: [] };
    await Promise.all([
      definitions.upsert({ ...definition, description: 'both' }),
      definitions.upsert({ ...definition, authorId: 'me' }),
    ]);
    expect((await definitions.list()).definitions).toMatchObject([
      { inputSchema: false, description: 'both', authorId: 'me' },
    ]);
  });
});

describe('the code shared with @mastra/cloudflare-d1', () => {
  const here = new URL('./transactions/', import.meta.url);
  const d1 = new URL('../../../../cloudflare-d1/src/storage/transactions/', import.meta.url);

  it.each(readdirSync(d1))('is the same in both packages: %s', file => {
    expect(readFileSync(new URL(file, here), 'utf8')).toBe(readFileSync(new URL(file, d1), 'utf8'));
  });
});
