import type { MastraDBMessage, StorageThreadType } from '@mastra/core/memory';
import {
  MASTRA_THREAD_BRANCH_METADATA_KEY,
  MASTRA_THREAD_BRANCH_PARENT_METADATA_KEY,
  MASTRA_THREAD_BRANCH_STATE_METADATA_KEY,
} from '@mastra/core/memory';
import { InMemoryStore } from '@mastra/core/storage';
import type { MemoryStorage } from '@mastra/core/storage';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Memory } from '../index';
import {
  MAX_THREAD_BRANCH_DEPTH,
  compareMessageTuples,
  parseThreadBranchMetadata,
  resolveThreadLineage,
  sanitizeThread,
  validateThreadLineage,
} from './lineage';

const resourceId = 'resource';
const timestamp = new Date('2026-01-01T00:00:00.000Z');

function branchMetadata(
  threadId: string,
  parentThreadId: string,
  branchPointMessageId = 'root-message',
  state = 'ready',
) {
  return {
    parentThreadId,
    branchPointMessageId,
    branchPointCreatedAt: timestamp.toISOString(),
    branchCreatedAt: timestamp.toISOString(),
    observationalMemoryThreadId: threadId,
    state,
  };
}

/** Stored branch metadata as Memory writes it: the lineage record plus its indexed copies. */
function branchFields(branch: ReturnType<typeof branchMetadata>) {
  return {
    [MASTRA_THREAD_BRANCH_METADATA_KEY]: branch,
    [MASTRA_THREAD_BRANCH_PARENT_METADATA_KEY]: branch.parentThreadId,
    [MASTRA_THREAD_BRANCH_STATE_METADATA_KEY]: branch.state,
  };
}

