import { AsyncLocalStorage } from 'node:async_hooks';
import { describe, expect, it, beforeEach } from 'vitest';
import { MASTRA_THREAD_BRANCH_METADATA_KEY, MASTRA_THREAD_BRANCH_STATE_METADATA_KEY } from '../../../memory/branching';
import type { MastraDBMessage, StorageThreadType } from '../../../memory/types';
import { setRunFenceContext } from '../../run-fencing';
import type { RunFence, RunFenceScope } from '../../run-fencing';
import type { StorageListThreadsInput } from '../../types';
import { InMemoryDB } from '../inmemory-db';
import { InMemoryMemory } from './inmemory';

// This mirrors createMessagesListIncludeResourceScopeTest in @internal/storage-test-utils.
// @mastra/core cannot depend on that package, because it would make the workspace
// dependency graph circular, so the same contract is asserted here by hand.

const makeMessage = ({
  id,
  threadId,
  resourceId,
  text,
  minute,
}: {
  id: string;
  threadId: string;
  resourceId: string;
  text: string;
  minute: number;
}): MastraDBMessage =>
  ({
    id,
    threadId,
    resourceId,
    role: 'user',
    type: 'text',
    createdAt: new Date(Date.UTC(2024, 0, 1, 0, minute)),
    content: { format: 2, parts: [{ type: 'text', text }] },
  }) as MastraDBMessage;

describe('InMemoryMemory listMessages include resource scope', () => {
  let store: InMemoryMemory;

  beforeEach(async () => {
    store = new InMemoryMemory({ db: new InMemoryDB() });
    await store.saveMessages({
      messages: [
        // resource-a owns thread-a1 and thread-a2.
        makeMessage({ id: 'a1', threadId: 'thread-a1', resourceId: 'resource-a', text: 'a first', minute: 0 }),
        makeMessage({ id: 'a2', threadId: 'thread-a1', resourceId: 'resource-a', text: 'a target', minute: 1 }),
        makeMessage({ id: 'a3', threadId: 'thread-a1', resourceId: 'resource-a', text: 'a last', minute: 2 }),
        makeMessage({ id: 'a4', threadId: 'thread-a2', resourceId: 'resource-a', text: 'a other thread', minute: 3 }),
        // resource-b owns thread-b1.
        makeMessage({ id: 'b1', threadId: 'thread-b1', resourceId: 'resource-b', text: 'b message', minute: 4 }),
      ],
    });
  });

  it('does not return messages owned by another resource', async () => {
    const result = await store.listMessages({
      threadId: 'thread-b1',
      resourceId: 'resource-b',
      include: [{ id: 'a2', withPreviousMessages: 2, withNextMessages: 2 }],
    });

    expect(result.messages.map(message => message.id)).toEqual(['b1']);
  });

  it.each([
    ['still returns a cross-thread include from the same resource', 'thread-a2', 'resource-a', 'a4'],
    ['keeps an empty resourceId in listMessages unscoped, like its main query', 'thread-b1', '', 'b1'],
  ] as const)('%s', async (_title, threadId, resourceId, value) => {
    const result = await store.listMessages({
      threadId,
      resourceId,
      include: [{ id: 'a2', withPreviousMessages: 1, withNextMessages: 1 }],
    });

    expect(result.messages.map(message => message.id)).toEqual(['a1', 'a2', 'a3', value]);
  });

  it('does not return another resource on the semantic recall fast path', async () => {
    const result = await store.listMessages({
      threadId: 'thread-b1',
      resourceId: 'resource-b',
      perPage: 0,
      include: [{ id: 'a2', withPreviousMessages: 2, withNextMessages: 2 }],
    });

    expect(result.messages).toEqual([]);
  });

  it('keeps cross-resource includes when no resourceId is given', async () => {
    const result = await store.listMessages({
      threadId: 'thread-b1',
      include: [{ id: 'a2', withPreviousMessages: 1, withNextMessages: 1 }],
    });

    expect(result.messages.map(message => message.id)).toEqual(['a1', 'a2', 'a3', 'b1']);
  });

  it('reads the context window from the thread that owns the target message', async () => {
    // The include entry names a thread that the target message does not belong to.
    // The window must still come from the target message's own thread.
    const result = await store.listMessages({
      threadId: 'thread-a2',
      resourceId: 'resource-a',
      include: [{ id: 'a2', threadId: 'thread-b1', withPreviousMessages: 1, withNextMessages: 1 }],
    });

    expect(result.messages.map(message => message.id)).toEqual(['a1', 'a2', 'a3', 'a4']);
  });

  it('does not return messages owned by another resource from listMessagesByResourceId', async () => {
    const result = await store.listMessagesByResourceId({
      resourceId: 'resource-b',
      include: [{ id: 'a2', withPreviousMessages: 2, withNextMessages: 2 }],
    });

    expect(result.messages.map(message => message.id)).toEqual(['b1']);
  });

  it('does not return another resource from listMessagesByResourceId on the fast path', async () => {
    const result = await store.listMessagesByResourceId({
      resourceId: 'resource-b',
      perPage: 0,
      include: [{ id: 'a2', withPreviousMessages: 2, withNextMessages: 2 }],
    });

    expect(result.messages).toEqual([]);
  });

  it('returns the include context window from listMessagesByResourceId', async () => {
    const result = await store.listMessagesByResourceId({
      resourceId: 'resource-a',
      perPage: 0,
      include: [{ id: 'a2', withPreviousMessages: 1, withNextMessages: 1 }],
    });

    expect(result.messages.map(message => message.id)).toEqual(['a1', 'a2', 'a3']);
  });

  it('treats an empty resourceId in listMessagesByResourceId as a real scope', async () => {
    // The main query of listMessagesByResourceId compares the resourceId exactly, so an
    // empty string selects nothing. The include lookup must not be looser than that.
    const result = await store.listMessagesByResourceId({
      resourceId: '',
      include: [{ id: 'a2', withPreviousMessages: 2, withNextMessages: 2 }],
    });

    expect(result.messages).toEqual([]);
  });
});

