import { randomUUID } from 'node:crypto';
import {
  createSampleThread,
  createSignalAdmissionTest,
  createWorkflowStepGuardTests,
} from '@internal/storage-test-utils';
import { Mastra } from '@mastra/core/mastra';
import type { StorageThreadType } from '@mastra/core/memory';
import {
  pendingQueueThreadId,
  queuedQueueThreadId,
  RUN_FENCE_CONFLICT_ERROR_ID,
  takenQueueThreadId,
} from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import * as workflowsApi from '@mastra/core/workflows';
import type { WorkflowRunState } from '@mastra/core/workflows';
import * as evented from '@mastra/core/workflows/evented';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';

import type { D1Client } from './index';
import { D1Store } from './index';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const mf = new Miniflare({ modules: true, script: 'export default {};', d1Databases: { TEST_DB: ':memory:' } });
const binding = await mf.getD1Database('TEST_DB');

const tablePrefix = 'durability_';
const store = new D1Store({ id: 'durability', binding, tablePrefix });
const peer = new D1Store({ id: 'durability-peer', binding, tablePrefix });

beforeAll(async () => {
  await store.init();
});
afterAll(async () => {
  await mf.dispose();
});

function snapshotOf(runId: string, status: WorkflowRunState['status'] = 'running'): WorkflowRunState {
  return {
    runId,
    status,
    value: {},
    context: { input: {} },
    activePaths: [],
    activeStepsPath: {},
    serializedStepGraph: [],
    suspendedPaths: {},
    resumeLabels: {},
    waitingPaths: {},
    timestamp: Date.now(),
  } as unknown as WorkflowRunState;
}

describe('signal admission', () => {
  createSignalAdmissionTest({
    storage: store,
    peerStorage: peer,
    inspect: {
      async signalRows(threadId) {
        const ids = [pendingQueueThreadId(threadId), takenQueueThreadId(threadId), queuedQueueThreadId(threadId)];
        const { results } = await binding
          .prepare(`SELECT id, thread_id FROM ${tablePrefix}mastra_messages WHERE thread_id IN (?, ?, ?)`)
          .bind(...ids)
          .all<{ id: string; thread_id: string }>();
        return Object.fromEntries(results.map(row => [row.id, row.thread_id.replace(threadId, 'T')]));
      },
      async fenceGeneration(runId) {
        const row = await binding
          .prepare(`SELECT generation FROM ${tablePrefix}mastra_memory_run_fences WHERE runId = ?`)
          .bind(runId)
          .first<{ generation: number }>();
        return row?.generation;
      },
    },
  });
});

describe('step guards across two stores', () => {
  createWorkflowStepGuardTests({ storage: store, peerStorage: peer });
});

describe('Workers that start at the same time', () => {
  it.each(['an empty database', 'a database of an earlier version'])('all initialize %s', async database => {
    const prefix = `init_${randomUUID().slice(0, 8)}_`;
    if (database !== 'an empty database') {
      await binding
        .prepare(
          `CREATE TABLE ${prefix}mastra_threads (id TEXT NOT NULL PRIMARY KEY, resourceId TEXT NOT NULL, title TEXT NOT NULL,
            metadata TEXT, createdAt TIMESTAMP NOT NULL, updatedAt TIMESTAMP NOT NULL)`,
        )
        .run();
    }
    const workers = Array.from({ length: 6 }, (_, i) => new D1Store({ id: `${i}`, binding, tablePrefix: prefix }));
    await Promise.all(workers.map(worker => worker.init()));

    const memory = (await workers[0]!.getStore('memory'))!;
    const thread = await memory.saveThread({ thread: createSampleThread() as StorageThreadType });
    await memory.setSignalRun({ threadId: thread.id, runId: 'run' });
    expect(await memory.getSignalRun({ threadId: thread.id })).toBe('run');
  });
});

