/**
 * AIMock Scenario: state processors share one thread read and one thread write per model step
 *
 * An agent with several state processors (knowledge scopes, environment, sessions, phase, work
 * item) used to read the thread once per processor and rewrite it once per changed signal before
 * every model request. From four state processors on, the step reads the thread once, publishes
 * each signal as before, and stores all changed tracking in one merged write before the request
 * goes out. These cases check what is stored, what the model receives, and how many thread reads
 * and writes a step costs, on every engine.
 */

import { expect, it } from 'vitest';
import { z } from 'zod/v4';
import type { CreatedAgentSignal } from '../../../../agent/signals';
import type { ApplyStateSignalResult } from '../../../../agent/state-signals';
import { MockMemory } from '../../../../memory/mock';
import type { StorageThreadType } from '../../../../memory/types';
import type { ComputeStateSignalArgs, InputProcessor, ProcessorStateSignalTracking } from '../../../../processors';
import { InMemoryStore } from '../../../../storage';
import { InMemoryDB } from '../../../../storage/domains/inmemory-db';
import { InMemoryMemory } from '../../../../storage/domains/memory/inmemory';
import { createTool } from '../../../../tools';
import { describeForAllEngines, runLoopScenario, useLoopScenarioAimock } from '../aimock-scenario';

const RESOURCE_ID = 'state-batch-user';
const FIVE_LANES = ['knowledge', 'environment', 'sessions', 'phase', 'work-item'];

const REMOTE_CREATED_AT = new Date('2026-06-01T00:00:00Z');
const STORE_DOWN = 'thread store unavailable';
const SESSIONS_DOWN = 'sessions backend unavailable';

type ThreadOp = 'read' | 'write' | `step:${number}` | 'request';

/**
 * Real in-memory thread storage that logs thread reads and writes, plus markers for the start of
 * each step and for each model request, so a test can count the I/O of one step.
 */
class CountingThreadStorage extends InMemoryMemory {
  readonly log: ThreadOp[] = [];
  /** Makes every `updateThreadMetadata` reject, as a store that lost its connection would. */
  failMetadataUpdates = false;
  #insideMetadataUpdate = 0;

  mark(op: ThreadOp) {
    // aimock may evaluate a fixture predicate more than once for one request.
    if (op === 'request' && this.log.at(-1) === 'request') return;
    this.log.push(op);
  }

  /** Thread reads and writes between the start of `step` and the model request that follows it. */
  opsForStep(step: number) {
    const start = this.log.indexOf(`step:${step}`);
    if (start < 0) throw new Error(`step ${step} never started`);
    const end = this.log.indexOf('request', start);
    const ops = this.log.slice(start + 1, end < 0 ? undefined : end);
    return { reads: ops.filter(op => op === 'read').length, writes: ops.filter(op => op === 'write').length };
  }