describe('InMemoryMemory listMessages hasMore with include and a date filter', () => {
  let store: InMemoryMemory;
  const ids = Array.from({ length: 10 }, (_, minute) => `m${minute}`);
  // The filter keeps m4..m9; m0..m3 are outside it.
  const dateRange = { start: new Date(Date.UTC(2024, 0, 1, 0, 4)) };

  beforeEach(async () => {
    store = new InMemoryMemory({ db: new InMemoryDB() });
    await store.saveMessages({
      messages: ids.map((id, minute) =>
        makeMessage({ id, threadId: 'thread-1', resourceId: 'resource-1', text: id, minute }),
      ),
    });
  });

  it('reports more pages when include adds messages from outside the filter', async () => {
    const result = await store.listMessages({
      threadId: 'thread-1',
      perPage: 2,
      page: 0,
      filter: { dateRange },
      include: ['m0', 'm1', 'm2', 'm3'].map(id => ({ id })),
    });

    expect(result.total).toBe(6);
    expect(result.messages.map(message => message.id)).toEqual(['m0', 'm1', 'm2', 'm3', 'm4', 'm5']);
    expect(result.hasMore).toBe(true);
  });

  it('reports no more pages on the last page when include adds a message from outside the filter', async () => {
    const result = await store.listMessages({
      threadId: 'thread-1',
      perPage: 2,
      page: 2,
      filter: { dateRange },
      include: [{ id: 'm0' }],
    });

    expect(result.total).toBe(6);
    expect(result.messages.map(message => message.id)).toEqual(['m0', 'm8', 'm9']);
    expect(result.hasMore).toBe(false);
  });

  it('reports no more pages when include returns every filtered message', async () => {
    const result = await store.listMessages({
      threadId: 'thread-1',
      perPage: 2,
      page: 0,
      filter: { dateRange },
      include: ['m6', 'm7', 'm8', 'm9'].map(id => ({ id })),
    });

    expect(result.messages.map(message => message.id)).toEqual(['m4', 'm5', 'm6', 'm7', 'm8', 'm9']);
    expect(result.hasMore).toBe(false);
  });
});

