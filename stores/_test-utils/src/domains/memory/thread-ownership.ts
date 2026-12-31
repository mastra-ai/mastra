import { randomUUID } from 'node:crypto';
import { ErrorCategory, ErrorDomain } from '@mastra/core/error';
import type { StorageThreadType } from '@mastra/core/memory';
import type { MastraStorage, MemoryStorage } from '@mastra/core/storage';
import { beforeAll, describe, expect, it } from 'vitest';
import type { TestCapabilities } from '../../factory';
import { createSampleMessageV2 } from './data';

const CREATED_AT = new Date('2026-01-01T00:00:00.000Z');

/**
 * That a thread moves in one transaction. `refuseOwner` makes the database refuse that owner in the
 * later of the move's two writes, the thread row or the message rows. `moveDuring`, for a store that
 * locks the thread row, moves that row in a transaction of its own that commits after `during`.
 */
export function createThreadMoveTest({
  storage,
  refuseOwner,
  moveDuring,
}: {
  storage: MastraStorage;
  refuseOwner: (resourceId: string) => Promise<unknown>;
  moveDuring?: (threadId: string, resourceId: string, during: () => Promise<unknown>) => Promise<unknown>;
}) {
  it('leaves a thread and its messages with their owner when a move fails halfway', async () => {
    await storage.init();
    const memory = (await storage.getStore('memory'))!;
    await refuseOwner('refused-owner');
    const { id } = await memory.saveThread({
      thread: { id: randomUUID(), resourceId: 'owner', title: 'Thread', createdAt: CREATED_AT, updatedAt: CREATED_AT },
    });
    await memory.saveMessages({ messages: [createSampleMessageV2({ threadId: id, resourceId: 'owner' })] });
    const thread = await memory.getThreadById({ threadId: id });
    const owners = async () => (await memory.listMessages({ threadId: id })).messages.map(m => m.resourceId);

    // More often than a pool has connections, so a failed move that keeps its connection shows too.
    for (let i = 0; i < 25; i++) {
      await expect(memory.updateThreadResourceId({ threadId: id, resourceId: 'refused-owner' })).rejects.toThrow();
    }
    expect(await memory.getThreadById({ threadId: id })).toEqual(thread);
    expect(await owners()).toEqual(['owner']);

    await memory.updateThreadResourceId({ threadId: id, resourceId: 'new-owner' });
    expect(await owners()).toEqual(['new-owner']);
  });

  it.runIf(moveDuring)('waits for a move in progress before it reads the owner', async () => {
    await storage.init();
    const memory = (await storage.getStore('memory'))!;
    const { id } = await memory.saveThread({
      thread: { id: randomUUID(), resourceId: 'owner', title: 'Thread', createdAt: CREATED_AT, updatedAt: CREATED_AT },
    });

    let move: Promise<StorageThreadType>;
    await moveDuring!(id, 'other-owner', async () => {
      // Without the lock this reads the old owner, finds nothing to do and returns well within the wait.
      move = memory.updateThreadResourceId({ threadId: id, resourceId: 'owner' });
      await Promise.race([move, new Promise(resolve => setTimeout(resolve, 500))]);
    });
    await move!;
    expect(await memory.getThreadById({ threadId: id })).toMatchObject({ resourceId: 'owner' });
  });
}

