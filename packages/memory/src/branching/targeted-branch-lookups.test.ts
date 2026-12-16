import {
  MASTRA_THREAD_BRANCH_METADATA_KEY,
  MASTRA_THREAD_BRANCH_PARENT_METADATA_KEY,
  MASTRA_THREAD_BRANCH_STATE_METADATA_KEY,
} from '@mastra/core/memory';
import type { MastraDBMessage } from '@mastra/core/memory';
import { getThreadBranchAuthorizationCandidates, inspectThreadBranchState } from '@mastra/core/memory/internal';
import { InMemoryStore } from '@mastra/core/storage';
import type { MemoryStorage, StorageListThreadsInput } from '@mastra/core/storage';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Memory } from '../index';

const resourceId = 'scan-resource';
const otherResourceId = 'other-resource';
const forkTime = new Date('2026-01-01T00:00:00.000Z');

function message(id: string, threadId: string, createdAt: Date, owner = resourceId): MastraDBMessage {
  return {
    id,
    threadId,
    resourceId: owner,
    role: 'user',
    type: 'text',
    content: { format: 2, parts: [{ type: 'text', text: id }] },
    createdAt,
  };
}

// Branch bookkeeping finds a thread's branches through the indexed parent/state metadata keys, so
// it never loads a resource's (or every resource's) thread list to look for them.
describe('branch bookkeeping uses targeted thread lookups', () => {
  let memory: Memory;
  let store: MemoryStorage;
  let untargetedListCalls: StorageListThreadsInput[];

  beforeEach(async () => {
    memory = new Memory({ storage: new InMemoryStore() });
    store = (await memory.storage.getStore('memory'))!;
    await memory.createThread({ threadId: 'root', resourceId });
    await memory.saveMessages({ messages: [message('fork', 'root', forkTime)] });
    await memory.createThread({ threadId: 'plain', resourceId });
    await memory.createThread({ threadId: 'foreign', resourceId: otherResourceId });
    await memory.saveMessages({
      messages: [message('foreign-msg', 'foreign', forkTime, otherResourceId)],
    });

    untargetedListCalls = [];
    const listThreads = store.listThreads.bind(store);
    vi.spyOn(store, 'listThreads').mockImplementation(async input => {
      const metadata = input.filter?.metadata ?? {};
      const targeted =
        input.filter?.resourceId !== undefined &&
        (MASTRA_THREAD_BRANCH_PARENT_METADATA_KEY in metadata || MASTRA_THREAD_BRANCH_STATE_METADATA_KEY in metadata);
      if (!targeted) untargetedListCalls.push(input);
      return listThreads(input);
    });
  });

  it('recalls an ordinary thread without listing threads', async () => {
    await memory.branchThread({ threadId: 'root', branchPointMessageId: 'fork' });
    untargetedListCalls.length = 0;

    await memory.recall({ threadId: 'plain', resourceId });
    await memory.recall({ threadId: 'plain' });

    expect(untargetedListCalls).toEqual([]);
  });

  it('recalls a branch and lists its children without listing threads', async () => {
    const branch = await memory.branchThread({ threadId: 'root', branchPointMessageId: 'fork' });
    untargetedListCalls.length = 0;

    const recalled = await memory.recall({ threadId: branch.thread.id });
    const children = await memory.listBranches({ threadId: 'root' });

    expect(recalled.messages.map(m => m.id)).toEqual(['fork']);
    expect(children.branches.map(child => child.thread.id)).toEqual([branch.thread.id]);
    expect(untargetedListCalls).toEqual([]);
  });

  it('saves, updates, moves and deletes threads without listing threads', async () => {
    await memory.branchThread({ threadId: 'root', branchPointMessageId: 'fork' });
    untargetedListCalls.length = 0;

    await memory.saveMessages({ messages: [message('later', 'plain', new Date(forkTime.getTime() + 1))] });
    await memory.updateThread({ id: 'plain', title: 'renamed' });
    await memory.updateThreadResourceId({ threadId: 'plain', resourceId: 'moved-resource' });
    await memory.deleteThread('plain');

    expect(untargetedListCalls).toEqual([]);
  });

  it('still refuses to delete a thread that has branches', async () => {
    await memory.branchThread({ threadId: 'root', branchPointMessageId: 'fork' });

    await expect(memory.deleteThread('root')).rejects.toMatchObject({ id: 'BRANCH_MUTATION_CONFLICT' });
    expect(untargetedListCalls).toEqual([]);
  });

  it('still refuses to move a thread with branches to another resource', async () => {
    await memory.branchThread({ threadId: 'root', branchPointMessageId: 'fork' });

    await expect(
      memory.updateThreadResourceId({ threadId: 'root', resourceId: otherResourceId }),
    ).rejects.toMatchObject({ id: 'BRANCH_MUTATION_CONFLICT' });
    expect(untargetedListCalls).toEqual([]);
  });

  it('still refuses to delete or rewrite a message a branch shares', async () => {
    await memory.branchThread({ threadId: 'root', branchPointMessageId: 'fork' });
    untargetedListCalls.length = 0;

    await expect(memory.deleteMessages(['fork'])).rejects.toMatchObject({ id: 'BRANCH_MUTATION_CONFLICT' });
    await expect(
      memory.saveMessages({
        messages: [
          { ...message('fork', 'root', forkTime), content: { format: 2, parts: [{ type: 'text', text: 'x' }] } },
        ],
      }),
    ).rejects.toMatchObject({ id: 'BRANCH_MUTATION_CONFLICT' });
    expect(untargetedListCalls).toEqual([]);
  });

  it('pages branches created in the same millisecond in creation-then-ID order', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-02-01T00:00:00.000Z') });
    try {
      const ids: string[] = [];
      for (let index = 0; index < 12; index += 1) {
        ids.push((await memory.branchThread({ threadId: 'root', branchPointMessageId: 'fork' })).thread.id);
      }
      ids.sort((left, right) => left.localeCompare(right));

      const pages = [];
      for (let page = 0; page < 3; page += 1) {
        pages.push(await memory.listBranches({ threadId: 'root', page, perPage: 5 }));
      }

      expect(pages.flatMap(result => result.branches.map(branch => branch.thread.id))).toEqual(ids);
      expect(pages.map(result => [result.total, result.hasMore])).toEqual([
        [12, true],
        [12, true],
        [12, false],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads only the requested page of a thread with many branches', async () => {
    for (let index = 0; index < 12; index += 1) {
      await memory.branchThread({ threadId: 'root', branchPointMessageId: 'fork' });
    }
    const reads: StorageListThreadsInput[] = [];
    const listThreads = vi.mocked(store.listThreads).getMockImplementation()!;
    vi.mocked(store.listThreads).mockImplementation(async input => {
      reads.push(input);
      return listThreads(input);
    });

    const page = await memory.listBranches({ threadId: 'root', page: 1, perPage: 5 });

    expect(page.branches).toHaveLength(5);
    expect([page.total, page.hasMore]).toEqual([12, true]);
    expect(reads.length).toBeGreaterThan(0);
    for (const read of reads) {
      expect(read.perPage).not.toBe(false);
      expect(read.perPage as number).toBeLessThanOrEqual(5);
    }
  });

  it('stores the indexed keys on branches and strips them from returned threads', async () => {
    const branch = await memory.branchThread({ threadId: 'root', branchPointMessageId: 'fork' });

    const raw = await store.getThreadById({ threadId: branch.thread.id });
    expect(raw?.metadata).toMatchObject({
      [MASTRA_THREAD_BRANCH_PARENT_METADATA_KEY]: 'root',
      [MASTRA_THREAD_BRANCH_STATE_METADATA_KEY]: 'ready',
    });
    const returned = await memory.getThreadById({ threadId: branch.thread.id });
    expect(Object.keys(returned?.metadata ?? {})).not.toContain(MASTRA_THREAD_BRANCH_PARENT_METADATA_KEY);
    expect(Object.keys(branch.thread.metadata ?? {})).not.toContain(MASTRA_THREAD_BRANCH_STATE_METADATA_KEY);
    await expect(
      memory.listThreads({ filter: { metadata: { [MASTRA_THREAD_BRANCH_PARENT_METADATA_KEY]: 'root' } } }),
    ).rejects.toMatchObject({ id: 'BRANCH_MUTATION_CONFLICT' });
  });

  it('authorizes and inspects branch lineage without listing threads', async () => {
    const branch = await memory.branchThread({ threadId: 'root', branchPointMessageId: 'fork' });
    untargetedListCalls.length = 0;

    const ancestors = await getThreadBranchAuthorizationCandidates(memory, branch.thread.id, 'ancestors');
    const descendants = await getThreadBranchAuthorizationCandidates(memory, 'root', 'descendants');
    const state = await inspectThreadBranchState(memory, 'root');

    expect(ancestors.map(candidate => candidate.id).sort()).toEqual([branch.thread.id, 'root'].sort());
    expect(descendants.map(candidate => candidate.id).sort()).toEqual([branch.thread.id, 'root'].sort());
    expect(state).toEqual({ state: 'ordinary', hasReadyDescendants: true });
    expect(untargetedListCalls).toEqual([]);
  });
});

describe('thread lists stay bounded', () => {
  let memory: Memory;
  let store: MemoryStorage;
  let listInputs: StorageListThreadsInput[];
  let afterPendingRead: (() => Promise<void>) | undefined;

  async function setBranchState(threadId: string, state: 'pending' | 'ready') {
    const raw = (await store.getThreadById({ threadId }))!;
    const metadata = raw.metadata!;
    await store.updateThread({
      id: threadId,
      title: raw.title ?? '',
      metadata: {
        ...metadata,
        [MASTRA_THREAD_BRANCH_METADATA_KEY]: {
          ...(metadata[MASTRA_THREAD_BRANCH_METADATA_KEY] as object),
          state,
        },
        [MASTRA_THREAD_BRANCH_STATE_METADATA_KEY]: state,
      },
    });
  }

  const markPending = (threadId: string) => setBranchState(threadId, 'pending');

  async function readAllPages(perPage: number) {
    const pages = [];
    for (let page = 0; ; page += 1) {
      const result = await memory.listThreads({ filter: { resourceId }, page, perPage });
      pages.push(result);
      if (!result.hasMore) return pages;
    }
  }

  /** Four branches with two of them pending, next to the seven plain threads from `beforeEach`. */
  async function seedBranchesAndPending() {
    const branches = [];
    for (let index = 0; index < 4; index += 1) {
      vi.advanceTimersByTime(1);
      branches.push(await memory.branchThread({ threadId: 'root', branchPointMessageId: 'fork' }));
    }
    await markPending(branches[1]!.thread.id);
    await markPending(branches[2]!.thread.id);
    const pendingIds = [branches[1]!.thread.id, branches[2]!.thread.id];
    const expected = (await store.listThreads({ filter: { resourceId }, perPage: false })).threads
      .map(t => t.id)
      .filter(id => !pendingIds.includes(id));
    expect(expected).toHaveLength(9);
    return expected;
  }

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-02-01T00:00:00.000Z') });
    memory = new Memory({ storage: new InMemoryStore() });
    store = (await memory.storage.getStore('memory'))!;
    await memory.createThread({ threadId: 'root', resourceId });
    await memory.saveMessages({ messages: [message('fork', 'root', forkTime)] });
    for (let index = 0; index < 6; index += 1) {
      vi.advanceTimersByTime(1);
      await memory.createThread({ threadId: `plain-${index}`, resourceId });
    }
    listInputs = [];
    afterPendingRead = undefined;
    const listThreads = store.listThreads.bind(store);
    vi.spyOn(store, 'listThreads').mockImplementation(async input => {
      listInputs.push(input);
      const result = await listThreads(input);
      const hook = afterPendingRead;
      if (hook && input.filter?.metadata?.[MASTRA_THREAD_BRANCH_STATE_METADATA_KEY] === 'pending') {
        afterPendingRead = undefined;
        await hook();
      }
      return result;
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads only the requested page of a list without branches', async () => {
    const expected = (await store.listThreads({ filter: { resourceId }, perPage: false })).threads.map(t => t.id);
    listInputs.length = 0;

    const pages = await readAllPages(3);

    expect(pages.flatMap(page => page.threads.map(thread => thread.id))).toEqual(expected);
    expect(pages.map(page => [page.total, page.hasMore])).toEqual([
      [7, true],
      [7, true],
      [7, false],
    ]);
    // The built-in store answers each page in one read, so the public listing is never called.
    expect(listInputs).toEqual([]);
  });

  it('keeps the page reads bounded when the store cannot exclude pending branches', async () => {
    Object.defineProperty(store, '__mastraListThreadsWithoutPendingBranches', { configurable: true, value: undefined });
    const expected = (await store.listThreads({ filter: { resourceId }, perPage: false })).threads.map(t => t.id);
    listInputs.length = 0;

    const pages = await readAllPages(3);

    expect(pages.flatMap(page => page.threads.map(thread => thread.id))).toEqual(expected);
    expect(pages.map(page => [page.total, page.hasMore])).toEqual([
      [7, true],
      [7, true],
      [7, false],
    ]);
    // Only the hidden-row lookup is unpaged, and it matches no rows here.
    const pageReads = listInputs.filter(
      input => input.filter?.metadata?.[MASTRA_THREAD_BRANCH_STATE_METADATA_KEY] !== 'pending',
    );
    expect(pageReads.every(input => input.perPage !== false && input.perPage! <= 3)).toBe(true);
  });

  it('hides pending branches with exact totals and page boundaries', async () => {
    const expected = await seedBranchesAndPending();
    listInputs.length = 0;

    const pages = await readAllPages(4);

    expect(pages.flatMap(page => page.threads.map(thread => thread.id))).toEqual(expected);
    expect(pages.map(page => [page.threads.length, page.total, page.hasMore])).toEqual([
      [4, 9, true],
      [4, 9, true],
      [1, 9, false],
    ]);
    // Pending branches are excluded inside the page read; nothing lists them separately.
    expect(listInputs).toEqual([]);
  });

  it('lists the pending branches first when the store cannot exclude them', async () => {
    Object.defineProperty(store, '__mastraListThreadsWithoutPendingBranches', { configurable: true, value: undefined });
    const expected = await seedBranchesAndPending();
    listInputs.length = 0;

    const pages = await readAllPages(4);

    expect(pages.flatMap(page => page.threads.map(thread => thread.id))).toEqual(expected);
    expect(pages.map(page => [page.threads.length, page.total, page.hasMore])).toEqual([
      [4, 9, true],
      [4, 9, true],
      [1, 9, false],
    ]);
    // Pending rows are listed on their own; every other read stays near one page plus the two hidden rows.
    const pageReads = listInputs.filter(
      input => input.filter?.metadata?.[MASTRA_THREAD_BRANCH_STATE_METADATA_KEY] !== 'pending',
    );
    expect(pageReads.every(input => input.perPage !== false && input.perPage! <= 2 * (4 + 2))).toBe(true);
  });

  it('counts a branch that turned ready outside the page read as visible', async () => {
    const orderBy = { field: 'createdAt', direction: 'ASC' } as const;
    vi.advanceTimersByTime(1);
    const branch = await memory.branchThread({ threadId: 'root', branchPointMessageId: 'fork' });
    for (let index = 0; index < 4; index += 1) {
      vi.advanceTimersByTime(1);
      await memory.createThread({ threadId: `late-${index}`, resourceId });
    }
    await markPending(branch.thread.id);

    // A store without the fast path keeps the two-read race this test covers.
    Object.defineProperty(store, '__mastraListThreadsWithoutPendingBranches', { configurable: true, value: undefined });
    afterPendingRead = () => setBranchState(branch.thread.id, 'ready');
    const first = await memory.listThreads({ filter: { resourceId }, orderBy, page: 0, perPage: 3 });
    expect(afterPendingRead).toBeUndefined();

    // The branch sorts after the first page and was ready before that page's store read ended.
    expect(first.threads.map(thread => thread.id)).toEqual(['root', 'plain-0', 'plain-1']);
    expect(first).toMatchObject({ total: 12, hasMore: true });
  });
});