describe('InMemoryMemory updateThread partial updates', () => {
  it('leaves the stored title alone when only metadata is provided', async () => {
    const memory = new InMemoryMemory({ db: new InMemoryDB() });
    await memory.saveThread({
      thread: {
        id: 'thread-1',
        resourceId: 'resource-1',
        title: 'Generated title',
        metadata: { a: 1 },
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });

    const updated = await memory.updateThread({ id: 'thread-1', metadata: { b: 2 } });

    expect(updated.title).toBe('Generated title');
    expect(updated.metadata).toEqual({ a: 1, b: 2 });
  });
});

describe('InMemoryMemory swapBufferedReflectionToActive under a takeover', () => {
  const scopes = new AsyncLocalStorage<RunFenceScope | undefined>();
  const context = setRunFenceContext({ current: () => scopes.getStore(), run: (s, f) => scopes.run(s, f) });
  const inFence = <T>(fence: RunFence, fn: () => T): T => context.run({ fenceFor: () => fence }, fn);
  const bufferReflection = (memory: InMemoryMemory, id: string, reflection: string) =>
    memory.updateBufferedReflection({
      id,
      reflection,
      tokenCount: 1,
      inputTokenCount: 1,
      reflectedObservationLineCount: 0,
    });

  it('keeps a reflection the new owner buffers while a superseded swap is in flight', async () => {
    const memory = new InMemoryMemory({ db: new InMemoryDB() });
    const fenceA = { runId: 'run-1', generation: 1, ownerId: 'owner-a' };
    const fenceB = { runId: 'run-1', generation: 2, ownerId: 'owner-b' };
    await memory.raiseRunFence(fenceA);
    const record = await memory.initializeObservationalMemory({
      threadId: null,
      resourceId: 'resource-1',
      scope: 'resource',
      config: { observationThreshold: 5000, reflectionThreshold: 40000 },
    });
    await inFence(fenceA, () => bufferReflection(memory, record.id, 'a reflection'));

    // Start A's swap, then take over and buffer as B before the swap settles.
    const swap = inFence(fenceA, () => memory.swapBufferedReflectionToActive({ currentRecord: record, tokenCount: 1 }));
    const takeover = memory.raiseRunFence(fenceB);
    const write = inFence(fenceB, () => bufferReflection(memory, record.id, 'b reflection'));
    await Promise.all([swap, takeover, write]);

    const history = await memory.getObservationalMemoryHistory(null, 'resource-1');
    expect(history.find(r => r.id === record.id)?.bufferedReflection).toBe('b reflection');
  });
});

describe('InMemoryMemory swapBufferedReflectionToActive bufferedReflectionVerified', () => {
  const resourceId = 'resource-1';

  async function setup() {
    const memory = new InMemoryMemory({ db: new InMemoryDB() });
    const initial = await memory.initializeObservationalMemory({
      threadId: null,
      resourceId,
      scope: 'resource',
      config: { observationThreshold: 5000, reflectionThreshold: 40000 },
    });
    await memory.updateBufferedReflection({
      id: initial.id,
      reflection: 'a reflection',
      tokenCount: 1,
      inputTokenCount: 1,
      reflectedObservationLineCount: 0,
    });
    const live = await memory.getObservationalMemory(null, resourceId);
    if (!live) throw new Error('expected an observational memory head');
    return { memory, live };
  }

  async function expectReadsUnmarked(memory: InMemoryMemory) {
    const head = await memory.getObservationalMemory(null, resourceId);
    expect(head?.bufferedReflectionVerified).toBeUndefined();
    const history = await memory.getObservationalMemoryHistory(null, resourceId);
    expect(history.length).toBe(2);
    for (const record of history) {
      expect(record.bufferedReflectionVerified).toBeUndefined();
    }
  }

  it('marks the successor when the caller passes the live stored record', async () => {
    const { memory, live } = await setup();
    // getObservationalMemory hands out the stored object itself.
    expect(await memory.getObservationalMemory(null, resourceId)).toBe(live);

    const next = await memory.swapBufferedReflectionToActive({ currentRecord: live, tokenCount: 1 });

    expect(next.id).not.toBe(live.id);
    expect(next.activeObservations).toBe('a reflection');
    expect(next.bufferedReflectionVerified).toBe(true);
    await expectReadsUnmarked(memory);
    const retired = (await memory.getObservationalMemoryHistory(null, resourceId)).find(r => r.id === live.id);
    expect(retired?.supersededBy).toBe(next.id);
    expect(retired?.bufferedReflection).toBeUndefined();
    expect(retired?.reflectedObservationLineCount).toBeUndefined();
  });

  it('marks the successor when the caller passes a copied snapshot with its buffered reflection', async () => {
    const { memory, live } = await setup();
    const snapshot = structuredClone(live);

    const next = await memory.swapBufferedReflectionToActive({ currentRecord: snapshot, tokenCount: 1 });

    expect(next.id).not.toBe(live.id);
    expect(next.bufferedReflectionVerified).toBe(true);
    await expectReadsUnmarked(memory);
  });

  it('leaves the successor unmarked when the snapshot carries no buffered reflection', async () => {
    const { memory, live } = await setup();
    const { bufferedReflection: _omitted, ...unchecked } = structuredClone(live);

    const next = await memory.swapBufferedReflectionToActive({ currentRecord: unchecked, tokenCount: 1 });

    expect(next.id).not.toBe(live.id);
    expect(next.activeObservations).toBe('a reflection');
    expect(next.bufferedReflectionVerified).toBeUndefined();
    await expectReadsUnmarked(memory);
  });

  it('leaves the head unmarked when a retry targets the superseded record', async () => {
    const { memory, live } = await setup();
    const snapshot = structuredClone(live);
    const next = await memory.swapBufferedReflectionToActive({ currentRecord: snapshot, tokenCount: 1 });

    const again = await memory.swapBufferedReflectionToActive({ currentRecord: snapshot, tokenCount: 1 });

    expect(again.id).toBe(next.id);
    expect(again.bufferedReflectionVerified).toBeUndefined();
    await expectReadsUnmarked(memory);
  });
});

describe('InMemoryMemory listThreads ties on the sort field', () => {
  it.each([
    {
      direction: 'ASC' as const,
      pages: [
        ['a', 'b'],
        ['c', 'd'],
      ],
    },
    {
      direction: 'DESC' as const,
      pages: [
        ['d', 'c'],
        ['b', 'a'],
      ],
    },
  ])('pages threads with the same createdAt in id order ($direction)', async ({ direction, pages }) => {
    const memory = new InMemoryMemory({ db: new InMemoryDB() });
    const createdAt = new Date('2026-01-01T00:00:00.000Z');
    for (const id of ['d', 'b', 'a', 'c']) {
      await memory.saveThread({ thread: { id, resourceId: 'resource', title: id, createdAt, updatedAt: createdAt } });
    }

    const read = async (page: number) =>
      (
        await memory.listThreads({
          filter: { resourceId: 'resource' },
          page,
          perPage: 2,
          orderBy: { field: 'createdAt', direction },
        })
      ).threads.map(thread => thread.id);

    expect([await read(0), await read(1)]).toEqual(pages);
  });
});

// The internal fast path @mastra/memory uses for an ordinary finite page: it excludes the rows a
// pending branch hides, so the caller can answer with one storage read instead of listing the
// pending branches first. The public `listThreads` contract is unchanged and still returns them.
describe('InMemoryMemory threads without pending branches', () => {
  const resourceId = 'resource';
  const branchStateKey = MASTRA_THREAD_BRANCH_STATE_METADATA_KEY;
  let memory: InMemoryMemory;

  beforeEach(() => {
    memory = new InMemoryMemory({ db: new InMemoryDB() });
  });

  const atMinute = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute));

  const save = async (
    id: string,
    {
      metadata,
      minute,
      resource = resourceId,
    }: { metadata?: Record<string, unknown> | null; minute: number; resource?: string },
  ) => {
    const thread = {
      id,
      resourceId: resource,
      title: id,
      createdAt: atMinute(minute),
      updatedAt: atMinute(minute),
      ...(metadata !== undefined && { metadata }),
    };
    // A store can surface a row whose metadata column is NULL; keep that shape here too.
    await memory.saveThread({ thread: thread as StorageThreadType });
  };

  const list = (args: StorageListThreadsInput) => memory.__mastraListThreadsWithoutPendingBranches(args);

  const pageOf = async (args: StorageListThreadsInput) => {
    const result = await list(args);
    if (!result) throw new Error('the built-in store must answer the fast path');
    return result;
  };

  it('keeps every thread without a pending branch and hides the pending ones', async () => {
    await save('plain', { minute: 0 });
    await save('empty', { minute: 1, metadata: {} });
    await save('null-metadata', { minute: 2, metadata: null });
    await save('ready', { minute: 3, metadata: { [branchStateKey]: 'ready' } });
    await save('nested-pending', {
      minute: 4,
      metadata: { [MASTRA_THREAD_BRANCH_METADATA_KEY]: { state: 'pending' } },
    });
    await save('pending', { minute: 5, metadata: { [branchStateKey]: 'pending' } });

    const page = await pageOf({
      filter: { resourceId },
      page: 0,
      perPage: 10,
      orderBy: { field: 'createdAt', direction: 'ASC' },
    });

    expect(page.threads.map(thread => thread.id)).toEqual([
      'plain',
      'empty',
      'null-metadata',
      'ready',
      // Only the top-level key marks a branch pending; the memory layer still defends itself
      // against a row whose nested state says pending.
      'nested-pending',
    ]);
    expect(page).toMatchObject({ total: 5, page: 0, perPage: 10, hasMore: false });
  });

  it('returns the requested page when pending branches fall before, inside and after it', async () => {
    await save('v0', { minute: 0 });
    await save('v1', { minute: 1 });
    await save('p2', { minute: 2, metadata: { [branchStateKey]: 'pending' } });
    await save('v3', { minute: 3 });
    await save('p4', { minute: 4, metadata: { [branchStateKey]: 'pending' } });
    await save('v5', { minute: 5 });
    await save('v6', { minute: 6 });

    const first = await pageOf({
      filter: { resourceId },
      page: 0,
      perPage: 3,
      orderBy: { field: 'createdAt', direction: 'ASC' },
    });
    const second = await pageOf({
      filter: { resourceId },
      page: 1,
      perPage: 3,
      orderBy: { field: 'createdAt', direction: 'ASC' },
    });

    expect(first.threads.map(thread => thread.id)).toEqual(['v0', 'v1', 'v3']);
    expect(first).toMatchObject({ total: 5, page: 0, perPage: 3, hasMore: true });
    expect(second.threads.map(thread => thread.id)).toEqual(['v5', 'v6']);
    expect(second).toMatchObject({ total: 5, page: 1, perPage: 3, hasMore: false });
  });

  it('hides a pending branch that sorts first', async () => {
    await save('p0', { minute: 0, metadata: { [branchStateKey]: 'pending' } });
    await save('v1', { minute: 1 });
    await save('v2', { minute: 2 });

    const first = await pageOf({
      filter: { resourceId },
      page: 0,
      perPage: 1,
      orderBy: { field: 'createdAt', direction: 'ASC' },
    });
    const second = await pageOf({
      filter: { resourceId },
      page: 1,
      perPage: 1,
      orderBy: { field: 'createdAt', direction: 'ASC' },
    });

    expect(first.threads.map(thread => thread.id)).toEqual(['v1']);
    expect(first).toMatchObject({ total: 2, hasMore: true });
    expect(second.threads.map(thread => thread.id)).toEqual(['v2']);
    expect(second).toMatchObject({ total: 2, hasMore: false });
  });

  it('returns every visible thread when the caller asks for all of them', async () => {
    await save('v0', { minute: 0 });
    await save('p1', { minute: 1, metadata: { [branchStateKey]: 'pending' } });
    await save('v2', { minute: 2 });

    const page = await pageOf({
      filter: { resourceId },
      page: 0,
      perPage: false,
      orderBy: { field: 'createdAt', direction: 'ASC' },
    });

    expect(page.threads.map(thread => thread.id)).toEqual(['v0', 'v2']);
    expect(page).toMatchObject({ total: 2, hasMore: false });
  });

  it('ANDs the resource and positive metadata filters with the pending exclusion', async () => {
    await save('keep', { minute: 0, metadata: { team: 'a' } });
    await save('other-team', { minute: 1, metadata: { team: 'b' } });
    await save('no-metadata', { minute: 2 });
    await save('pending-a', { minute: 3, metadata: { team: 'a', [branchStateKey]: 'pending' } });
    await save('foreign', { minute: 4, metadata: { team: 'a' }, resource: 'other-resource' });
    await save('foreign-pending', {
      minute: 5,
      metadata: { team: 'a', [branchStateKey]: 'pending' },
      resource: 'other-resource',
    });

    const page = await pageOf({ filter: { resourceId, metadata: { team: 'a' } }, page: 0, perPage: 10 });

    expect(page.threads.map(thread => thread.id)).toEqual(['keep']);
    expect(page).toMatchObject({ total: 1, hasMore: false });
  });

  it.each([
    {
      field: 'createdAt' as const,
      direction: 'ASC' as const,
      pages: [
        ['a', 'b'],
        ['c', 'd'],
      ],
    },
    {
      field: 'createdAt' as const,
      direction: 'DESC' as const,
      pages: [
        ['d', 'c'],
        ['b', 'a'],
      ],
    },
    {
      field: 'updatedAt' as const,
      direction: 'ASC' as const,
      pages: [
        ['a', 'b'],
        ['c', 'd'],
      ],
    },
    {
      field: 'updatedAt' as const,
      direction: 'DESC' as const,
      pages: [
        ['d', 'c'],
        ['b', 'a'],
      ],
    },
  ])('orders threads tied on $field by id ($direction)', async ({ field, direction, pages }) => {
    for (const id of ['d', 'b', 'a', 'c']) {
      await save(id, { minute: 0 });
    }
    await save('pending-tie', { minute: 0, metadata: { [branchStateKey]: 'pending' } });

    const read = async (page: number) =>
      (
        await pageOf({
          filter: { resourceId },
          page,
          perPage: 2,
          orderBy: { field, direction },
        })
      ).threads.map(thread => thread.id);

    expect([await read(0), await read(1)]).toEqual(pages);
  });

  it('leaves the public listThreads contract that returns pending branches alone', async () => {
    await save('plain', { minute: 0 });
    await save('pending', { minute: 1, metadata: { [branchStateKey]: 'pending' } });

    const result = await memory.listThreads({ filter: { resourceId }, page: 0, perPage: 10 });

    // Default order is newest first, and the pending row is returned like any other.
    expect(result.threads.map(thread => thread.id)).toEqual(['pending', 'plain']);
    expect(result.total).toBe(2);
  });

  it('answers undefined for a subclass so the caller keeps its general algorithm', async () => {
    class CustomInMemoryMemory extends InMemoryMemory {}
    const custom = new CustomInMemoryMemory({ db: new InMemoryDB() });

    await expect(custom.__mastraListThreadsWithoutPendingBranches({ filter: { resourceId } })).resolves.toBeUndefined();
  });
});