  override async getThreadById(args: Parameters<InMemoryMemory['getThreadById']>[0]) {
    if (!this.#insideMetadataUpdate) this.mark('read');
    return super.getThreadById(args);
  }

  override async saveThread(args: Parameters<InMemoryMemory['saveThread']>[0]) {
    this.mark('write');
    return super.saveThread(args);
  }

  override async updateThread(args: Parameters<InMemoryMemory['updateThread']>[0]) {
    if (!this.#insideMetadataUpdate) this.mark('write');
    return super.updateThread(args);
  }

  // One write: its inner read and update are the store's own business.
  override async updateThreadMetadata(args: Parameters<InMemoryMemory['updateThreadMetadata']>[0]) {
    this.mark('write');
    if (this.failMetadataUpdates) throw new Error(STORE_DOWN);
    this.#insideMetadataUpdate++;
    try {
      return await super.updateThreadMetadata(args);
    } finally {
      this.#insideMetadataUpdate--;
    }
  }
}

/**
 * A memory that keeps its threads outside any storage, as `PlatformMemory` keeps them behind an
 * HTTP API. Without `injectedStorage`, `storage` throws as `MastraMemory.storage` does for a memory
 * without storage. With it, `storage` returns that store, as when Mastra injects its own storage.
 * Messages go to a private store either way.
 */
class RemoteThreadsMemory extends MockMemory {
  readonly remoteThreads = new Map<string, StorageThreadType>();
  injectedStorage?: InMemoryStore;
  readonly #messages: InMemoryStore;

  constructor({ injectedStorage }: { injectedStorage?: InMemoryStore } = {}) {
    const messages = new InMemoryStore();
    super({ storage: messages });
    this.#messages = messages;
    this.injectedStorage = injectedStorage;
  }

  override get storage(): InMemoryStore {
    if (this.injectedStorage) return this.injectedStorage;
    throw new Error('Memory requires a storage provider to function.');
  }

  // Like PlatformMemory, history and the other memory processors run behind the API, not on `storage`.
  override async getInputProcessors() {
    return [];
  }

  override async getOutputProcessors() {
    return [];
  }

  protected override async getMemoryStore() {
    return (await this.#messages.getStore('memory'))!;
  }

  override async getThreadById({ threadId }: { threadId: string }) {
    const thread = this.remoteThreads.get(threadId);
    return thread ? { ...thread, metadata: thread.metadata ? { ...thread.metadata } : thread.metadata } : null;
  }

  override async saveThread({ thread }: { thread: StorageThreadType }) {
    this.remoteThreads.set(thread.id, thread);
    return thread;
  }

  // Like PlatformMemory: the default read and whole-thread save, not MockMemory's storage update.
  override updateThreadMetadata(args: Parameters<MockMemory['updateThreadMetadata']>[0]) {
    // MastraMemory's default, which MockMemory overrides.
    return Object.getPrototypeOf(MockMemory.prototype).updateThreadMetadata.call(this, args);
  }

  override async updateThread({
    id,
    title,
    metadata,
  }: {
    id: string;
    title?: string;
    metadata?: Record<string, unknown>;
  }) {
    const thread = this.remoteThreads.get(id);
    if (!thread) throw new Error(`Thread ${id} not found`);
    const updated = { ...thread, title: title ?? thread.title, metadata: { ...thread.metadata, ...metadata } };
    this.remoteThreads.set(id, updated);
    return updated;
  }
}

function createStorage() {
  const threadStore = new CountingThreadStorage({ db: new InMemoryDB() });
  const storage = new InMemoryStore();
  storage.stores.memory = threadStore;
  return { storage, threadStore };
}

async function createThread(memory: MockMemory, threadId: string) {
  await memory.saveThread({
    thread: {
      id: threadId,
      title: 'State thread',
      resourceId: RESOURCE_ID,
      metadata: {},
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  });
}

function stateSignalsOf(thread: StorageThreadType | null | undefined) {
  return ((thread?.metadata?.mastra as any)?.stateSignals ?? {}) as Record<string, ProcessorStateSignalTracking>;
}

/** Marks the start of each step in the store's log. Listed first, so it runs before any state processor. */
function stepMarker(threadStore: CountingThreadStorage): InputProcessor {
  return {
    id: 'step-marker',
    processInputStep: ({ stepNumber }) => {
      threadStore.mark(`step:${stepNumber}`);
    },
  };
}

/** A state processor whose state is `v1` unless `compute` says otherwise. */
function stateProcessor(
  id: string,
  compute: InputProcessor['computeStateSignal'] = () => ({ cacheKey: `${id}:v1`, contents: `${id} state v1` }),
): InputProcessor {
  return { id, computeStateSignal: compute } as InputProcessor;
}

function isSkipped(result: CreatedAgentSignal | ApplyStateSignalResult): result is ApplyStateSignalResult {
  return 'skipped' in result && result.skipped === true;
}

const noop = createTool({
  id: 'noop',
  description: 'Does nothing',
  inputSchema: z.object({}),
  execute: async () => ({ ok: true }),
});

type Llm = ReturnType<ReturnType<typeof useLoopScenarioAimock>>;

/** The message of the error a run failed with, on every engine. */
function failureOf(result: Awaited<ReturnType<typeof runLoopScenario>>): string {
  const error = result.streamError ?? (result.output as { error?: unknown }).error;
  return error instanceof Error ? error.message : String(error);
}

/** Step 0 calls `noop`, step 1 answers. Each request also marks the end of its step's window. */
function twoStepFixtures(threadStore: CountingThreadStorage) {
  return (llm: Llm) => {
    llm.on(
      {
        endpoint: 'chat',
        predicate: req => {
          threadStore.mark('request');
          return !JSON.stringify(req).includes('call_noop');
        },
      },
      { toolCalls: [{ id: 'call_noop', name: 'noop', arguments: {} }] },
    );
    llm.on(
      {
        endpoint: 'chat',
        predicate: () => {
          threadStore.mark('request');
          return true;
        },
      },
      { content: 'done' },
    );
  };
}

describeForAllEngines('AIMock loop scenario: state signal tracking is written once per step', engine => {
  const getMock = useLoopScenarioAimock();

  async function run({
    threadId,
    memory,
    threadStore,
    processors,
    expectStreamError,
  }: {
    threadId: string;
    memory: MockMemory;
    threadStore: CountingThreadStorage;
    processors: InputProcessor[];
    expectStreamError?: boolean;
  }) {
    return runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'Start the work',
      memory,
      threadId,
      resourceId: RESOURCE_ID,
      tools: { noop },
      maxSteps: 3,
      inputProcessors: [stepMarker(threadStore), ...processors],
      fixtures: twoStepFixtures(threadStore),
      expectStreamError,
    });
  }

  it('five changed state processors cost one thread read and one write, and the model sees all five signals in order', async () => {
    const { storage, threadStore } = createStorage();
    const memory = new MockMemory({ storage });
    const threadId = `state-batch-five-${engine}`;
    await createThread(memory, threadId);

    const { requests } = await run({
      threadId,
      memory,
      threadStore,
      processors: FIVE_LANES.map(id => stateProcessor(id)),
    });

    // Unbatched this was 5 reads and 5 writes, then 5 reads on the unchanged step.
    expect(threadStore.opsForStep(0)).toEqual({ reads: 1, writes: 1 });
    expect(threadStore.opsForStep(1)).toEqual({ reads: 1, writes: 0 });

    const stored = stateSignalsOf(await threadStore.getThreadById({ threadId }));
    expect(Object.keys(stored).sort()).toEqual([...FIVE_LANES].sort());
    for (const id of FIVE_LANES) {
      expect(stored[id]).toMatchObject({ currentCacheKey: `${id}:v1`, version: 1 });
    }

    const firstRequest = JSON.stringify(requests[0]?.body?.messages ?? []);
    const positions = FIVE_LANES.map(id => firstRequest.indexOf(`${id} state v1`));
    expect(positions.every(position => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it.each([1, 3])(
    'with %i state processor(s) each changed signal is still saved on its own, as before',
    async count => {
      const { storage, threadStore } = createStorage();
      const memory = new MockMemory({ storage });
      const threadId = `state-batch-below-${count}-${engine}`;
      await createThread(memory, threadId);

      await run({
        threadId,
        memory,
        threadStore,
        processors: FIVE_LANES.slice(0, count).map(id => stateProcessor(id)),
      });

      expect(threadStore.opsForStep(0)).toEqual({ reads: count, writes: count });
      expect(threadStore.opsForStep(1)).toEqual({ reads: count, writes: 0 });
      expect(Object.keys(stateSignalsOf(await threadStore.getThreadById({ threadId }))).sort()).toEqual(
        FIVE_LANES.slice(0, count).sort(),
      );
    },
  );

  it('a processor that sends several signals in one step sees its own pending tracking', async () => {
    const { storage, threadStore } = createStorage();
    const memory = new MockMemory({ storage });
    const threadId = `state-batch-send-twice-${engine}`;
    await createThread(memory, threadId);

    const sent: Array<CreatedAgentSignal | ApplyStateSignalResult> = [];
    const trackingSeen: Array<ProcessorStateSignalTracking | undefined> = [];
    const phase = stateProcessor('phase', async ({ stepNumber, sendStateSignal, tracking }) => {
      trackingSeen[stepNumber] = tracking;
      if (stepNumber !== 0) return undefined;
      sent.push(await sendStateSignal!({ cacheKey: 'phase:plan', contents: 'phase plan' }));
      // Same state again: the tracking stored by the first send makes this a no-op.
      sent.push(await sendStateSignal!({ cacheKey: 'phase:plan', contents: 'phase plan' }));
      sent.push(await sendStateSignal!({ cacheKey: 'phase:build', contents: 'phase build' }));
      return undefined;
    });

    await run({
      threadId,
      memory,
      threadStore,
      processors: [...FIVE_LANES.filter(id => id !== 'phase').map(id => stateProcessor(id)), phase],
    });

    expect(sent).toHaveLength(3);
    expect(isSkipped(sent[0]!)).toBe(false);
    expect(sent[1]).toMatchObject({ skipped: true, reason: 'unchanged' });
    expect(isSkipped(sent[2]!)).toBe(false);
    expect((sent[2] as CreatedAgentSignal).metadata).toMatchObject({ state: { cacheKey: 'phase:build', version: 2 } });

    expect(threadStore.opsForStep(0)).toEqual({ reads: 1, writes: 1 });
    // The next step reads what the first one stored.
    expect(trackingSeen[1]).toMatchObject({ currentCacheKey: 'phase:build', version: 2 });
    expect(stateSignalsOf(await threadStore.getThreadById({ threadId })).phase).toMatchObject({
      currentCacheKey: 'phase:build',
      version: 2,
    });
  });

  it('a tripwire in the third of five state processors still stores the tracking of the first two', async () => {
    const { storage, threadStore } = createStorage();
    const memory = new MockMemory({ storage });
    const threadId = `state-batch-tripwire-${engine}`;
    await createThread(memory, threadId);

    const processors = FIVE_LANES.map((id, index) =>
      index === 2 ? stateProcessor(id, ({ abort }) => abort('Blocked by policy')) : stateProcessor(id),
    );
    const { requests } = await run({ threadId, memory, threadStore, processors, expectStreamError: true });

    expect(requests).toHaveLength(0);
    const stored = stateSignalsOf(await threadStore.getThreadById({ threadId }));
    expect(Object.keys(stored).sort()).toEqual(['environment', 'knowledge']);
  });

  it('a state processor that throws still leaves the tracking of the processors before it stored', async () => {
    const { storage, threadStore } = createStorage();
    const memory = new MockMemory({ storage });
    const threadId = `state-batch-throw-${engine}`;
    await createThread(memory, threadId);

    const processors = FIVE_LANES.map((id, index) =>
      index === 2
        ? stateProcessor(id, () => {
            throw new Error(SESSIONS_DOWN);
          })
        : stateProcessor(id),
    );
    const { requests } = await run({ threadId, memory, threadStore, processors, expectStreamError: true });

    expect(requests).toHaveLength(0);
    const stored = stateSignalsOf(await threadStore.getThreadById({ threadId }));
    expect(Object.keys(stored).sort()).toEqual(['environment', 'knowledge']);
  });

  it('thread metadata another writer saves during the step survives the tracking write', async () => {
    const { storage, threadStore } = createStorage();
    const memory = new MockMemory({ storage });
    const threadId = `state-batch-other-writer-${engine}`;
    await createThread(memory, threadId);

    const processors = FIVE_LANES.map((id, index) =>
      index === 1
        ? stateProcessor(id, async ({ stepNumber }) => {
            // Another process updates the thread after this step read it.
            if (stepNumber === 0)
              await threadStore.updateThreadMetadata({
                id: threadId,
                update: latest => {
                  const mastra = (latest.metadata?.mastra ?? {}) as Record<string, any>;
                  return {
                    external: 'kept',
                    mastra: {
                      ...mastra,
                      stateSignals: { ...mastra.stateSignals, 'remote-lane': { currentCacheKey: 'remote:v1' } },
                    },
                  };
                },
              });
            return { cacheKey: `${id}:v1`, contents: `${id} state v1` };
          })
        : stateProcessor(id),
    );
    await run({ threadId, memory, threadStore, processors });

    const thread = await threadStore.getThreadById({ threadId });
    expect(thread?.metadata?.external).toBe('kept');
    expect(Object.keys(stateSignalsOf(thread)).sort()).toEqual([...FIVE_LANES, 'remote-lane'].sort());
  });

  it('a memory without storage that keeps its threads behind an API gets the tracking through its saveThread', async () => {
    const { threadStore } = createStorage();
    const memory = new RemoteThreadsMemory();
    const threadId = `state-batch-remote-${engine}`;
    await createThread(memory, threadId);

    await run({ threadId, memory, threadStore, processors: FIVE_LANES.map(id => stateProcessor(id)) });

    expect(Object.keys(stateSignalsOf(memory.remoteThreads.get(threadId))).sort()).toEqual([...FIVE_LANES].sort());
  });

  // The second case is the Factory review's probe: a copy that kept the remote thread's creation time.
  it.each([
    ['an older creation time', new Date('2026-01-01T00:00:00Z')],
    ['the same creation time', REMOTE_CREATED_AT],
  ])(
    'with Mastra storage injected, a local row under the same thread id with %s is left alone',
    async (label, localCreatedAt) => {
      const { storage, threadStore } = createStorage();
      const threadId = `state-batch-collision-${label.split(' ')[1]}-${engine}`;
      // A row this app kept from before it moved the thread to the platform memory: same id and resource.
      await threadStore.saveThread({
        thread: {
          id: threadId,
          title: 'Local thread',
          resourceId: RESOURCE_ID,
          metadata: { local: 'row' },
          createdAt: localCreatedAt,
          updatedAt: localCreatedAt,
        },
      });
      const memory = new RemoteThreadsMemory({ injectedStorage: storage });
      await memory.saveThread({
        thread: {
          id: threadId,
          title: 'State thread',
          resourceId: RESOURCE_ID,
          metadata: {},
          createdAt: REMOTE_CREATED_AT,
          updatedAt: REMOTE_CREATED_AT,
        },
      });

      const processors = FIVE_LANES.map((id, index) =>
        index === 1
          ? stateProcessor(id, ({ stepNumber }) => {
              // The platform thread changes after this step read it.
              const remote = memory.remoteThreads.get(threadId)!;
              if (stepNumber === 0) {
                memory.remoteThreads.set(threadId, { ...remote, metadata: { ...remote.metadata, external: 'kept' } });
              }
              return { cacheKey: `${id}:v1`, contents: `${id} state v1` };
            })
          : stateProcessor(id),
      );
      await run({ threadId, memory, threadStore, processors });

      const remote = memory.remoteThreads.get(threadId);
      expect(Object.keys(stateSignalsOf(remote)).sort()).toEqual([...FIVE_LANES].sort());
      expect(remote?.metadata?.external).toBe('kept');
      expect((await threadStore.getThreadById({ threadId }))?.metadata).toEqual({ local: 'row' });
    },
  );

  it('when the tracking write fails after a processor threw, the run fails with the processor error', async () => {
    const { storage, threadStore } = createStorage();
    const memory = new MockMemory({ storage });
    const threadId = `state-batch-flush-fails-after-throw-${engine}`;
    await createThread(memory, threadId);
    threadStore.failMetadataUpdates = true;

    const processors = FIVE_LANES.map((id, index) =>
      index === 2
        ? stateProcessor(id, () => {
            throw new Error(SESSIONS_DOWN);
          })
        : stateProcessor(id),
    );
    const result = await run({ threadId, memory, threadStore, processors, expectStreamError: true });

    expect(result.requests).toHaveLength(0);
    expect(failureOf(result)).toContain(SESSIONS_DOWN);
    expect(failureOf(result)).not.toContain(STORE_DOWN);
  });

  it('when the tracking write fails after every processor ran, the run fails and no model request is sent', async () => {
    const { storage, threadStore } = createStorage();
    const memory = new MockMemory({ storage });
    const threadId = `state-batch-flush-fails-${engine}`;
    await createThread(memory, threadId);
    threadStore.failMetadataUpdates = true;

    const result = await run({
      threadId,
      memory,
      threadStore,
      processors: FIVE_LANES.map(id => stateProcessor(id)),
      expectStreamError: true,
    });

    expect(result.requests).toHaveLength(0);
    expect(failureOf(result)).toContain(STORE_DOWN);
  });

  it('a thread deleted from storage before the step reads it is saved again with the tracking', async () => {
    const { storage, threadStore } = createStorage();
    const memory = new MockMemory({ storage });
    const threadId = `state-batch-deleted-${engine}`;
    await createThread(memory, threadId);

    const deleteThreadOnce: InputProcessor = {
      id: 'delete-thread',
      processInputStep: async ({ stepNumber }) => {
        if (stepNumber === 0) await threadStore.deleteThread({ threadId });
      },
    };
    await run({
      threadId,
      memory,
      threadStore,
      processors: [deleteThreadOnce, ...FIVE_LANES.map(id => stateProcessor(id))],
    });

    const thread = await threadStore.getThreadById({ threadId });
    expect(thread?.resourceId).toBe(RESOURCE_ID);
    expect(Object.keys(stateSignalsOf(thread)).sort()).toEqual([...FIVE_LANES].sort());
  });

  it('a signal sent after its step ended is stored right away', async () => {
    const { storage, threadStore } = createStorage();
    const memory = new MockMemory({ storage });
    const threadId = `state-batch-late-${engine}`;
    await createThread(memory, threadId);

    // Keeps the step's sendStateSignal for background work, the way asynchronous progress is reported.
    let keptSend: ComputeStateSignalArgs['sendStateSignal'];
    const keeper = stateProcessor('late-lane', ({ stepNumber, sendStateSignal }) => {
      if (stepNumber === 0) keptSend = sendStateSignal;
      return undefined;
    });
    let storedDuringTool: Record<string, ProcessorStateSignalTracking> = {};
    const report = createTool({
      id: 'noop',
      description: 'Reports progress from background work',
      inputSchema: z.object({}),
      execute: async () => {
        await keptSend!({ cacheKey: 'late:v1', contents: 'late progress' });
        storedDuringTool = stateSignalsOf(await threadStore.getThreadById({ threadId }));
        return { ok: true };
      },
    });

    await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'Start the work',
      memory,
      threadId,
      resourceId: RESOURCE_ID,
      tools: { noop: report },
      maxSteps: 3,
      inputProcessors: [stepMarker(threadStore), keeper, ...FIVE_LANES.map(id => stateProcessor(id))],
      fixtures: twoStepFixtures(threadStore),
    });

    expect(storedDuringTool['late-lane']).toMatchObject({ currentCacheKey: 'late:v1', version: 1 });
    // The late save must not drop the tracking the step stored for the processors after this one.
    expect(Object.keys(storedDuringTool).sort()).toEqual([...FIVE_LANES, 'late-lane'].sort());
  });
});
