import { createOpenAI } from '@ai-sdk/openai-v5';
import { LLMock } from '@copilotkit/aimock';
import { Agent } from '@mastra/core/agent';
import { createDurableAgent, createEventedAgent } from '@mastra/core/agent/durable';
import { EventEmitterPubSub } from '@mastra/core/events';
import { Mastra } from '@mastra/core/mastra';
import { MASTRA_THREAD_BRANCH_METADATA_KEY } from '@mastra/core/memory';
import type { MastraDBMessage } from '@mastra/core/memory';
import {
  getThreadBranchAuthorizationCandidates,
  persistGeneratedMessages,
  persistMessagesWithThreadCreation,
} from '@mastra/core/memory/internal';
import { MessageHistory } from '@mastra/core/processors';
import { InMemoryStore } from '@mastra/core/storage';
import type { MemoryStorage } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import type { MastraVector } from '@mastra/core/vector';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { Memory } from '../index';

const resourceId = 'mutation-resource';
const forkTime = new Date('2026-01-01T00:00:00.000Z');

const noop = () => {};

/** The same message with one more text part, as the next step of a run saves it. */
function longerContent(saved: MastraDBMessage): MastraDBMessage['content'] {
  return { ...saved.content, parts: [...saved.content.parts, { type: 'text', text: 'next step' }] };
}

function message(id: string, threadId: string, createdAt: Date, text = id): MastraDBMessage {
  return {
    id,
    threadId,
    resourceId,
    role: 'user',
    type: 'text',
    content: { format: 2, parts: [{ type: 'text', text }] },
    createdAt,
  };
}