/** Who owns a thread, and the one way to change it. */
export function createThreadOwnershipTest({
  storage,
  peerStorage,
  capabilities = {},
}: {
  storage: MastraStorage;
  peerStorage?: MastraStorage;
  capabilities?: TestCapabilities;
}) {
  describe('Thread owner', () => {
    let memory: MemoryStorage;
    let peer: MemoryStorage;

    beforeAll(async () => {
      memory = (await storage.getStore('memory'))!;
      peer = peerStorage ? (await peerStorage.getStore('memory'))! : memory;
    });

    const newThread = (fields: Partial<StorageThreadType> = {}): StorageThreadType => ({
      id: `thread-${randomUUID()}`,
      resourceId: `owner-${randomUUID()}`,
      title: 'Original',
      metadata: { seeded: true },
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
      ...fields,
    });

    async function seedThread(messages = 1) {
      const thread = newThread();
      await memory.saveThread({ thread });
      await memory.saveMessages({
        messages: Array.from({ length: messages }, () =>
          createSampleMessageV2({ threadId: thread.id, resourceId: thread.resourceId }),
        ),
      });
      return (await memory.getThreadById({ threadId: thread.id }))!;
    }

    const messageOwners = async ({ id }: { id: string }) =>
      (await memory.listMessages({ threadId: id, perPage: false })).messages.map(message => message.resourceId);

    describe.skipIf(capabilities.threadOwnerCheck === false)('saveThread on a stored thread', () => {
      it('saves the new title and metadata, and keeps when the thread was created', async () => {
        const thread = await seedThread();
        // Values that MongoDB would read as an expression in an update pipeline.
        const changes = { title: '$renamed', metadata: { price: '$5' }, updatedAt: new Date('2026-02-01') };

        const saved = await memory.saveThread({
          thread: { ...thread, ...changes, createdAt: new Date('2030-01-01') },
        });

        expect(saved).toEqual({ ...thread, ...changes });
        expect(await memory.getThreadById({ threadId: thread.id })).toEqual(saved);
      });

      it('refuses another owner, and leaves the thread and its messages as they were', async () => {
        const thread = await seedThread();
        const later = new Date('2030-01-01');

        // Not `toBeInstanceOf(MastraError)`: a store that runs in another process sends a copy.
        await expect(
          memory.saveThread({
            thread: { ...thread, resourceId: 'someone-else', title: 'Taken over', createdAt: later, updatedAt: later },
          }),
        ).rejects.toMatchObject({
          id: expect.stringMatching(/^MASTRA_STORAGE_[A-Z0-9_]+_SAVE_THREAD_RESOURCE_ID_MISMATCH$/),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.USER,
          message: `Thread ${thread.id} already exists and belongs to a different resource. Use updateThreadResourceId to move a thread and its messages to another resource.`,
        });
        expect(await memory.getThreadById({ threadId: thread.id })).toEqual(thread);
        expect(await messageOwners(thread)).toEqual([thread.resourceId]);
      });

      it('gives a new thread id to one owner when several save it at once', async () => {
        for (let round = 0; round < 5; round++) {
          const thread = newThread();
          const owners = ['a', 'b', 'c', 'd'];

          const saves = await Promise.allSettled(
            owners.map((resourceId, i) =>
              (i % 2 ? peer : memory).saveThread({ thread: { ...thread, resourceId, title: resourceId } }),
            ),
          );

          const winners = owners.filter((_, i) => saves[i]!.status === 'fulfilled');
          expect(winners).toHaveLength(1);
          expect(await memory.getThreadById({ threadId: thread.id })).toMatchObject({
            resourceId: winners[0],
            title: winners[0],
          });
        }
      });
    });

    describe('updateThreadResourceId', () => {
      it('moves the thread with all its messages, and keeps when it was created', async () => {
        const thread = await seedThread(3);
        // So that a new `updatedAt` differs from the stored one.
        await new Promise(resolve => setTimeout(resolve, 5));

        const moved = await memory.updateThreadResourceId({ threadId: thread.id, resourceId: 'new-owner' });

        expect(moved).toEqual({ ...thread, resourceId: 'new-owner', updatedAt: expect.any(Date) });
        expect(moved.updatedAt.getTime()).toBeGreaterThan(thread.updatedAt.getTime());
        expect(await memory.getThreadById({ threadId: thread.id })).toEqual(moved);
        expect(await messageOwners(thread)).toEqual(['new-owner', 'new-owner', 'new-owner']);
      });

      it('changes nothing when the thread already has that owner', async () => {
        const thread = await seedThread();

        const moved = await memory.updateThreadResourceId({ threadId: thread.id, resourceId: thread.resourceId });

        expect(moved).toEqual(thread);
        expect(await memory.getThreadById({ threadId: thread.id })).toEqual(thread);
        expect(await messageOwners(thread)).toEqual([thread.resourceId]);
      });

      it('rejects a thread that does not exist', async () => {
        await expect(
          memory.updateThreadResourceId({ threadId: `missing-${randomUUID()}`, resourceId: 'new-owner' }),
        ).rejects.toThrow(/not found/);
      });

      it.skipIf(capabilities.atomicThreadMove === false)(
        'never splits a thread from its messages when two moves race',
        async () => {
          for (let round = 0; round < 10; round++) {
            const thread = await seedThread(3);

            const moves = await Promise.allSettled([
              memory.updateThreadResourceId({ threadId: thread.id, resourceId: 'a' }),
              peer.updateThreadResourceId({ threadId: thread.id, resourceId: 'b' }),
            ]);

            expect(moves.map(move => move.status)).toContain('fulfilled');
            const { resourceId } = (await memory.getThreadById({ threadId: thread.id }))!;
            expect(['a', 'b']).toContain(resourceId);
            expect(await messageOwners(thread)).toEqual([resourceId, resourceId, resourceId]);
          }
        },
      );
    });
  });
}