describe('writes from two Workers', () => {
  it('keeps every metadata key and working memory entry', async () => {
    const memory = (await store.getStore('memory'))!;
    const other = (await peer.getStore('memory'))!;
    const thread = await memory.saveThread({ thread: createSampleThread() as StorageThreadType });
    const resourceId = `resource-${randomUUID()}`;
    const keys = Array.from({ length: 20 }, (_, i) => `key${i}`);

    await Promise.all(
      keys.flatMap((key, i) => {
        const target = i % 2 ? memory : other;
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
    const resource = await memory.getResourceById({ resourceId });
    // Working memory is text, also when it holds a JSON document.
    expect(JSON.parse(resource!.workingMemory!)).toEqual(expected);
  });

  it.each(['a stored', 'a new'])('keeps the metadata of %s resource when only working memory is saved', async kind => {
    const memory = (await store.getStore('memory'))!;
    const resourceId = randomUUID();
    if (kind === 'a stored') await memory.updateResource({ resourceId, metadata: { plan: 'free' } });

    // Another Worker changes the metadata between the read and the write of the save.
    let landed = false;
    const watched = {
      prepare: (sql: string) => ({
        bind: (...params: unknown[]) => {
          const statement = binding.prepare(sql).bind(...params);
          return {
            all: async () => {
              if (!landed && /^\s*(INSERT|UPDATE)/.test(sql)) {
                landed = true;
                await memory.updateResource({ resourceId, metadata: { plan: 'pro' } });
              }
              return statement.all();
            },
            first: () => statement.first(),
          };
        },
      }),
    };
    const writer = new D1Store({ id: 'writer', binding: watched as never, tablePrefix, disableInit: true });
    await (await writer.getStore('memory'))!.updateResource({ resourceId, workingMemory: 'notes' });

    expect(landed).toBe(true);
    expect(await memory.getResourceById({ resourceId })).toMatchObject({
      workingMemory: 'notes',
      metadata: { plan: 'pro' },
    });
  });

  it('keeps every foreach result that finishes at the same time', async () => {
    const workflows = (await store.getStore('workflows'))!;
    const other = (await peer.getStore('workflows'))!;
    const run = { workflowName: 'foreach', runId: randomUUID() };
    await workflows.persistWorkflowSnapshot({ ...run, snapshot: snapshotOf(run.runId) });

    const count = 20;
    await Promise.all(
      Array.from({ length: count }, (_, i) => {
        const output = Array.from({ length: count }, (_, j) => (i === j ? { status: 'success', output: j } : null));
        return (i % 2 ? workflows : other).updateWorkflowResults({
          ...run,
          stepId: 'each',
          result: { status: 'success', output, payload: [], startedAt: 0, endedAt: 1 } as any,
          requestContext: {},
        });
      }),
    );

    const stored = await workflows.loadWorkflowSnapshot(run);
    expect((stored!.context.each as any).output.filter(Boolean)).toHaveLength(count);
  });

  it('saves none of the messages when another Worker takes the run over during the save', async () => {
    const memory = (await store.getStore('memory'))!;
    const thread = await memory.saveThread({ thread: createSampleThread() as StorageThreadType });
    const fence = { runId: randomUUID(), generation: 1, ownerId: 'first' };
    await memory.raiseRunFence(fence);
    const messages = Array.from({ length: 3 }, () => ({
      id: randomUUID(),
      threadId: thread.id,
      resourceId: thread.resourceId,
      role: 'user' as const,
      createdAt: new Date(),
      content: { format: 2 as const, parts: [{ type: 'text' as const, text: 'hi' }] },
    }));

    // Takes the run over right before the last request that inserts messages, however many requests a save makes.
    let inserts = 0;
    const takeOver = async (inserted: number) => {
      inserts += inserted;
      if (inserts === messages.length) await memory.raiseRunFence({ ...fence, generation: 2, ownerId: 'second' });
    };
    const sqlOf = new WeakMap<object, string>();
    const insertsIn = (statement: object) => Number(sqlOf.get(statement)?.startsWith('INSERT') ?? false);
    const watched = {
      prepare: (sql: string) => ({
        bind: (...params: unknown[]) => {
          const statement = binding.prepare(sql).bind(...params);
          const watchedStatement = {
            statement,
            all: async () => {
              await takeOver(insertsIn(watchedStatement));
              return statement.all();
            },
            first: () => statement.first(),
          };
          sqlOf.set(watchedStatement, sql);
          return watchedStatement;
        },
        all: () => binding.prepare(sql).all(),
      }),
      batch: async (statements: { statement: never }[]) => {
        await takeOver(statements.reduce((count, statement) => count + insertsIn(statement), 0));
        return binding.batch(statements.map(({ statement }) => statement));
      },
    };
    const writer = new D1Store({ id: 'writer', binding: watched as never, tablePrefix, disableInit: true });

    await expect((await writer.getStore('memory'))!.saveMessages({ messages, fence })).rejects.toMatchObject({
      id: RUN_FENCE_CONFLICT_ERROR_ID,
    });
    expect((await memory.listMessages({ threadId: thread.id })).messages).toEqual([]);
  });
});

it('loads and runs a dynamic workflow in a Mastra instance started later', async () => {
  const start = async (storage: D1Store) => {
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

  const later = await start(peer);
  const run = await later.getWorkflow('dynamic').createRun();
  expect(await run.start({ inputData: { value: 21 } })).toMatchObject({ status: 'success', result: { doubled: 42 } });
});

describe('canceling a suspended run', () => {
  it.each([
    ['default', 1],
    ['default', 2],
    ['evented', 1],
    ['evented', 2],
  ] as const)('stores the canceled status on the %s engine, storage v%i', async (engine, storageVersion) => {
    const id = `cancel-${engine}-${storageVersion}`;
    const { createStep, createWorkflow } = engine === 'evented' ? evented : workflowsApi;
    const wait = createStep({
      id: 'wait',
      inputSchema: z.any(),
      outputSchema: z.any(),
      execute: async ({ suspend }: any) => suspend({}),
    });
    const workflow = createWorkflow({ id, inputSchema: z.any(), outputSchema: z.any(), options: { storageVersion } })
      .then(wait as any)
      .commit();
    const mastra = new Mastra({ logger: false, storage: store, workflows: { [id]: workflow as any } });
    await mastra.startWorkers();
    onTestFinished(() => mastra.stopWorkers());

    const run = await workflow.createRun();
    expect((await run.start({ inputData: {} })).status).toBe('suspended');
    await (await workflow.createRun({ runId: run.runId })).cancel();

    const workflows = (await peer.getStore('workflows'))!;
    expect(await workflows.loadWorkflowRunStatus({ workflowName: id, runId: run.runId })).toBe('canceled');
    expect((await workflows.loadWorkflowRunHeader({ workflowName: id, runId: run.runId })) !== null).toBe(
      storageVersion === 2,
    );
  });
});

describe('storage v2 state that builds on another run', () => {
  const header = (runId: string) => {
    const { context: _context, value: _value, ...rest } = snapshotOf(runId);
    return rest;
  };

  // A run builds on its parent, which builds on its own parent. D1 reads one run of that chain per request.
  it.each([1, 2])('is not lost when a run it builds on is deleted before read %i', async deleteBefore => {
    const workflows = (await store.getStore('workflows'))!;
    const workflowName = 'chain';
    const [root, parent, child] = [randomUUID(), randomUUID(), randomUUID()] as const;
    const state = { answer: 42 };
    const written = await workflows.writeWorkflowRunCheckpoint({
      workflowName,
      runId: root,
      header: header(root),
      steps: {},
      state,
    });
    let base = { workflowName, runId: root, seq: written!.lastSeq };
    for (const runId of [parent, child]) {
      const next = await workflows.writeWorkflowRunCheckpoint({
        workflowName,
        runId,
        header: header(runId),
        steps: {},
        stateBase: base,
      });
      base = { workflowName, runId, seq: next!.lastSeq };
    }

    let reads = 0;
    const watched = {
      prepare: (sql: string) => binding.prepare(sql),
      batch: async (statements: never[]) => {
        if (reads++ === deleteBefore) {
          await workflows.deleteWorkflowRunById({ workflowName, runId: deleteBefore === 1 ? parent : root });
        }
        return binding.batch(statements);
      },
    };
    const reader = new D1Store({ id: 'reader', binding: watched as never, tablePrefix, disableInit: true });

    const run = { workflowName, runId: child };
    expect(await (await reader.getStore('workflows'))!.loadWorkflowRunState(run)).toEqual(state);
    await workflows.deleteWorkflowRunById({ workflowName, runId: parent });
    await workflows.deleteWorkflowRunById({ workflowName, runId: root });
    expect(await workflows.loadWorkflowRunState(run)).toEqual(state);
  });
});

/** A binding that runs `before` once, right before the first batch that writes with SQL matching `pattern`. */
function interruptedBefore(pattern: RegExp, before: () => Promise<unknown>) {
  const interrupt = vi.fn(before);
  return {
    interrupt,
    binding: {
      prepare: (sql: string) => ({ bind: (...params: unknown[]) => ({ sql, params }) }),
      batch: async (statements: { sql: string; params: unknown[] }[]) => {
        if (!interrupt.mock.calls.length && statements.some(({ sql }) => pattern.test(sql))) await interrupt();
        return binding.batch(statements.map(({ sql, params }) => binding.prepare(sql).bind(...params)));
      },
    } as never,
  };
}

describe('a write that lands between the read and the batch of another', () => {
  it('makes a run refuse to build on state that a cleanup dropped', async () => {
    const workflows = (await store.getStore('workflows'))!;
    const parent = { workflowName: 'cleanup', runId: randomUUID() };
    const child = { workflowName: 'cleanup', runId: randomUUID() };
    const headerOf = ({ runId }: { runId: string }) => {
      const { context: _context, value: _value, ...header } = snapshotOf(runId);
      return header;
    };
    const old = await workflows.writeWorkflowRunCheckpoint({
      ...parent,
      header: headerOf(parent),
      steps: {},
      state: { version: 1 },
    });
    const latest = await workflows.appendWorkflowRunEntries({
      ...parent,
      header: headerOf(parent),
      steps: {},
      state: { version: 2 },
      startStateSeq: old!.lastSeq + 1,
    });

    const cleanup = () => workflows.dropUnusedStateEntries({ ...parent, expectedLastSeq: latest!.lastSeq });
    const { binding: interrupted, interrupt } = interruptedBefore(/^\s*UPDATE .*stateShared = 1/, cleanup);
    const writer = new D1Store({ id: 'cleanup', binding: interrupted, tablePrefix, disableInit: true });
    const build = (await writer.getStore('workflows'))!.writeWorkflowRunCheckpoint({
      ...child,
      header: headerOf(child),
      steps: {},
      stateBase: { ...parent, seq: old!.lastSeq },
    });

    await expect(build).rejects.toThrow();
    expect(interrupt).toHaveBeenCalledOnce();
    expect(await workflows.loadWorkflowRunHeader(child)).toBeNull();
  });

  it('clones no message that was replaced by one outside the date filter', async () => {
    const memory = (await store.getStore('memory'))!;
    const thread = await memory.saveThread({ thread: createSampleThread() as StorageThreadType });
    const message = {
      id: randomUUID(),
      threadId: thread.id,
      resourceId: thread.resourceId,
      role: 'user' as const,
      createdAt: new Date('2026-01-01'),
      content: { format: 2 as const, parts: [{ type: 'text' as const, text: 'hi' }] },
    };
    await memory.saveMessages({ messages: [message] });

    const replace = async () => {
      await memory.deleteMessages([message.id]);
      await memory.saveMessages({ messages: [{ ...message, createdAt: new Date('2026-03-01') }] });
    };
    const { binding: interrupted, interrupt } = interruptedBefore(/^\s*INSERT INTO .*_messages/, replace);
    const writer = new D1Store({ id: 'clone', binding: interrupted, tablePrefix, disableInit: true });
    const { messageIdMap } = await (await writer.getStore('memory'))!.copyThread({
      sourceThreadId: thread.id,
      options: { messageFilter: { endDate: new Date('2026-02-01') } },
    });

    expect(interrupt).toHaveBeenCalledOnce();
    expect(messageIdMap).toEqual({});
  });

  it('returns the title that is stored when only the metadata is updated', async () => {
    const memory = (await store.getStore('memory'))!;
    const thread = await memory.saveThread({ thread: createSampleThread() as StorageThreadType });
    const rename = () => memory.updateThread({ id: thread.id, title: 'renamed' });
    const { binding: interrupted, interrupt } = interruptedBefore(/^\s*UPDATE .*_threads/, rename);
    const writer = new D1Store({ id: 'title', binding: interrupted, tablePrefix, disableInit: true });

    const updated = await (await writer.getStore('memory'))!.updateThread({ id: thread.id, metadata: { seen: true } });
    expect(interrupt).toHaveBeenCalledOnce();
    expect(updated).toMatchObject({ title: 'renamed', metadata: { seen: true } });
    expect(await memory.getThreadById({ threadId: thread.id })).toMatchObject({ title: 'renamed' });
  });
});

describe('guarded v1 writes', () => {
  it('leaves a run alone when it is not the one the caller read', async () => {
    const workflows = (await store.getStore('workflows'))!;
    const run = { workflowName: 'guards', runId: randomUUID() };
    const snapshot = snapshotOf(run.runId);

    expect(await workflows.persistWorkflowSnapshot({ ...run, snapshot, requireStoredRun: true })).toBe(false);
    expect(await workflows.loadWorkflowSnapshot(run)).toBeNull();

    const resumed = { ...snapshot, appliedTriggerEventIds: ['resume-1'] };
    await workflows.persistWorkflowSnapshot({ ...run, snapshot: resumed });
    const stale = { ...snapshot, status: 'failed' as const };
    expect(await workflows.persistWorkflowSnapshot({ ...run, snapshot: stale, expectedLastTriggerEventId: null })).toBe(
      false,
    );
    await workflows.deleteWorkflowRunById({ ...run, expectedStatus: 'success' });
    expect(await workflows.loadWorkflowRunStatus(run)).toBe('running');

    expect(
      await workflows.persistWorkflowSnapshot({ ...run, snapshot: stale, expectedLastTriggerEventId: 'resume-1' }),
    ).toBe(true);
    await workflows.deleteWorkflowRunById({ ...run, expectedStatus: 'failed' });
    expect(await workflows.loadWorkflowSnapshot(run)).toBeNull();
  });
});

describe('thread ownership', () => {
  it('refuses to save a thread of another resource, and moves it with its messages', async () => {
    const memory = (await store.getStore('memory'))!;
    const thread = await memory.saveThread({ thread: createSampleThread() as StorageThreadType });
    await memory.saveMessages({
      messages: [
        {
          id: randomUUID(),
          threadId: thread.id,
          resourceId: thread.resourceId,
          role: 'user',
          createdAt: new Date(),
          content: { format: 2, parts: [{ type: 'text', text: 'hi' }] },
        },
      ],
    });

    await expect(memory.saveThread({ thread: { ...thread, resourceId: 'someone-else' } })).rejects.toMatchObject({
      id: expect.stringContaining('RESOURCE_ID_MISMATCH'),
    });
    expect((await memory.getThreadById({ threadId: thread.id }))?.resourceId).toBe(thread.resourceId);

    await memory.updateThreadResourceId({ threadId: thread.id, resourceId: 'new-owner' });
    const { messages } = await memory.listMessages({ threadId: thread.id });
    expect(messages.map(message => message.resourceId)).toEqual(['new-owner']);
    expect((await memory.getThreadById({ threadId: thread.id }))?.resourceId).toBe('new-owner');
  });
});

describe('without the Workers binding', () => {
  it('leaves the durable features off and keeps saving threads and runs', async () => {
    const client: D1Client = {
      query: async ({ sql, params }) => ({
        result: [
          await binding
            .prepare(sql)
            .bind(...params)
            .all(),
        ] as any,
      }),
    };
    const rest = new D1Store({ id: 'rest', client, tablePrefix: 'rest_' });
    await rest.init();
    const memory = (await rest.getStore('memory'))!;
    const workflows = (await rest.getStore('workflows'))!;

    expect(memory.supportsPendingSignals).toBe(false);
    expect(memory.supportsAtomicWorkingMemoryMerge).toBe(false);
    expect(memory.tryAdmitSignalRun).toBeUndefined();
    expect(workflows.supportsConcurrentUpdates()).toBe(false);
    expect(workflows.supportsWorkflowStepGuards()).toBe(false);
    expect(workflows.supportsRunJournal()).toBe(false);
    expect(workflows.supportsAppendHeaderPatch()).toBe(false);

    const thread = await memory.saveThread({ thread: createSampleThread() as StorageThreadType });
    await memory.updateThreadMetadata({ id: thread.id, update: () => ({ seen: true }) });
    expect((await memory.getThreadById({ threadId: thread.id }))?.metadata).toMatchObject({ seen: true });

    const run = { workflowName: 'rest', runId: randomUUID() };
    await workflows.persistWorkflowSnapshot({ ...run, snapshot: snapshotOf(run.runId) });
    expect((await workflows.listWorkflowRuns({ workflowName: 'rest' })).runs.map(({ runId }) => runId)).toEqual([
      run.runId,
    ]);
    expect((await workflows.getWorkflowRunById(run))?.snapshot).toMatchObject({ status: 'running' });
    await workflows.deleteWorkflowRunById(run);
    expect(await workflows.loadWorkflowSnapshot(run)).toBeNull();

    const definitions = (await rest.getStore('workflowDefinitions'))!;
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