describe('branch mutation integrity', () => {
  let memory: Memory;
  let store: MemoryStorage;

  beforeEach(async () => {
    memory = new Memory({ storage: new InMemoryStore() });
    store = (await memory.storage.getStore('memory'))!;
    await memory.createThread({ threadId: 'root', resourceId });
    await memory.saveMessages({ messages: [message('fork', 'root', forkTime)] });
  });

  it('does not serialize mutations for unrelated branch trees', async () => {
    await memory.branchThread({ threadId: 'root', branchPointMessageId: 'fork' });
    await memory.createThread({ threadId: 'unrelated', resourceId: 'unrelated-resource' });

    const originalPatchThread = store.patchThread.bind(store);
    let releaseRoot!: () => void;
    let rootReachedPatch!: () => void;
    let unrelatedReachedPatch!: () => void;
    const rootAtPatch = new Promise<void>(resolve => {
      rootReachedPatch = resolve;
    });
    const unrelatedAtPatch = new Promise<void>(resolve => {
      unrelatedReachedPatch = resolve;
    });
    const continueRoot = new Promise<void>(resolve => {
      releaseRoot = resolve;
    });
    vi.spyOn(store, 'patchThread').mockImplementation(async input => {
      if (input.id === 'root') {
        rootReachedPatch();
        await continueRoot;
      } else if (input.id === 'unrelated') {
        unrelatedReachedPatch();
      }
      return originalPatchThread(input);
    });

    const rootUpdate = memory.updateThread({ id: 'root', title: 'updated root' });
    await rootAtPatch;
    const concurrentMemory = new Memory({ storage: memory.storage });
    const unrelatedUpdate = concurrentMemory.updateThread({ id: 'unrelated', title: 'updated unrelated' });

    const unrelatedProgressed = await Promise.race([
      unrelatedAtPatch.then(() => true),
      new Promise<boolean>(resolve => setTimeout(() => resolve(false), 250)),
    ]);
    releaseRoot();
    expect(unrelatedProgressed).toBe(true);
    await expect(Promise.all([rootUpdate, unrelatedUpdate])).resolves.toHaveLength(2);
  });

  it('creates missing threads inside the validated persistence lock without deleting a concurrent writer', async () => {
    const originalSaveMessages = store.saveMessages.bind(store);
    let releaseFirst!: () => void;
    let firstReachedSave!: () => void;
    const firstAtSave = new Promise<void>(resolve => {
      firstReachedSave = resolve;
    });
    const continueFirst = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });
    vi.spyOn(store, 'saveMessages').mockImplementation(async input => {
      if (input.messages.some(item => item.id === 'first-generated')) {
        firstReachedSave();
        await continueFirst;
        throw new Error('first persistence failed');
      }
      return originalSaveMessages(input);
    });
    const thread = {
      id: 'generated-thread',
      resourceId,
      title: '',
      metadata: {},
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const first = persistGeneratedMessages(
      memory,
      { messages: [message('first-generated', thread.id, forkTime)], thread },
      ['first-generated'],
    );
    await firstAtSave;
    const concurrentMemory = new Memory({ storage: memory.storage });
    const second = persistGeneratedMessages(
      concurrentMemory,
      { messages: [message('second-generated', thread.id, forkTime)], thread },
      ['second-generated'],
    );
    releaseFirst();

    await expect(first).rejects.toThrow('first persistence failed');
    await expect(second).resolves.toMatchObject({ messages: [expect.objectContaining({ id: 'second-generated' })] });
    expect(await store.getThreadById({ threadId: thread.id })).toMatchObject({ id: thread.id });
    expect((await store.listMessagesById({ messageIds: ['first-generated', 'second-generated'] })).messages).toEqual([
      expect.objectContaining({ id: 'second-generated' }),
    ]);
  });

  it('preserves branch lineage when explicit-only missing-thread persistence races branch creation', async () => {
    const originalGetThreadById = store.getThreadById.bind(store);
    let releaseLookup!: () => void;
    let lookupCompleted!: () => void;
    const staleLookupReached = new Promise<void>(resolve => {
      lookupCompleted = resolve;
    });
    const continuePersistence = new Promise<void>(resolve => {
      releaseLookup = resolve;
    });
    vi.spyOn(store, 'getThreadById').mockImplementationOnce(async input => {
      const stale = await originalGetThreadById(input);
      lookupCompleted();
      await continuePersistence;
      return stale;
    });
    const processor = new MessageHistory({
      storage: store,
      persistMessages: (input, generatedIds) => persistMessagesWithThreadCreation(memory, input, generatedIds),
      persistMessagesCreatesThread: true,
    });
    const explicit = message('explicit-race', 'race-child', new Date(forkTime.getTime() + 1));
    const persistence = processor.persistMessages({
      messages: [explicit],
      threadId: 'race-child',
      resourceId,
    });
    await staleLookupReached;
    vi.spyOn(memory as any, 'generateId').mockReturnValue('race-child');
    const branch = await memory.branchThread({ threadId: 'root', branchPointMessageId: 'fork' });
    releaseLookup();

    await expect(persistence).resolves.toBeUndefined();
    expect(branch.thread.id).toBe('race-child');
    expect((await store.getThreadById({ threadId: branch.thread.id }))?.metadata).toHaveProperty(
      MASTRA_THREAD_BRANCH_METADATA_KEY,
    );
    expect((await store.listMessagesById({ messageIds: [explicit.id] })).messages).toEqual([explicit]);
  });

  it('atomically rejects duplicate create-only thread persistence without overwriting the winner', async () => {
    const createThread = (title: string) =>
      persistMessagesWithThreadCreation(
        memory,
        {
          messages: [],
          thread: {
            id: 'create-only-thread',
            resourceId,
            title,
            metadata: { title },
            createdAt: new Date(),
            updatedAt: new Date(),
          },
          requireThreadCreation: true,
        },
        [],
      );

    const results = await Promise.allSettled([createThread('winner-a'), createThread('winner-b')]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    const stored = await store.getThreadById({ threadId: 'create-only-thread' });
    expect(stored).toMatchObject({
      id: 'create-only-thread',
      resourceId,
      title: expect.stringMatching(/^winner-[ab]$/),
    });
    expect(stored?.metadata).toEqual({ title: stored?.title });
  });

  it('preserves resource-scoped Working Memory initialization for atomic thread creation and rolls back failures', async () => {
    const workingMemory = new Memory({
      storage: new InMemoryStore(),
      options: { workingMemory: { enabled: true, scope: 'resource' } },
    });
    const workingMemoryStore = (await workingMemory.storage.getStore('memory'))!;
    const create = (threadId: string, value: string) =>
      persistMessagesWithThreadCreation(
        workingMemory,
        {
          messages: [],
          thread: {
            id: threadId,
            resourceId,
            title: '',
            metadata: { workingMemory: value },
            createdAt: new Date(),
            updatedAt: new Date(),
          },
          requireThreadCreation: true,
        },
        [],
      );

    await create('working-memory-thread', 'remember me');
    expect(await workingMemoryStore.getResourceById({ resourceId })).toMatchObject({ workingMemory: 'remember me' });

    vi.spyOn(workingMemoryStore, 'updateResource').mockRejectedValueOnce(new Error('resource update failed'));
    await expect(create('failed-working-memory-thread', 'do not retain')).rejects.toThrow('resource update failed');
    expect(await workingMemoryStore.getThreadById({ threadId: 'failed-working-memory-thread' })).toBeNull();

    vi.spyOn(workingMemoryStore, 'saveMessages').mockRejectedValueOnce(new Error('message persistence failed'));
    await expect(
      persistMessagesWithThreadCreation(
        workingMemory,
        {
          messages: [message('failed-create-message', 'failed-message-thread', new Date())],
          thread: {
            id: 'failed-message-thread',
            resourceId,
            title: '',
            metadata: { workingMemory: 'must not replace prior state' },
            createdAt: new Date(),
            updatedAt: new Date(),
          },
          requireThreadCreation: true,
        },
        [],
      ),
    ).rejects.toThrow('message persistence failed');
    expect(await workingMemoryStore.getResourceById({ resourceId })).toMatchObject({ workingMemory: 'remember me' });
    expect(await workingMemoryStore.getThreadById({ threadId: 'failed-message-thread' })).toBeNull();

    const originalSaveMessages = workingMemoryStore.saveMessages.bind(workingMemoryStore);
    vi.spyOn(workingMemoryStore, 'saveMessages').mockImplementationOnce(async ({ messages }) => {
      await originalSaveMessages({ messages: messages.slice(0, 1) });
      throw new Error('partial message persistence failed');
    });
    await expect(
      persistMessagesWithThreadCreation(
        workingMemory,
        {
          messages: [message('partial-create-message', 'partial-message-thread', new Date())],
          thread: {
            id: 'partial-message-thread',
            resourceId,
            title: '',
            metadata: { workingMemory: 'must not replace prior state' },
            createdAt: new Date(),
            updatedAt: new Date(),
          },
          requireThreadCreation: true,
        },
        [],
      ),
    ).rejects.toThrow('partial message persistence failed');
    expect((await workingMemoryStore.listMessagesById({ messageIds: ['partial-create-message'] })).messages).toEqual(
      [],
    );
    expect(await workingMemoryStore.getThreadById({ threadId: 'partial-message-thread' })).toBeNull();
    expect(await workingMemoryStore.getResourceById({ resourceId })).toMatchObject({ workingMemory: 'remember me' });

    vi.spyOn(workingMemoryStore, 'updateResource').mockRejectedValueOnce(new Error('direct save resource failure'));
    await expect(
      workingMemory.saveThread({
        thread: {
          id: 'direct-save-thread',
          resourceId,
          title: 'new',
          metadata: { workingMemory: 'must roll back' },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      }),
    ).rejects.toThrow('direct save resource failure');
    expect(await workingMemoryStore.getThreadById({ threadId: 'direct-save-thread' })).toBeNull();

    const beforeUpdate = await workingMemoryStore.getThreadById({ threadId: 'working-memory-thread' });
    vi.spyOn(workingMemoryStore, 'updateResource').mockRejectedValueOnce(new Error('direct update resource failure'));
    await expect(
      workingMemory.updateThread({
        id: 'working-memory-thread',
        title: 'changed',
        metadata: { workingMemory: 'must roll back' },
      }),
    ).rejects.toThrow('direct update resource failure');
    expect(await workingMemoryStore.getThreadById({ threadId: 'working-memory-thread' })).toEqual(beforeUpdate);
    expect(await workingMemoryStore.getResourceById({ resourceId })).toMatchObject({ workingMemory: 'remember me' });
  });

  it('ignores pending-only descendants when authorizing and mutating an ordinary root', async () => {
    await store.saveThread({
      thread: {
        id: 'pending-child',
        resourceId,
        title: '',
        metadata: {
          [MASTRA_THREAD_BRANCH_METADATA_KEY]: {
            state: 'pending',
            parentThreadId: 'root',
            branchPointMessageId: 'fork',
            branchPointCreatedAt: forkTime.toISOString(),
            branchCreatedAt: new Date(forkTime.getTime() + 1).toISOString(),
            observationalMemoryThreadId: 'pending-child',
          },
        },
        createdAt: new Date(forkTime.getTime() + 1),
        updatedAt: new Date(forkTime.getTime() + 1),
      },
    });

    await expect(getThreadBranchAuthorizationCandidates(memory, 'root', 'descendants')).resolves.toEqual([
      expect.objectContaining({ id: 'root' }),
    ]);
    await expect(
      memory.saveMessages({ messages: [message('root-after-pending', 'root', new Date(forkTime.getTime() + 2))] }),
    ).resolves.toMatchObject({ messages: [expect.objectContaining({ id: 'root-after-pending' })] });
  });

  it('normalizes trusted generated timestamps monotonically while explicit backdated rows fail closed', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(forkTime.getTime());
    const branch = await memory.branchThread({ threadId: 'root', branchPointMessageId: 'fork' });
    const first = message('generated-a', branch.thread.id, forkTime);
    const second = message('generated-b', branch.thread.id, forkTime);

    await persistGeneratedMessages(memory, { messages: [first, second] }, ['generated-a', 'generated-b']);

    const physical = await store.listMessages({
      threadId: branch.thread.id,
      orderBy: { field: 'createdAt', direction: 'ASC' },
    });
    expect(physical.messages.map(item => item.id)).toEqual(['generated-a', 'generated-b']);
    expect(physical.messages[0]!.createdAt.getTime()).toBeGreaterThan(forkTime.getTime());
    expect(physical.messages[1]!.createdAt.getTime()).toBeGreaterThan(physical.messages[0]!.createdAt.getTime());

    await expect(
      memory.saveMessages({ messages: [message('explicit-backdated', branch.thread.id, forkTime)] }),
    ).rejects.toMatchObject({ id: 'BRANCH_MUTATION_CONFLICT' });
    expect((await store.listMessagesById({ messageIds: ['explicit-backdated'] })).messages).toEqual([]);
  });

  it('preserves stored tuples for generated upserts and places later generated rows after the physical tail', async () => {
    const branch = await memory.branchThread({ threadId: 'root', branchPointMessageId: 'fork' });
    await persistGeneratedMessages(memory, { messages: [message('generated', branch.thread.id, forkTime)] }, [
      'generated',
    ]);
    const stored = (await store.listMessagesById({ messageIds: ['generated'] })).messages[0]!;
    const laterTime = new Date(stored.createdAt.getTime() + 10_000);
    await memory.saveMessages({ messages: [message('physical-tail', branch.thread.id, laterTime)] });

    await persistGeneratedMessages(
      memory,
      {
        messages: [
          message('generated', branch.thread.id, new Date('2030-01-01T00:00:00.000Z'), 'updated'),
          message('generated-after-upsert', branch.thread.id, forkTime),
        ],
      },
      ['generated', 'generated-after-upsert'],
    );

    const updated = (await store.listMessagesById({ messageIds: ['generated'] })).messages[0]!;
    const later = (await store.listMessagesById({ messageIds: ['generated-after-upsert'] })).messages[0]!;
    expect(updated.createdAt).toEqual(stored.createdAt);
    expect(updated.content).toMatchObject({ parts: [{ type: 'text', text: 'updated' }] });
    expect(later.createdAt.getTime()).toBeGreaterThan(laterTime.getTime());
  });

  it('rejects referenced-prefix rewrites, ownership moves, and ancestor deletion before side effects', async () => {
    const branch = await memory.branchThread({ threadId: 'root', branchPointMessageId: 'fork' });
    const tailTime = new Date('2026-01-01T00:01:00.000Z');
    await memory.saveMessages({ messages: [message('tail', 'root', tailTime)] });
    const updateStorage = vi.spyOn(store, 'updateMessages');
    const deleteStorage = vi.spyOn(store, 'deleteMessages');

    await expect(
      memory.updateMessages({ messages: [{ id: 'fork', content: { content: 'rewritten' } }] }),
    ).rejects.toMatchObject({
      id: 'BRANCH_MUTATION_CONFLICT',
    });
    await expect(
      memory.updateMessages({ messages: [{ id: 'tail', threadId: branch.thread.id }] }),
    ).rejects.toMatchObject({ id: 'BRANCH_MUTATION_CONFLICT' });
    await expect(memory.deleteMessages(['fork'])).rejects.toMatchObject({ id: 'BRANCH_MUTATION_CONFLICT' });
    expect(updateStorage).not.toHaveBeenCalled();
    expect(deleteStorage).not.toHaveBeenCalled();
    await expect(memory.deleteThread('root')).rejects.toMatchObject({ id: 'BRANCH_MUTATION_CONFLICT' });
    await expect(
      memory.updateThreadResourceId({ threadId: 'root', resourceId: 'other-resource' }),
    ).rejects.toMatchObject({
      id: 'BRANCH_MUTATION_CONFLICT',
    });
    await expect(
      memory.updateThreadResourceId({ threadId: branch.thread.id, resourceId: 'other-resource' }),
    ).rejects.toMatchObject({ id: 'BRANCH_MUTATION_CONFLICT' });

    await expect(
      memory.updateMessages({ messages: [{ id: 'tail', content: { content: 'allowed tail update' } }] }),
    ).resolves.toBeDefined();
    expect((await store.listMessagesById({ messageIds: ['fork'] })).messages[0]!.content).not.toMatchObject({
      content: 'rewritten',
    });
  });

  it('saves a queued signal into its own thread but not into another thread', async () => {
    const queuedAt = new Date('2026-01-01T00:02:00.000Z');
    await memory.createThread({ threadId: 'other', resourceId });
    await store.enqueuePendingSignal({ message: message('signal', 'root', queuedAt) });
    await store.enqueuePendingSignal({ message: message('foreign-signal', 'other', queuedAt) });

    await expect(
      persistGeneratedMessages(memory, { messages: [message('foreign-signal', 'root', queuedAt)] }, ['foreign-signal']),
    ).rejects.toMatchObject({ id: 'BRANCH_MUTATION_CONFLICT' });

    await persistGeneratedMessages(memory, { messages: [message('signal', 'root', queuedAt)] }, ['signal']);
    const [saved] = (await store.listMessagesById({ messageIds: ['signal'] })).messages;
    expect(saved).toMatchObject({ threadId: 'root', resourceId });
  });

  it('does not alter vectors when message storage rejects an update', async () => {
    const indexes = new Set<string>();
    const deleteVectors = vi.fn().mockResolvedValue(undefined);
    const upsert = vi.fn().mockResolvedValue(undefined);
    const vector = {
      id: 'mutation-vector',
      createIndex: vi.fn(async ({ indexName }: { indexName: string }) => indexes.add(indexName)),
      listIndexes: vi.fn(async () => [...indexes]),
      describeIndex: vi.fn().mockResolvedValue({ dimension: 4 }),
      deleteVectors,
      upsert,
      query: vi.fn().mockResolvedValue([]),
    } as unknown as MastraVector;
    const vectorMemory = new Memory({
      storage: new InMemoryStore(),
      vector,
      embedder: {
        doEmbed: vi.fn(async ({ values }: { values: string[] }) => ({
          embeddings: values.map(() => [0.1, 0.1, 0.1, 0.1]),
        })),
        modelId: 'mock-embedder',
        specificationVersion: 'v1',
        provider: 'mock',
      } as any,
      options: { semanticRecall: { scope: 'thread' }, generateTitle: false },
    });
    const vectorStore = (await vectorMemory.storage.getStore('memory'))!;
    await vectorMemory.createThread({ threadId: 'vector-root', resourceId });
    await vectorMemory.saveMessages({
      messages: [message('vector-message', 'vector-root', forkTime, 'before')],
    });
    await vectorMemory.settled();
    deleteVectors.mockClear();
    upsert.mockClear();
    const updateMessages = vi
      .spyOn(vectorStore, 'updateMessages')
      .mockRejectedValueOnce(new Error('storage rejected update'));

    await expect(
      vectorMemory.updateMessages({ messages: [{ id: 'vector-message', content: { content: 'after' } }] }),
    ).rejects.toThrow('storage rejected update');
    expect(deleteVectors).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();

    const persisted = (await vectorStore.listMessagesById({ messageIds: ['vector-message'] })).messages[0]!;
    updateMessages.mockResolvedValueOnce([persisted]);
    deleteVectors.mockClear();
    upsert.mockClear();
    await vectorMemory.updateMessages({
      messages: [{ id: 'vector-message', content: { content: '' } }],
    });
    // Clearing the text leaves nothing to index: the old vector rows go and no new ones replace
    // them. (The branch's vector step re-read the stored row, so an adapter that ignored the
    // clear used to re-index the stale text here.)
    expect(deleteVectors).toHaveBeenCalledWith(
      expect.objectContaining({ filter: { message_id: { $in: ['vector-message'] } } }),
    );
    expect(upsert).not.toHaveBeenCalled();
  });

  it('indexes canonical messages returned by the storage adapter', async () => {
    const indexes = new Set<string>();
    const upsert = vi.fn().mockResolvedValue(undefined);
    const doEmbed = vi.fn(async ({ values }: { values: string[] }) => ({
      embeddings: values.map(() => [0.1, 0.1, 0.1, 0.1]),
    }));
    const vector = {
      id: 'adapter-parity-vector',
      createIndex: vi.fn(async ({ indexName }: { indexName: string }) => indexes.add(indexName)),
      listIndexes: vi.fn(async () => [...indexes]),
      describeIndex: vi.fn().mockResolvedValue({ dimension: 4 }),
      deleteVectors: vi.fn().mockResolvedValue(undefined),
      upsert,
      query: vi.fn().mockResolvedValue([]),
    } as unknown as MastraVector;
    const vectorMemory = new Memory({
      storage: new InMemoryStore(),
      vector,
      embedder: {
        doEmbed,
        modelId: 'mock-embedder',
        specificationVersion: 'v1',
        provider: 'mock',
      } as any,
      options: { semanticRecall: { scope: 'thread' }, generateTitle: false },
    });
    const vectorStore = (await vectorMemory.storage.getStore('memory'))!;
    await vectorMemory.createThread({ threadId: 'adapter-root', resourceId });
    const originalSaveMessages = vectorStore.saveMessages.bind(vectorStore);
    vi.spyOn(vectorStore, 'saveMessages').mockImplementation(async ({ messages }) =>
      originalSaveMessages({
        messages: messages.map(item =>
          item.id === 'adapter-message'
            ? {
                ...item,
                content: { format: 2, parts: [{ type: 'text', text: 'adapter normalized' }] },
              }
            : item,
        ),
      }),
    );

    await vectorMemory.saveMessages({
      messages: [message('adapter-message', 'adapter-root', forkTime, 'caller value')],
    });
    await vectorMemory.settled();

    expect(doEmbed).toHaveBeenCalledWith(expect.objectContaining({ values: ['adapter normalized'] }));
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: [
          expect.objectContaining({
            message_id: 'adapter-message',
            content: 'adapter normalized',
            created_at: forkTime.toISOString(),
          }),
        ],
      }),
    );

    upsert.mockClear();
    vi.spyOn(vectorStore, 'saveMessages').mockImplementationOnce(async ({ messages }) =>
      originalSaveMessages({
        messages: messages.map(item => ({ ...item, createdAt: new Date(item.createdAt.getTime() - 1) })),
      }),
    );
    await expect(
      vectorMemory.saveMessages({
        messages: [message('invalid-adapter-message', 'adapter-root', new Date(forkTime.getTime() + 10), 'invalid')],
      }),
    ).rejects.toMatchObject({ id: 'BRANCH_MUTATION_CONFLICT' });
    expect((await vectorStore.listMessagesById({ messageIds: ['invalid-adapter-message'] })).messages).toEqual([]);
    expect(upsert).not.toHaveBeenCalled();

    vi.spyOn(vectorStore, 'saveMessages').mockImplementationOnce(async ({ messages }) => {
      const persisted = await originalSaveMessages({ messages: messages.slice(0, 1) });
      return { ...persisted, messages: [persisted.messages[0]!, persisted.messages[0]!] };
    });
    await expect(
      vectorMemory.saveMessages({
        messages: [
          message('duplicate-result-a', 'adapter-root', new Date(forkTime.getTime() + 20)),
          message('missing-result-b', 'adapter-root', new Date(forkTime.getTime() + 21)),
        ],
      }),
    ).rejects.toMatchObject({ id: 'BRANCH_MUTATION_CONFLICT' });
    expect(
      (await vectorStore.listMessagesById({ messageIds: ['duplicate-result-a', 'missing-result-b'] })).messages,
    ).toEqual([]);

    vi.spyOn(vectorStore, 'saveMessages').mockImplementationOnce(async ({ messages }) =>
      originalSaveMessages({ messages: messages.map(item => ({ ...item, id: 'unexpected-adapter-id' })) }),
    );
    await expect(
      vectorMemory.saveMessages({
        messages: [message('expected-adapter-id', 'adapter-root', new Date(forkTime.getTime() + 30))],
      }),
    ).rejects.toMatchObject({ id: 'BRANCH_MUTATION_CONFLICT' });
    expect(
      (await vectorStore.listMessagesById({ messageIds: ['expected-adapter-id', 'unexpected-adapter-id'] })).messages,
    ).toEqual([]);
    expect(upsert).not.toHaveBeenCalled();
  });

  it('enforces both equal-timestamp ID tie directions on parent and child writes', async () => {
    const branch = await memory.branchThread({ threadId: 'root', branchPointMessageId: 'fork' });
    const saveStorage = vi.spyOn(store, 'saveMessages');

    await expect(memory.saveMessages({ messages: [message('aaa-parent', 'root', forkTime)] })).rejects.toMatchObject({
      id: 'BRANCH_MUTATION_CONFLICT',
    });
    await expect(
      memory.saveMessages({ messages: [message('aaa-child', branch.thread.id, forkTime)] }),
    ).rejects.toMatchObject({ id: 'BRANCH_MUTATION_CONFLICT' });
    expect(saveStorage).not.toHaveBeenCalled();

    await memory.saveMessages({
      messages: [message('zzz-parent', 'root', forkTime), message('zzz-child', branch.thread.id, forkTime)],
    });
    expect((await store.listMessagesById({ messageIds: ['zzz-parent', 'zzz-child'] })).messages).toHaveLength(2);

    await expect(
      memory.updateMessages({ messages: [{ id: 'zzz-parent', createdAt: new Date(forkTime.getTime() - 1) }] }),
    ).rejects.toMatchObject({ id: 'BRANCH_MUTATION_CONFLICT' });
    await expect(
      memory.updateMessages({ messages: [{ id: 'zzz-child', createdAt: new Date(forkTime.getTime() - 1) }] }),
    ).rejects.toMatchObject({ id: 'BRANCH_MUTATION_CONFLICT' });
  });

  it('preserves mixed-batch input order and rejects invalid ordering atomically', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(forkTime.getTime());
    const branch = await memory.branchThread({ threadId: 'root', branchPointMessageId: 'fork' });
    const explicit = message('explicit', branch.thread.id, new Date(forkTime.getTime() + 10));
    const generated = message('generated', branch.thread.id, forkTime);

    await persistGeneratedMessages(memory, { messages: [explicit, generated] }, ['generated']);
    const accepted = await store.listMessages({
      threadId: branch.thread.id,
      orderBy: { field: 'createdAt', direction: 'ASC' },
    });
    expect(accepted.messages.map(item => item.id)).toEqual(['explicit', 'generated']);
    expect(accepted.messages[1]!.createdAt.getTime()).toBeGreaterThan(accepted.messages[0]!.createdAt.getTime());

    const rejectedGenerated = message('rejected-generated', branch.thread.id, forkTime);
    const rejectedExplicit = message('rejected-explicit', branch.thread.id, forkTime);
    await expect(
      persistGeneratedMessages(memory, { messages: [rejectedGenerated, rejectedExplicit] }, ['rejected-generated']),
    ).rejects.toMatchObject({ id: 'BRANCH_MUTATION_CONFLICT' });
    expect(
      (await store.listMessagesById({ messageIds: ['rejected-generated', 'rejected-explicit'] })).messages,
    ).toEqual([]);
  });

  it.each([
    { clockOffset: 0, generatedOffset: 2 },
    { clockOffset: 100, generatedOffset: 100 },
    { clockOffset: 100, generatedOffset: 2 },
  ])(
    'preserves an already-valid generated timestamp in an ordinary mixed batch clock=$clockOffset generated=$generatedOffset',
    async ({ clockOffset, generatedOffset }) => {
      const start = forkTime.getTime();
      vi.spyOn(Date, 'now').mockReturnValue(start + clockOffset);
      const explicit = message(`ordinary-explicit-${clockOffset}-${generatedOffset}`, 'root', forkTime);
      const generatedAt = new Date(start + generatedOffset);
      const generated = message(`ordinary-generated-${clockOffset}-${generatedOffset}`, 'root', generatedAt);

      await persistGeneratedMessages(memory, { messages: [explicit, generated] }, [generated.id]);

      const stored = (await store.listMessagesById({ messageIds: [generated.id] })).messages[0]!;
      expect(stored.createdAt).toEqual(generatedAt);
    },
  );

  it('preserves caller order while accepting an existing generated-message upsert', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(forkTime.getTime());
    const branch = await memory.branchThread({ threadId: 'root', branchPointMessageId: 'fork' });
    const existing = message('existing-generated', branch.thread.id, forkTime);
    await persistGeneratedMessages(memory, { messages: [existing] }, [existing.id]);
    const storedBefore = (await store.listMessagesById({ messageIds: [existing.id] })).messages[0]!;
    const saveStorage = vi.spyOn(store, 'saveMessages');
    const explicit = message(
      'explicit-after-existing',
      branch.thread.id,
      new Date(storedBefore.createdAt.getTime() + 10),
    );
    const upsert = {
      ...existing,
      content: { ...existing.content, parts: [{ type: 'text' as const, text: 'updated' }] },
    };

    await persistGeneratedMessages(memory, { messages: [explicit, upsert] }, [upsert.id]);

    expect(saveStorage.mock.calls.at(-1)?.[0].messages.map(item => item.id)).toEqual([explicit.id, upsert.id]);
    const storedAfter = (await store.listMessagesById({ messageIds: [existing.id] })).messages[0]!;
    expect(storedAfter.createdAt).toEqual(storedBefore.createdAt);

    saveStorage.mockClear();
    const backdated = message('zzz-backdated', branch.thread.id, forkTime);
    await expect(
      persistGeneratedMessages(memory, { messages: [upsert, backdated] }, [upsert.id]),
    ).rejects.toMatchObject({ id: 'BRANCH_MUTATION_CONFLICT' });
    expect(saveStorage).not.toHaveBeenCalled();
  });

  it.each(['server', 'message-list'] as const)(
    'rejects a generated timestamp beyond the Date limit before writing (%s)',
    async generatedTimestampSource => {
      const last = new Date(8_640_000_000_000_000);
      const user = message('user', 'root', last);
      const first = message('first', 'root', generatedTimestampSource === 'server' ? forkTime : last);
      const second = message('second', 'root', forkTime);
      const saveStorage = vi.spyOn(store, 'saveMessages');

      // Check the prefix first: letting the overflow reach the second reply used to hang the save.
      for (const replies of [[first], [first, second]]) {
        await expect(
          persistGeneratedMessages(
            memory,
            { messages: [user, ...replies], generatedTimestampSource },
            replies.map(reply => reply.id),
          ),
        ).rejects.toMatchObject({ id: 'BRANCH_INVALID_REQUEST' });
      }
      expect(saveStorage).not.toHaveBeenCalled();
    },
  );

  it('rejects a non-finite generated timestamp before checking collisions', async () => {
    const user = message('user', 'root', forkTime);
    const reply = message('reply', 'root', new Date(NaN));
    const saveStorage = vi.spyOn(store, 'saveMessages');

    await expect(
      persistGeneratedMessages(memory, { messages: [user, reply], generatedTimestampSource: 'message-list' }, [
        reply.id,
      ]),
    ).rejects.toMatchObject({ id: 'BRANCH_INVALID_REQUEST' });
    expect(saveStorage).not.toHaveBeenCalled();
  });

  it('rejects an invalid stored timestamp before reusing it for a generated row', async () => {
    const reply = message('reply', 'root', forkTime);
    await store.saveMessages({ messages: [{ ...reply, createdAt: new Date(NaN) }] });
    const saveStorage = vi.spyOn(store, 'saveMessages');

    await expect(persistGeneratedMessages(memory, { messages: [reply] }, [reply.id])).rejects.toMatchObject({
      id: 'BRANCH_INVALID_REQUEST',
    });
    expect(saveStorage).not.toHaveBeenCalled();
  });

  it('uses the last valid millisecond after consecutive timestamp collisions', async () => {
    const last = 8_640_000_000_000_000;
    const user = message('user', 'root', new Date(last - 2));
    const signal = message('signal', 'root', new Date(last - 1));
    const reply = message('reply', 'root', new Date(last - 2));
    await persistGeneratedMessages(
      memory,
      { messages: [user, signal, reply], generatedTimestampSource: 'message-list' },
      [reply.id],
    );
    const stored = await store.listMessagesById({ messageIds: [reply.id] });
    expect(stored.messages[0]!.createdAt.getTime()).toBe(last);
  });

  it('places an unmarked generated timestamp after a later client timestamp in a mixed save', async () => {
    await memory.createThread({ threadId: 'ordinary', resourceId });
    const user = message('user', 'ordinary', new Date(5000));
    const reply = message('reply', 'ordinary', new Date(0));
    await persistGeneratedMessages(memory, { messages: [user, reply] }, [reply.id]);
    const stored = await store.listMessages({
      threadId: 'ordinary',
      orderBy: { field: 'createdAt', direction: 'ASC' },
    });
    expect(stored.messages.map(row => [row.id, row.createdAt.getTime()])).toEqual([
      ['user', 5000],
      ['reply', 5001],
    ]);
  });

  it.each([
    { generatedTimestampSource: 'message-list' as const, replyTime: 5 },
    { generatedTimestampSource: undefined, replyTime: 12 },
  ])(
    'keeps the saved order on a mixed re-save (timestamp source: $generatedTimestampSource)',
    async ({ generatedTimestampSource, replyTime }) => {
      await memory.createThread({ threadId: 'ordinary', resourceId });
      const at = (ms: number) => new Date(forkTime.getTime() + ms);
      const lateSignal = message('late-signal', 'ordinary', at(11));
      await memory.saveMessages({ messages: [lateSignal] });
      const earlyUser = message('early-user', 'ordinary', at(1));
      const reply = message('reply', 'ordinary', at(5));
      // Only the message list knows the reply started before the signal arrived.
      await persistGeneratedMessages(memory, { messages: [earlyUser, reply], generatedTimestampSource }, [reply.id]);
      const storedReply = (await store.listMessagesById({ messageIds: [reply.id] })).messages[0]!;
      expect(storedReply.createdAt).toEqual(at(replyTime));

      await expect(
        persistGeneratedMessages(memory, { messages: [earlyUser, reply, lateSignal] }, [reply.id]),
      ).resolves.toBeDefined();

      const backdated = message('zzz-backdated', 'ordinary', at(2));
      await expect(
        persistGeneratedMessages(memory, { messages: [earlyUser, reply, backdated] }, [reply.id]),
      ).rejects.toMatchObject({ id: 'BRANCH_MUTATION_CONFLICT' });
    },
  );

  it('accepts a mixed batch whose input rows are out of order with each other', async () => {
    // A reminder anchored before another input row is stamped 1 ms earlier but added after it.
    await memory.createThread({ threadId: 'ordinary', resourceId });
    const at = (ms: number) => new Date(forkTime.getTime() + ms);
    const goalReminder = message('goal-reminder', 'ordinary', at(10));
    const gapReminder = message('gap-reminder', 'ordinary', at(9));
    const reply = message('reply', 'ordinary', at(20));

    await persistGeneratedMessages(memory, { messages: [goalReminder, gapReminder, reply] }, [reply.id]);

    const stored = await store.listMessages({
      threadId: 'ordinary',
      orderBy: { field: 'createdAt', direction: 'ASC' },
    });
    expect(stored.messages.map(item => item.id)).toEqual(['gap-reminder', 'goal-reminder', 'reply']);
  });

  it('keeps the stored timestamp when re-saving a once-generated row from a stale copy', async () => {
    await memory.createThread({ threadId: 'ordinary', resourceId });
    const at = (ms: number) => new Date(forkTime.getTime() + ms);
    // The reply shares the user message's time, so the save moves it one step later.
    const userMessage = message('user', 'ordinary', at(1));
    const reply = message('reply', 'ordinary', at(1));
    await persistGeneratedMessages(memory, { messages: [userMessage, reply] }, [reply.id]);
    const storedReply = (await store.listMessagesById({ messageIds: [reply.id] })).messages[0]!;
    expect(storedReply.createdAt).toEqual(at(2));

    // Observational memory moved the reply out of the run's output, so it is re-saved as input
    // with its in-memory timestamp, next to a newly generated continuation.
    const continuation = message('continuation', 'ordinary', at(100));
    await persistGeneratedMessages(memory, { messages: [userMessage, reply, continuation] }, [continuation.id]);

    const stored = await store.listMessages({
      threadId: 'ordinary',
      orderBy: { field: 'createdAt', direction: 'ASC' },
    });
    expect(stored.messages.map(item => item.id)).toEqual(['user', 'reply', 'continuation']);
    expect(stored.messages[1]!.createdAt).toEqual(storedReply.createdAt);
  });

  it('validates raw observational-memory persistence and its generated provenance', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(forkTime.getTime());
    const branch = await memory.branchThread({ threadId: 'root', branchPointMessageId: 'fork' });
    const originalSaveMessages = store.saveMessages.bind(store);
    const saveStorage = vi.spyOn(store, 'saveMessages');
    const rejected = message('aaa-raw', branch.thread.id, forkTime);

    await expect(memory.persistMessages([rejected])).rejects.toMatchObject({ id: 'BRANCH_MUTATION_CONFLICT' });
    expect(saveStorage).not.toHaveBeenCalled();

    await memory.persistMessages([rejected], [rejected.id]);
    const saved = (await store.listMessagesById({ messageIds: [rejected.id] })).messages[0]!;
    expect(saved.createdAt.getTime()).toBeGreaterThan(forkTime.getTime());

    saveStorage.mockImplementationOnce(async ({ messages }) =>
      originalSaveMessages({ messages: messages.map(item => ({ ...item, createdAt: forkTime })) }),
    );
    await expect(
      memory.persistMessages(
        [message('invalid-raw-canonical', branch.thread.id, new Date(forkTime.getTime() + 10))],
        ['invalid-raw-canonical'],
      ),
    ).rejects.toMatchObject({ id: 'BRANCH_MUTATION_CONFLICT' });
    expect((await store.listMessagesById({ messageIds: ['invalid-raw-canonical'] })).messages).toEqual([]);

    saveStorage.mockImplementationOnce(async ({ messages }) => {
      const persisted = await originalSaveMessages({ messages: messages.slice(0, 1) });
      return { ...persisted, messages: [persisted.messages[0]!, persisted.messages[0]!] };
    });
    await expect(
      memory.persistMessages(
        [
          message('raw-duplicate-result', branch.thread.id, new Date(forkTime.getTime() + 20)),
          message('raw-missing-result', branch.thread.id, new Date(forkTime.getTime() + 21)),
        ],
        ['raw-duplicate-result', 'raw-missing-result'],
      ),
    ).rejects.toMatchObject({ id: 'BRANCH_MUTATION_CONFLICT' });
    expect(
      (await store.listMessagesById({ messageIds: ['raw-duplicate-result', 'raw-missing-result'] })).messages,
    ).toEqual([]);
  });

  it('keeps a reply after the input it answers when both have the same time, and before a later signal', async () => {
    await memory.createThread({ threadId: 'ordinary', resourceId });
    const at = (ms: number) => new Date(forkTime.getTime() + ms);
    await memory.saveMessages({ messages: [message('late-signal', 'ordinary', at(50))] });
    // The reply ids sort before the question's id, so a shared time would load them first.
    const question = message('question', 'ordinary', at(1));
    const first = message('a-first', 'ordinary', at(1));
    const second = message('b-second', 'ordinary', at(1));

    await persistGeneratedMessages(
      memory,
      { messages: [question, first, second], generatedTimestampSource: 'message-list' },
      [first.id, second.id],
    );

    const stored = await store.listMessages({
      threadId: 'ordinary',
      orderBy: { field: 'createdAt', direction: 'ASC' },
    });
    expect(stored.messages.map(item => item.id)).toEqual(['question', 'a-first', 'b-second', 'late-signal']);
    expect(new Set(stored.messages.map(item => item.createdAt.getTime())).size).toBe(4);
  });

  it('places a branch reply stamped at its branch point after the stored tail without reading the whole thread', async () => {
    const branch = await memory.branchThread({ threadId: 'root', branchPointMessageId: 'fork' });
    const tailTime = new Date(forkTime.getTime() + 20_000);
    await memory.saveMessages({
      messages: Array.from({ length: 20 }, (_, index) =>
        message(
          `stored-${String(index).padStart(2, '0')}`,
          branch.thread.id,
          new Date(forkTime.getTime() + (index + 1) * 1000),
        ),
      ),
    });
    const listMessages = vi.spyOn(store, 'listMessages');
    const user = message('new-user', branch.thread.id, new Date(forkTime.getTime() + 1500));
    const reply = message('new-reply', branch.thread.id, forkTime);

    await persistGeneratedMessages(memory, { messages: [user, reply], generatedTimestampSource: 'message-list' }, [
      reply.id,
    ]);

    const storedReply = (await store.listMessagesById({ messageIds: [reply.id] })).messages[0]!;
    expect(storedReply.createdAt.getTime()).toBe(tailTime.getTime() + 1);
    expect(listMessages.mock.calls.filter(([input]) => input.perPage === false)).toEqual([]);
  });

  it('keeps generated replies in order across separate branch saves', async () => {
    const { thread } = await memory.branchThread({ threadId: 'root', branchPointMessageId: 'fork' });
    const at = (ms: number) => new Date(forkTime.getTime() + ms);
    await memory.saveMessages({ messages: [message('tail', thread.id, at(20_000))] });
    const first = { ...message('A', thread.id, forkTime), role: 'assistant' as const };
    const second = { ...message('B', thread.id, at(1)), role: 'assistant' as const };

    await memory.persistMessages([first], [first.id]);
    await memory.persistMessages([second], [second.id]);

    const stored = await store.listMessages({ threadId: thread.id, orderBy: { field: 'createdAt', direction: 'ASC' } });
    expect(stored.messages.map(row => [row.id, row.createdAt.getTime() - forkTime.getTime()])).toEqual([
      ['tail', 20_000],
      ['A', 20_001],
      ['B', 20_002],
    ]);
  });

  it('keeps a branch continuation after the stored reply but before later signals', async () => {
    const { thread } = await memory.branchThread({ threadId: 'root', branchPointMessageId: 'fork' });
    const at = (ms: number) => new Date(forkTime.getTime() + ms);
    const first = { ...message('z-first', thread.id, forkTime), role: 'assistant' as const };
    await memory.persistMessages([first], [first.id]);
    const signals = Array.from({ length: 50 }, (_, index) => ({
      ...message(`signal-${index}`, thread.id, at(100 + index)),
      role: 'signal' as const,
    }));
    await memory.saveMessages({ messages: signals });

    const next = { ...message('a-next', thread.id, at(1)), role: 'assistant' as const };
    await memory.persistMessages([next], [next.id]);

    const stored = await store.listMessages({
      threadId: thread.id,
      perPage: false,
      orderBy: { field: 'createdAt', direction: 'ASC' },
    });
    expect(stored.messages.map(row => row.id)).toEqual([first.id, next.id, ...signals.map(signal => signal.id)]);
    expect(stored.messages[1]!.createdAt).toEqual(at(2));
  });

  it.each([
    {
      name: 'keeps A → tail → B with 64 earlier rows and 300 later signals',
      earlier: 64,
      hasReply: true,
      later: 300,
      expectedTime: 400,
    },
    { name: 'keeps upstream order after 300 signals', earlier: 0, hasReply: true, later: 300, expectedTime: 400 },
    { name: 'appends on an exactly full page', earlier: 0, hasReply: true, later: 63, expectedTime: 163 },
    {
      name: 'appends after 300 signals without a stored reply',
      earlier: 0,
      hasReply: false,
      later: 300,
      expectedTime: 400,
    },
    { name: 'keeps live time without a stored reply', earlier: 0, hasReply: false, later: 1, expectedTime: 1 },
    { name: 'follows the newest row when it is a reply', earlier: 0, hasReply: true, later: 0, expectedTime: 2 },
  ])('one branch page: $name', async ({ earlier, hasReply, later, expectedTime }) => {
    const { thread } = await memory.branchThread({ threadId: 'root', branchPointMessageId: 'fork' });
    const at = (ms: number) => new Date(forkTime.getTime() + ms);
    await memory.saveMessages({ messages: [{ ...message('unrelated', 'root', at(1000)), role: 'assistant' }] });
    const rows = Array.from({ length: earlier }, (_, i) => message(`earlier-${i}`, thread.id, at(i + 2)));
    if (rows.length) await memory.saveMessages({ messages: rows });
    const first = { ...message('A', thread.id, forkTime), role: 'assistant' as const };
    if (hasReply) await memory.persistMessages([first], [first.id]);
    const signals = Array.from({ length: later }, (_, i) => ({
      ...message(`signal-${i}`, thread.id, at(i + 100)),
      role: 'signal' as const,
    }));
    if (signals.length) await memory.saveMessages({ messages: signals });

    const second = { ...message('B', thread.id, at(1)), role: 'assistant' as const };
    const pages = vi.spyOn(store, 'listMessages');
    await memory.persistMessages([second], [second.id]);
    expect(pages).toHaveBeenCalledTimes(1);
    expect(pages).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: thread.id,
        page: 0,
        perPage: 64,
        includeTotal: false,
        orderBy: { field: 'createdAt', direction: 'DESC' },
      }),
    );

    const stored = await store.listMessages({
      threadId: thread.id,
      perPage: false,
      orderBy: { field: 'createdAt', direction: 'ASC' },
    });
    const signalIds = signals.map(row => row.id);
    expect(stored.messages.map(row => row.id)).toEqual([
      ...rows.map(row => row.id),
      ...(hasReply ? ['A'] : []),
      ...(expectedTime === 1 ? ['B', ...signalIds] : [...signalIds, 'B']),
    ]);
    expect(stored.messages.find(row => row.id === 'B')!.createdAt).toEqual(at(expectedTime));
  });

  it('does not let message properties activate generated timestamp normalization', async () => {
    const branch = await memory.branchThread({ threadId: 'root', branchPointMessageId: 'fork' });
    const spoofed = Object.assign(message('aaa-spoofed', branch.thread.id, forkTime), {
      generatedMessageIds: ['aaa-spoofed'],
      [Symbol.for('mastra.generatedMessageIds')]: ['aaa-spoofed'],
    });

    await expect(memory.saveMessages({ messages: [spoofed] })).rejects.toMatchObject({
      id: 'BRANCH_MUTATION_CONFLICT',
    });
    expect((await store.listMessagesById({ messageIds: ['aaa-spoofed'] })).messages).toEqual([]);
  });

  it('retains ordinary explicit-only ordering outside a branch tree', async () => {
    await memory.createThread({ threadId: 'ordinary', resourceId });
    await memory.branchThread({ threadId: 'root', branchPointMessageId: 'fork' });
    const later = message('ordinary-later', 'ordinary', new Date('2026-01-01T00:02:00.000Z'));
    const earlier = message('ordinary-earlier', 'ordinary', new Date('2026-01-01T00:01:00.000Z'));

    await memory.saveMessages({ messages: [later, earlier] });

    expect((await store.listMessagesById({ messageIds: [later.id, earlier.id] })).messages).toHaveLength(2);
  });

  it('serializes a pre-branch mutation through branch snapshot revalidation', async () => {
    let releaseMutation!: () => void;
    let mutationReachedStorage!: () => void;
    let branchReachedLock!: () => void;
    const mutationAtStorage = new Promise<void>(resolve => {
      mutationReachedStorage = resolve;
    });
    const branchAtLock = new Promise<void>(resolve => {
      branchReachedLock = resolve;
    });
    const continueMutation = new Promise<void>(resolve => {
      releaseMutation = resolve;
    });
    const originalUpdate = store.updateMessages.bind(store);
    vi.spyOn(store, 'updateMessages').mockImplementationOnce(async input => {
      mutationReachedStorage();
      await continueMutation;
      return originalUpdate(input);
    });
    const originalLocks = (memory as any).withBranchMutationLocks.bind(memory);
    let lockCalls = 0;
    vi.spyOn(memory as any, 'withBranchMutationLocks').mockImplementation(
      async (keys: string[], operation: () => unknown) => {
        lockCalls += 1;
        if (lockCalls === 2) branchReachedLock();
        return originalLocks(keys, operation);
      },
    );

    const rewrite = memory.updateMessages({ messages: [{ id: 'fork', content: { content: 'rewritten' } }] });
    await mutationAtStorage;
    vi.spyOn(memory as any, 'generateId').mockReturnValue('losing-branch');
    const branch = memory.branchThread({ threadId: 'root', branchPointMessageId: 'fork' });
    await branchAtLock;
    releaseMutation();

    await expect(rewrite).resolves.toBeDefined();
    await expect(branch).rejects.toMatchObject({ id: expect.stringMatching(/^BRANCH_/) });
    expect(await store.getThreadById({ threadId: 'losing-branch' })).toBeNull();
  });

  it('serializes branch creation with root resource changes in either order', async () => {
    const rawRoot = (await store.getThreadById({ threadId: 'root' }))!;
    const originalLocks = (memory as any).withBranchMutationLocks.bind(memory);
    let releaseTransfer!: () => void;
    let transferReachedLock!: () => void;
    const transferAtLock = new Promise<void>(resolve => {
      transferReachedLock = resolve;
    });
    const continueTransfer = new Promise<void>(resolve => {
      releaseTransfer = resolve;
    });
    const lockSpy = vi
      .spyOn(memory as any, 'withBranchMutationLocks')
      .mockImplementationOnce(async (keys: string[], operation: () => unknown) => {
        transferReachedLock();
        await continueTransfer;
        return originalLocks(keys, operation);
      });

    const transfer = memory.saveThread({ thread: { ...rawRoot, resourceId: 'other-resource' } });
    await transferAtLock;
    await memory.branchThread({ threadId: 'root', branchPointMessageId: 'fork' });
    releaseTransfer();
    await expect(transfer).rejects.toMatchObject({ id: 'BRANCH_MUTATION_CONFLICT' });

    lockSpy.mockRestore();
    const secondMemory = new Memory({ storage: new InMemoryStore() });
    const secondStore = (await secondMemory.storage.getStore('memory'))!;
    await secondMemory.createThread({ threadId: 'root', resourceId });
    await secondMemory.saveMessages({ messages: [message('fork', 'root', forkTime)] });
    const secondRawRoot = (await secondStore.getThreadById({ threadId: 'root' }))!;
    const secondOriginalLocks = (secondMemory as any).withBranchMutationLocks.bind(secondMemory);
    vi.spyOn(secondMemory as any, 'generateId').mockReturnValue('losing-branch');
    let releaseBranch!: () => void;
    let branchReachedLock!: () => void;
    const branchAtLock = new Promise<void>(resolve => {
      branchReachedLock = resolve;
    });
    const continueBranch = new Promise<void>(resolve => {
      releaseBranch = resolve;
    });
    vi.spyOn(secondMemory as any, 'withBranchMutationLocks').mockImplementationOnce(
      async (keys: string[], operation: () => unknown) => {
        branchReachedLock();
        await continueBranch;
        return secondOriginalLocks(keys, operation);
      },
    );

    const secondBranch = secondMemory.branchThread({ threadId: 'root', branchPointMessageId: 'fork' });
    await branchAtLock;
    await expect(
      secondMemory.saveThread({ thread: { ...secondRawRoot, resourceId: 'other-resource' } }),
    ).resolves.toMatchObject({ resourceId: 'other-resource' });
    releaseBranch();
    await expect(secondBranch).rejects.toMatchObject({ id: expect.stringMatching(/^BRANCH_/) });
    expect(await secondStore.getThreadById({ threadId: 'losing-branch' })).toBeNull();
  });

  it('retries deletion when message ownership changes before locks are acquired', async () => {
    const originalListMessagesById = store.listMessagesById.bind(store);
    let releaseSnapshot!: () => void;
    let snapshotRead!: () => void;
    const snapshotReached = new Promise<void>(resolve => {
      snapshotRead = resolve;
    });
    const continueDelete = new Promise<void>(resolve => {
      releaseSnapshot = resolve;
    });
    vi.spyOn(store, 'listMessagesById').mockImplementationOnce(async input => {
      const stale = await originalListMessagesById(input);
      snapshotRead();
      await continueDelete;
      return stale;
    });

    const deletion = memory.deleteMessages(['fork']);
    await snapshotReached;
    await memory.updateThreadResourceId({ threadId: 'root', resourceId: 'moved-resource' });
    const movedFork = (await originalListMessagesById({ messageIds: ['fork'] })).messages[0]!;
    await store.updateMessages({ messages: [{ ...movedFork, resourceId: 'moved-resource' }] });
    expect((await store.getThreadById({ threadId: 'root' }))?.resourceId).toBe('moved-resource');
    expect((await originalListMessagesById({ messageIds: ['fork'] })).messages[0]?.resourceId).toBe('moved-resource');
    await memory.branchThread({ threadId: 'root', branchPointMessageId: 'fork' });
    releaseSnapshot();

    await expect(deletion).rejects.toMatchObject({ id: 'BRANCH_MUTATION_CONFLICT' });
    expect((await originalListMessagesById({ messageIds: ['fork'] })).messages).toHaveLength(1);
  });

  it('discovers descendant protections beyond the default thread page', async () => {
    let branchId = 0;
    vi.spyOn(memory as any, 'generateId').mockImplementation(() => `branch-${branchId++}`);
    for (let index = 0; index < 105; index += 1) {
      await memory.branchThread({ threadId: 'root', branchPointMessageId: 'fork' });
    }

    await expect(memory.deleteMessages(['fork'])).rejects.toMatchObject({ id: 'BRANCH_MUTATION_CONFLICT' });
    expect((await store.listMessagesById({ messageIds: ['fork'] })).messages).toHaveLength(1);
  });

  it('ignores malformed lineage metadata in unrelated resources during message mutations', async () => {
    await store.saveThread({
      thread: {
        id: 'unrelated-corrupt',
        resourceId: 'unrelated-resource',
        title: '',
        metadata: { [MASTRA_THREAD_BRANCH_METADATA_KEY]: { malformed: true } },
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });
    const leaf = message('ordinary-leaf', 'root', new Date(forkTime.getTime() + 1));

    await expect(memory.saveMessages({ messages: [leaf] })).resolves.toMatchObject({ messages: [leaf] });
    await expect(
      memory.updateMessages({ messages: [{ id: leaf.id, content: { content: 'updated' } }] }),
    ).resolves.toHaveLength(1);
    await expect(memory.deleteMessages([leaf.id])).resolves.toBeUndefined();
  });

  /**
   * Starts a branch of `threadId` and holds it inside its locks before the branch row exists: its first
   * read under the locks checks that the new thread ID is free.
   */
  async function holdBranchCreation(threadId: string, branchPointMessageId: string) {
    vi.spyOn(memory as any, 'generateId').mockReturnValue('held-branch');
    const originalGetThreadById = store.getThreadById.bind(store);
    const holding = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    vi.spyOn(store, 'getThreadById').mockImplementation(async input => {
      if (input.threadId === 'held-branch') {
        holding.resolve();
        await released.promise;
      }
      return originalGetThreadById(input);
    });
    const branch = memory.branchThread({ threadId, branchPointMessageId });
    await holding.promise;
    return { branch, release: () => released.resolve() };
  }

  /**
   * Starts `write` and resolves once it settles or asks for a lock held when this is called, whichever
   * comes first. Either way it has done everything it does before waiting on those locks.
   */
  async function startUntilBlockedOnHeldLocks<T>(write: () => Promise<T>): Promise<{ pending: Promise<T> }> {
    const mutexes = (Memory as unknown as { branchMutationMutexes: Map<string, { acquire: () => Promise<unknown> }> })
      .branchMutationMutexes;
    const blocked = Promise.withResolvers<void>();
    for (const mutex of mutexes.values()) {
      const acquire = mutex.acquire.bind(mutex);
      vi.spyOn(mutex, 'acquire').mockImplementation(() => {
        blocked.resolve();
        return acquire();
      });
    }
    const pending = write();
    await Promise.race([blocked.promise, pending.then(noop, noop)]);
    return { pending };
  }

  // A save to a thread outside any branch tree checks for branches under the thread lock that branch
  // creation also takes. Checking before taking it would miss this branch and overwrite the reply it forked at.
  it('rejects rewriting a reply that a branch created while the save waited for its lock forked at', async () => {
    await memory.createThread({ threadId: 'ordinary', resourceId });
    const reply = { ...message('reply', 'ordinary', new Date(forkTime.getTime() + 1)), role: 'assistant' as const };
    await persistGeneratedMessages(memory, { messages: [reply] }, [reply.id]);
    const storedReply = (await store.listMessagesById({ messageIds: [reply.id] })).messages[0]!;

    const { branch, release } = await holdBranchCreation('ordinary', reply.id);
    const laterStep = {
      ...reply,
      content: { format: 2 as const, parts: [...reply.content.parts, { type: 'text' as const, text: 'next step' }] },
    };
    const { pending: rewrite } = await startUntilBlockedOnHeldLocks(() =>
      persistGeneratedMessages(memory, { messages: [laterStep] }, [reply.id]),
    );
    release();

    const { thread: child } = await branch;
    await expect(rewrite).rejects.toMatchObject({ id: 'BRANCH_MUTATION_CONFLICT' });
    expect((await store.listMessagesById({ messageIds: [reply.id] })).messages[0]).toEqual(storedReply);
    const childHistory = await memory.recall({ threadId: child.id, resourceId, perPage: false });
    expect(childHistory.messages.find(item => item.id === reply.id)?.content.parts).toEqual(reply.content.parts);
  });

  // Every save takes the lock of its thread, which branch creation also takes: the row below lands in
  // the fork's prefix and must be refused after the branch exists. Without the save's thread lock it is
  // written first and the user's branch request fails instead ("The source thread changed ...").
  it('refuses a row placed before the branch point while the branch is being created', async () => {
    const { branch, release } = await holdBranchCreation('root', 'fork');
    const inserted = message('inserted', 'root', new Date(forkTime.getTime() - 1));
    const { pending: insert } = await startUntilBlockedOnHeldLocks(() => memory.saveMessages({ messages: [inserted] }));
    release();

    const { thread: child } = await branch;
    await expect(insert).rejects.toMatchObject({ id: 'BRANCH_MUTATION_CONFLICT' });
    expect((await store.listMessagesById({ messageIds: [inserted.id] })).messages).toEqual([]);
    const childHistory = await memory.recall({ threadId: child.id, resourceId, perPage: false });
    expect(childHistory.messages.map(item => item.id)).toEqual(['fork']);
  });

  // Two saves of one new generated reply at once (the step save and the turn-end save, or two workers):
  // the second must see the first's row under its lock and keep that row's place in the thread.
  it('keeps the first timestamp when two saves of one new reply race on a thread with no branches', async () => {
    await memory.createThread({ threadId: 'plain', resourceId });
    const first = { ...message('reply', 'plain', new Date(forkTime.getTime() + 10)), role: 'assistant' as const };
    const second = { ...first, createdAt: new Date(forkTime.getTime() + 20), content: longerContent(first) };

    await Promise.all([
      persistGeneratedMessages(memory, { messages: [first] }, [first.id]),
      persistGeneratedMessages(memory, { messages: [second] }, [second.id]),
    ]);

    const [stored] = (await store.listMessagesById({ messageIds: [first.id] })).messages;
    expect(stored!.createdAt).toEqual(first.createdAt);
    expect(stored!.content).toEqual(second.content);
  });

  // The same race in a thread with a branch: each save leaves its first locks for the branch path's
  // wider ones, so the second must read the rows again under those.
  it('keeps the first timestamp when two saves of one new reply race in a parent of a branch', async () => {
    await memory.branchThread({ threadId: 'root', branchPointMessageId: 'fork' });
    const first = { ...message('reply', 'root', new Date(forkTime.getTime() + 10)), role: 'assistant' as const };
    const second = { ...first, createdAt: new Date(forkTime.getTime() + 20), content: longerContent(first) };

    const [firstSaved] = await Promise.all([
      persistGeneratedMessages(memory, { messages: [first] }, [first.id]),
      persistGeneratedMessages(memory, { messages: [second] }, [second.id]),
    ]);

    const [stored] = (await store.listMessagesById({ messageIds: [first.id] })).messages;
    expect(stored!.createdAt).toEqual(firstSaved.messages[0]!.createdAt);
    expect(stored!.content).toEqual(second.content);
  });

  // A save to a branch leaves its first locks before it takes the lineage's, so it must read the threads
  // again under those. Here the branch is deleted in between (while the save computes its lineage lock keys,
  // which it does unlocked), and the save must not write into the deleted thread.
  it('refuses a save to a branch deleted between its first locks and the lineage locks', async () => {
    const branch = await memory.branchThread({ threadId: 'root', branchPointMessageId: 'fork' });
    const reply = {
      ...message('late-reply', branch.thread.id, new Date(forkTime.getTime() + 10)),
      role: 'assistant' as const,
    };
    const originalLockKeys = (memory as any).getBranchMutationThreadLockKeys.bind(memory);
    let deleted = false;
    vi.spyOn(memory as any, 'getBranchMutationThreadLockKeys').mockImplementation(async (...args: unknown[]) => {
      if (!deleted) {
        deleted = true;
        await memory.deleteThread(branch.thread.id);
      }
      return originalLockKeys(...args);
    });

    await expect(persistGeneratedMessages(memory, { messages: [reply] }, [reply.id])).rejects.toMatchObject({
      id: 'BRANCH_MUTATION_CONFLICT',
    });
    expect(deleted).toBe(true);
    expect(await store.getThreadById({ threadId: branch.thread.id })).toBeNull();
    expect((await store.listMessagesById({ messageIds: [reply.id] })).messages).toEqual([]);
  });

  it('allows leaf deletion and removes its physical rows', async () => {
    const branch = await memory.branchThread({ threadId: 'root', branchPointMessageId: 'fork' });
    await persistGeneratedMessages(memory, { messages: [message('child-tail', branch.thread.id, forkTime)] }, [
      'child-tail',
    ]);

    await memory.deleteThread(branch.thread.id);

    expect(await store.getThreadById({ threadId: branch.thread.id })).toBeNull();
    expect((await store.listMessagesById({ messageIds: ['child-tail'] })).messages).toEqual([]);
  });
});