describe('thread branch lineage', () => {
  let memory: Memory;
  let store: MemoryStorage;

  beforeEach(async () => {
    memory = new Memory({ storage: new InMemoryStore() });
    store = (await memory.storage.getStore('memory'))!;
  });

  async function saveRawThread(id: string, metadata?: Record<string, unknown>): Promise<StorageThreadType> {
    return store.saveThread({
      thread: { id, resourceId, metadata, createdAt: timestamp, updatedAt: timestamp },
    });
  }

  async function seedRoot(): Promise<void> {
    await saveRawThread('root');
    await store.saveMessages({
      messages: [
        {
          id: 'root-message',
          threadId: 'root',
          resourceId,
          role: 'user',
          content: { format: 2, parts: [{ type: 'text', text: 'root' }] },
          createdAt: timestamp,
        },
      ],
    });
  }

  it('enables branching on standard Memory and resolves root, sibling, and nested ancestry', async () => {
    expect(memory.supportsThreadBranching).toBe(true);
    await seedRoot();
    const left = await memory.branchThread({ threadId: 'root', branchPointMessageId: 'root-message' });
    const right = await memory.branchThread({ threadId: 'root', branchPointMessageId: 'root-message' });
    const nested = await memory.branchThread({ threadId: left.thread.id, branchPointMessageId: 'root-message' });

    const resolved = await resolveThreadLineage(store, nested.thread.id);
    expect(resolved.entries.map(entry => entry.thread.id)).toEqual(['root', left.thread.id, nested.thread.id]);
    expect(resolved.messages.map(message => message.id)).toEqual(['root-message']);
    expect((await resolveThreadLineage(store, right.thread.id)).entries).toHaveLength(2);
  });

  it('compares equal timestamps by message id and strips internal metadata', async () => {
    expect(compareMessageTuples({ id: 'a', createdAt: timestamp }, { id: 'b', createdAt: timestamp })).toBeLessThan(0);
    const raw = await saveRawThread('child', {
      ordinary: true,
      ...branchFields(branchMetadata('child', 'root')),
    });
    expect(parseThreadBranchMetadata(raw)?.branchPointCreatedAt).toEqual(timestamp);
    expect(sanitizeThread(raw).metadata).toEqual({ ordinary: true });
  });

  it.each([
    ['non-object', 'bad'],
    ['missing fields', { parentThreadId: 'root' }],
    ['unknown fields', { ...branchMetadata('child', 'root'), extra: true }],
    ['invalid date', { ...branchMetadata('child', 'root'), branchPointCreatedAt: 'not-a-date' }],
    ['invalid state', { ...branchMetadata('child', 'root'), state: 'other' }],
  ])('rejects malformed stored lineage: %s', async (_name, lineage) => {
    const thread = await saveRawThread('child', { [MASTRA_THREAD_BRANCH_METADATA_KEY]: lineage });
    expect(() => parseThreadBranchMetadata(thread)).toThrow(expect.objectContaining({ id: 'BRANCH_LINEAGE_CORRUPT' }));
  });

  it.each([
    ['indexed keys without a lineage record', { [MASTRA_THREAD_BRANCH_PARENT_METADATA_KEY]: 'root' }],
    [
      'an indexed parent that disagrees with the record',
      { ...branchFields(branchMetadata('child', 'root')), [MASTRA_THREAD_BRANCH_PARENT_METADATA_KEY]: 'other' },
    ],
    [
      'an indexed state that disagrees with the record',
      { ...branchFields(branchMetadata('child', 'root')), [MASTRA_THREAD_BRANCH_STATE_METADATA_KEY]: 'pending' },
    ],
    ['a missing indexed state', { [MASTRA_THREAD_BRANCH_METADATA_KEY]: branchMetadata('child', 'root') }],
  ])('rejects stored lineage with %s', async (_name, metadata) => {
    const thread = await saveRawThread('child', metadata);
    expect(() => parseThreadBranchMetadata(thread)).toThrow(expect.objectContaining({ id: 'BRANCH_LINEAGE_CORRUPT' }));
  });

  it('accepts exactly the depth limit and rejects one level beyond it without writes', async () => {
    await seedRoot();
    let parent = 'root';
    for (let depth = 1; depth <= MAX_THREAD_BRANCH_DEPTH + 1; depth += 1) {
      const id = `depth-${depth}`;
      await saveRawThread(id, {
        ...branchFields(branchMetadata(id, parent)),
      });
      parent = id;
    }

    await expect(resolveThreadLineage(store, `depth-${MAX_THREAD_BRANCH_DEPTH}`)).resolves.toMatchObject({
      entries: expect.any(Array),
    });
    await expect(resolveThreadLineage(store, `depth-${MAX_THREAD_BRANCH_DEPTH + 1}`)).rejects.toMatchObject({
      id: 'BRANCH_INVALID_REQUEST',
    });
  });

  describe.each([
    ['resolveThreadLineage', async (s: MemoryStorage, id: string) => (await resolveThreadLineage(s, id)).entries],
    ['validateThreadLineage', validateThreadLineage],
  ] as const)('lineage validation through %s', (_name, lineageOf) => {
    it('rejects pending, missing-parent, cycles, cross-resource, and unreachable fork lineage', async () => {
      await seedRoot();
      await saveRawThread('pending', {
        ...branchFields(branchMetadata('pending', 'root', 'root-message', 'pending')),
      });
      await expect(lineageOf(store, 'pending')).rejects.toMatchObject({ id: 'BRANCH_NOT_FOUND' });

      await saveRawThread('missing', {
        ...branchFields(branchMetadata('missing', 'does-not-exist')),
      });
      await expect(lineageOf(store, 'missing')).rejects.toMatchObject({ id: 'BRANCH_NOT_FOUND' });

      await saveRawThread('bad-locator', {
        ...branchFields({ ...branchMetadata('bad-locator', 'root'), observationalMemoryThreadId: 'root' }),
      });
      await expect(lineageOf(store, 'bad-locator')).rejects.toMatchObject({ id: 'BRANCH_LINEAGE_CORRUPT' });

      await saveRawThread('cycle-a', {
        ...branchFields(branchMetadata('cycle-a', 'cycle-b')),
      });
      await saveRawThread('cycle-b', {
        ...branchFields(branchMetadata('cycle-b', 'cycle-a')),
      });
      await expect(lineageOf(store, 'cycle-a')).rejects.toMatchObject({ id: 'BRANCH_LINEAGE_CORRUPT' });

      await store.saveThread({
        thread: {
          id: 'cross-resource',
          resourceId: 'other-resource',
          metadata: branchFields(branchMetadata('cross-resource', 'root')),
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      });
      await expect(lineageOf(store, 'cross-resource')).rejects.toMatchObject({
        id: 'BRANCH_LINEAGE_CORRUPT',
      });

      await saveRawThread('unreachable', {
        ...branchFields(branchMetadata('unreachable', 'root', 'unknown-message')),
      });
      await expect(lineageOf(store, 'unreachable')).rejects.toMatchObject({
        id: 'BRANCH_LINEAGE_CORRUPT',
      });
    });

    it('rejects child-owned physical rows at or before the lower fork bound', async () => {
      await seedRoot();
      await saveRawThread('child', {
        ...branchFields(branchMetadata('child', 'root')),
      });
      const invalid: MastraDBMessage = {
        id: 'a-before-root-message',
        threadId: 'child',
        resourceId,
        role: 'assistant',
        content: { format: 2, parts: [{ type: 'text', text: 'invalid' }] },
        createdAt: timestamp,
      };
      await store.saveMessages({ messages: [invalid] });

      await expect(lineageOf(store, 'child')).rejects.toMatchObject({ id: 'BRANCH_LINEAGE_CORRUPT' });
    });

    it('rejects a fork point that an intermediate branch cut off', async () => {
      await seedRoot();
      await store.saveMessages({
        messages: [
          {
            id: 'root-late',
            threadId: 'root',
            resourceId,
            role: 'user',
            content: { format: 2, parts: [{ type: 'text', text: 'late' }] },
            createdAt: new Date(timestamp.getTime() + 1000),
          },
        ],
      });
      await saveRawThread('left', { ...branchFields(branchMetadata('left', 'root')) });
      await saveRawThread('nested', {
        ...branchFields({
          ...branchMetadata('nested', 'left', 'root-late'),
          branchPointCreatedAt: new Date(timestamp.getTime() + 1000).toISOString(),
        }),
      });

      await expect(lineageOf(store, 'nested')).rejects.toMatchObject({ id: 'BRANCH_LINEAGE_CORRUPT' });
    });

    it('rejects a fork point whose recorded time does not match the message', async () => {
      await seedRoot();
      await saveRawThread('shifted', {
        ...branchFields({
          ...branchMetadata('shifted', 'root'),
          branchPointCreatedAt: new Date(timestamp.getTime() + 1).toISOString(),
        }),
      });

      await expect(lineageOf(store, 'shifted')).rejects.toMatchObject({ id: 'BRANCH_LINEAGE_CORRUPT' });
    });

    it('accepts branch rows written after the fork point, including same-millisecond rows', async () => {
      await seedRoot();
      await saveRawThread('child', { ...branchFields(branchMetadata('child', 'root')) });
      await store.saveMessages({
        messages: ['z-same-ms', 'z-later'].map((id, index) => ({
          id,
          threadId: 'child',
          resourceId,
          role: 'assistant' as const,
          content: { format: 2 as const, parts: [{ type: 'text' as const, text: id }] },
          createdAt: new Date(timestamp.getTime() + index),
        })),
      });

      const entries = await lineageOf(store, 'child');
      expect(entries.map(entry => entry.thread.id)).toEqual(['root', 'child']);
    });
  });

  it('validates history, parent and branches without reading whole message histories', async () => {
    await seedRoot();
    const left = await memory.branchThread({ threadId: 'root', branchPointMessageId: 'root-message' });
    const nested = await memory.branchThread({ threadId: left.thread.id, branchPointMessageId: 'root-message' });
    const listMessages = vi.spyOn(store, 'listMessages');

    await memory.getBranchHistory({ threadId: nested.thread.id });
    await memory.getParentThread({ threadId: nested.thread.id });
    await memory.listBranches({ threadId: 'root' });

    const unbounded = listMessages.mock.calls.filter(([input]) => input.perPage === false && !input.filter?.dateRange);
    expect(unbounded).toEqual([]);
  });
});
