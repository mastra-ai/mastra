import { randomUUID } from 'node:crypto';
import { ErrorCategory, ErrorDomain, MastraError } from '@mastra/core/error';
import type { StorageThreadType } from '@mastra/core/memory';
import type { MastraStorage, MemoryStorage } from '@mastra/core/storage';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { TestCapabilities } from '../../factory';

const WRITES = 20;

/** Partial thread updates, alone and from two processes at once (#32651). */
export function createThreadMetadataTest({
  storage,
  peerStorage,
  capabilities = {},
}: {
  storage: MastraStorage;
  peerStorage?: MastraStorage;
  capabilities?: TestCapabilities;
}) {
  describe('Thread metadata', () => {
    let memory: MemoryStorage;
    let peer: MemoryStorage;

    beforeAll(async () => {
      memory = (await storage.getStore('memory'))!;
      peer = peerStorage ? (await peerStorage.getStore('memory'))! : memory;
    });

    async function seedThread() {
      const date = new Date('2025-01-01T00:00:00.000Z');
      const thread: StorageThreadType = {
        id: `thread-${randomUUID()}`,
        resourceId: 'owner',
        title: 'Original title',
        metadata: { seeded: true },
        createdAt: date,
        updatedAt: date,
      };
      await memory.saveThread({ thread });
      return (await load(thread))!;
    }
    const load = ({ id }: { id: string }) => memory.getThreadById({ threadId: id });

    /** Two writers, each adding its own keys one after the other. Returns every key they added. */
    async function writeFromTwoProcesses(
      write: (store: MemoryStorage, key: string, value: number) => Promise<unknown>,
    ) {
      const writer = async (store: MemoryStorage, prefix: string) => {
        for (let i = 0; i < WRITES; i++) await write(store, `${prefix}${i}`, i);
      };
      await Promise.all([writer(memory, 'a'), writer(peer, 'b')]);
      return Object.fromEntries(
        Array.from({ length: WRITES }, (_, i) => [
          [`a${i}`, i],
          [`b${i}`, i],
        ]).flat(),
      );
    }

    describe('updateThread', () => {
      it('merges metadata and keeps the title when only metadata is given', async () => {
        const thread = await seedThread();
        const updated = await memory.updateThread({ id: thread.id, metadata: { added: 1 } });

        expect(updated).toMatchObject({ title: 'Original title', metadata: { seeded: true, added: 1 } });
        expect(await load(thread)).toEqual(updated);
      });

      it('keeps the metadata when only the title is given', async () => {
        const thread = await seedThread();
        const updated = await memory.updateThread({ id: thread.id, title: 'New title' });

        expect(updated).toMatchObject({ title: 'New title', metadata: { seeded: true } });
        expect(await load(thread)).toEqual(updated);
      });

      it.each([{ title: 'x' }, { metadata: { a: 1 } }])('rejects %j for a thread that does not exist', async fields => {
        const id = `missing-${randomUUID()}`;
        await expect(memory.updateThread({ id, ...fields })).rejects.toThrow(/not found/i);
        expect(await load({ id })).toBeNull();
      });

      it.skipIf(capabilities.atomicThreadUpdates === false)(
        'keeps every key when two processes add metadata at once',
        async () => {
          const thread = await seedThread();
          const added = await writeFromTwoProcesses((store, key, value) =>
            store.updateThread({ id: thread.id, metadata: { [key]: value } }),
          );
          expect((await load(thread))?.metadata).toEqual({ seeded: true, ...added });
        },
      );
    });

    describe('updateThreadMetadata', () => {
      it('keeps every nested key when two processes update the thread at once', async () => {
        const thread = await seedThread();
        const mastra = await writeFromTwoProcesses((store, key, value) =>
          store.updateThreadMetadata({
            id: thread.id,
            resourceId: thread.resourceId,
            update: current => ({
              mastra: { ...(current.metadata?.mastra as Record<string, unknown> | undefined), [key]: value },
            }),
          }),
        );
        expect((await load(thread))?.metadata).toEqual({ seeded: true, mastra });
      });

      it('saves the change when the callback edits nested metadata in place', async () => {
        const { id } = await seedThread();
        await memory.updateThreadMetadata({ id, update: () => ({ mastra: { a: 1 } }) });
        await memory.updateThreadMetadata({
          id,
          update: thread => {
            (thread.metadata!.mastra as Record<string, unknown>).b = 2;
            return thread.metadata;
          },
        });
        expect((await load({ id }))?.metadata).toEqual({ seeded: true, mastra: { a: 1, b: 2 } });
      });

      it('returns null for a missing thread or another resource, without calling the callback', async () => {
        const thread = await seedThread();
        const update = vi.fn(() => ({ changed: true }));

        expect(await memory.updateThreadMetadata({ id: `missing-${randomUUID()}`, update })).toBeNull();
        expect(await memory.updateThreadMetadata({ id: thread.id, resourceId: 'other', update })).toBeNull();
        expect(update).not.toHaveBeenCalled();
        expect(await load(thread)).toEqual(thread);
      });

      it('writes nothing when the callback returns undefined', async () => {
        const thread = await seedThread();
        expect(await memory.updateThreadMetadata({ id: thread.id, update: () => undefined })).toEqual(thread);
        expect(await load(thread)).toEqual(thread);
      });

      it.each([
        new Error('callback failed'),
        new MastraError({
          id: 'CALLBACK_FAILED',
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.USER,
          text: 'callback failed',
        }),
      ])('passes on the error the callback throws, and writes nothing', async thrown => {
        const thread = await seedThread();
        const update = () => {
          throw thrown;
        };
        await expect(memory.updateThreadMetadata({ id: thread.id, update })).rejects.toBe(thrown);
        expect(await load(thread)).toEqual(thread);
      });
    });
  });
}