describe('branching a thread while an agent run saves to it', () => {
  let llm: LLMock;

  beforeAll(async () => {
    llm = new LLMock({ port: 0 });
    await llm.start();
  });

  afterAll(async () => {
    await llm.stop();
  });

  // Observational Memory saves the run's growing reply at each step. A branch made from that reply
  // between two steps (here by the step's own tool, so on every engine) references it, and the next
  // save of the reply must not change what the branch forked from.
  for (const engine of ['normal', 'durable', 'evented'] as const) {
    it(`${engine}: a branch made between two steps keeps the reply it forked from`, async () => {
      llm.clearFixtures();
      llm.resetMatchCounts();
      let toolCalls = 0;
      llm.on({ endpoint: 'chat', predicate: () => toolCalls < 3 }, () => {
        toolCalls += 1;
        return { toolCalls: [{ id: `call_${toolCalls}`, name: 'lookup', arguments: { n: toolCalls } }] };
      });
      llm.on({ endpoint: 'chat' }, { content: 'done' });

      const storage = new InMemoryStore();
      const threadId = `running-${engine}`;
      const openai = createOpenAI({ apiKey: 'test', baseURL: `${llm.url}/v1` });
      const memory = new Memory({
        storage,
        options: {
          generateTitle: false,
          observationalMemory: {
            enabled: true,
            scope: 'thread',
            // Never called at these thresholds. A model instance would be stored in the in-memory OM record,
            // which branch creation cannot structuredClone (not yet investigated beyond that).
            observation: { model: 'openai/gpt-4o-mini', messageTokens: 500_000, bufferTokens: 1 / 5 },
            reflection: { observationTokens: 600_000 },
          },
        },
      });
      const store = (await storage.getStore('memory'))!;
      let forked: { childId: string; reply: MastraDBMessage } | undefined;
      const agent = new Agent({
        id: 'branching-run-agent',
        name: 'branching-run-agent',
        instructions: 'Look things up.',
        model: openai.chat('actor'),
        tools: {
          lookup: createTool({
            id: 'lookup',
            description: 'Look up a value.',
            inputSchema: z.object({ n: z.number() }),
            execute: async ({ n }) => {
              if (n === 2) {
                const { messages } = await store.listMessages({ threadId, perPage: false });
                const reply = messages.find(item => item.role === 'assistant')!;
                const branch = await memory.branchThread({ threadId, branchPointMessageId: reply.id });
                forked = { childId: branch.thread.id, reply: structuredClone(reply) };
              }
              return { value: n };
            },
          }),
        },
        memory,
      });
      const pubsub = new EventEmitterPubSub();
      const runningAgent =
        engine === 'normal'
          ? agent
          : engine === 'evented'
            ? createEventedAgent({ agent, pubsub })
            : createDurableAgent({ agent });
      const mastra = new Mastra({
        agents: { agent: runningAgent },
        storage,
        logger: false,
        ...(engine === 'evented' ? { pubsub } : {}),
      });
      await memory.createThread({ threadId, resourceId });

      try {
        const stream = await runningAgent.stream('Look up three values.', {
          memory: { thread: threadId, resource: resourceId },
          maxSteps: 5,
        });
        try {
          for await (const _chunk of stream.fullStream) {
            // drain
          }
        } catch {
          // The run stops when its next save is refused; what matters is what storage kept.
        }
      } finally {
        await mastra.stopWorkers();
      }

      expect(forked).toBeDefined();
      const { childId, reply } = forked!;
      expect(reply.content.parts.some(part => part.type === 'tool-invocation')).toBe(true);
      const [stored] = (await store.listMessagesById({ messageIds: [reply.id] })).messages;
      expect(stored).toEqual(reply);
      const childHistory = await memory.recall({ threadId: childId, resourceId, perPage: false });
      expect(childHistory.messages.find(item => item.id === reply.id)).toEqual(reply);
    });
  }
});
