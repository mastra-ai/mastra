import type { MastraDBMessage } from '@mastra/core/agent';
import { InMemoryStore } from '@mastra/core/storage';
import type { MastraVector } from '@mastra/core/vector';
import { beforeEach, describe, expect, it } from 'vitest';

import { Memory } from './index';

type Hit = { id: string; score: number; metadata: Record<string, unknown> };

/** A vector store that returns the given hits for every query. */
function stubVector(hits: () => Hit[]) {
  return {
    id: 'recall-include-vector',
    async createIndex() {},
    async listIndexes() {
      return ['memory_messages_3'];
    },
    async describeIndex() {
      return { dimension: 3, metric: 'cosine', count: hits().length };
    },
    async upsert({ ids }: { ids: string[] }) {
      return ids;
    },
    async query() {
      return hits();
    },
    async deleteVectors() {},
  } as unknown as MastraVector;
}

const embedder = {
  specificationVersion: 'v1' as const,
  provider: 'test',
  modelId: 'recall-include',
  maxEmbeddingsPerCall: 256,
  supportsParallelCalls: true,
  async doEmbed({ values }: { values: string[] }) {
    return { embeddings: values.map(() => [1, 0, 0]) };
  },
};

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
  let hits: Hit[];

  const message = (id: string, minute: number, thread = threadId): MastraDBMessage =>
    ({
      id,
      role: minute % 2 === 0 ? 'assistant' : 'user',
      threadId: thread,
      resourceId,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute)),
      content: { format: 2, parts: [{ type: 'text', text: id }] },
    }) as MastraDBMessage;

  /** Reads through semantic recall scoped to the whole resource, so vector hits may come from any thread. */
  const resourceScopedReader = () =>
    new Memory({
      storage,
      vector: stubVector(() => hits),
      embedder: embedder as any,
      options: { semanticRecall: { scope: 'resource', topK: 5, messageRange: 0 } },
    });

  beforeEach(async () => {
    storage = new InMemoryStore();
    hits = [];
    // Written without semantic recall so saving does not embed.
    memory = new Memory({ storage });
    for (const id of [threadId, 'other']) {
      await memory.saveThread({
        thread: { id, resourceId, title: id, metadata: {}, createdAt: new Date(), updatedAt: new Date() },
      });
    }
    await memory.saveMessages({
      messages: [
        ...[1, 2, 3, 4, 5, 6].map(n => message(`m${n}`, n)),
        message('o0', 0, 'other'),
        message('o1', 1, 'other'),
        message('o2', 2, 'other'),
      ],
    });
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

  // The caller is authorized for the recalled thread only. Resource-scoped semantic recall
  // widens what vector hits may bring in, and must not widen what a caller can name by id.
  it.each([
    { name: 'default memory', reader: () => memory },
    { name: 'resource-scoped semantic recall', reader: resourceScopedReader },
  ])('leaves out an included message, and its context, from another thread ($name)', async ({ reader }) => {
    const query = {
      resourceId,
      perPage: 1,
      orderBy: { field: 'createdAt' as const, direction: 'DESC' as const },
      include: [{ id: 'o1', withPreviousMessages: 1, withNextMessages: 1 }, { id: 'm2' }],
    };

    expect((await reader().recall({ ...query, threadId })).messages.map(m => m.id)).toEqual(['m2', 'm6']);

    // The same holds for the root of a branch and for the branch itself.
    const { thread: branch } = await memory.branchThread({ threadId, branchPointMessageId: 'm3' });
    await memory.saveMessages({ messages: [message('b7', 7, branch.id)] });
    expect((await reader().recall({ ...query, threadId })).messages.map(m => m.id)).toEqual(['m2', 'm6']);
    expect((await reader().recall({ ...query, threadId: branch.id })).messages.map(m => m.id)).toEqual(['m2', 'b7']);
  });

  it('keeps a vector hit from another thread under resource scope, even when the caller also includes it', async () => {
    hits = [{ id: 'v-o1', score: 1, metadata: { message_id: 'o1', thread_id: 'other', resource_id: resourceId } }];

    const recalled = await resourceScopedReader().recall({
      threadId,
      resourceId,
      perPage: 1,
      orderBy: { field: 'createdAt', direction: 'DESC' },
      vectorSearchString: 'o1',
      include: [{ id: 'o1' }],
    });

    expect(recalled.messages.map(m => m.id)).toEqual(['o1', 'm6']);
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

  it('includes messages when history is limited by tokens and no page size is given', async () => {
    const reader = new Memory({ storage, options: { messageHistory: { maxTokens: 60 } } });
    const window = (await reader.recall({ threadId, resourceId })).messages.map(m => m.id);

    const recalled = await reader.recall({ threadId, resourceId, include: [{ id: 'm1' }, { id: 'o1' }] });

    expect(window.length).toBeGreaterThan(0);
    expect(window).not.toContain('m1');
    expect(recalled.messages.map(m => m.id)).toEqual(['m1', ...window]);
  });
});
