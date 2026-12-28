import type { MastraDBMessage } from '@mastra/core/memory';
import type { MemoryStorage } from '@mastra/core/storage';
import { beforeAll, describe, expect, it } from 'vitest';
import { createSampleMessageV2, createSampleThread } from './data';

/**
 * Regression suite for issue #32480.
 *
 * Semantic recall and persisted-message recovery pass one `include` entry per message id. The
 * LibSQL store turned every entry into its own `SELECT` and joined them with `UNION ALL`, and
 * SQLite refuses a compound SELECT with more than 500 terms, so 501 included ids failed with
 * "too many terms in compound SELECT". These cases drive both public read paths past that limit,
 * with and without surrounding context, and check ordering, duplicates and resource isolation.
 *
 * Opt-in: stores that want the coverage call it from their own test file.
 */
export function createMessagesListIncludeManyTests({ getMemoryStorage }: { getMemoryStorage: () => MemoryStorage }) {
  describe('listMessages include with many ids', () => {
    const TOTAL = 700;
    const resourceId = `include-many-resource-${Date.now()}`;
    const otherResourceId = `include-many-other-${Date.now()}`;
    const thread = createSampleThread({ id: `include-many-thread-${Date.now()}`, resourceId });
    const otherThread = createSampleThread({
      id: `include-many-other-thread-${Date.now()}`,
      resourceId: otherResourceId,
    });

    // Chronological order; zero-padded so the id order and the time order agree.
    const ids = Array.from({ length: TOTAL }, (_, i) => `include-many-${String(i).padStart(4, '0')}`);
    const otherIds = Array.from({ length: 5 }, (_, i) => `include-many-other-${i}`);

    let memoryStorage: MemoryStorage;

    const idsOf = (messages: MastraDBMessage[]) => messages.map(m => m.id);

    beforeAll(async () => {
      memoryStorage = getMemoryStorage();
      await memoryStorage.saveThread({ thread });
      await memoryStorage.saveThread({ thread: otherThread });

      const base = Date.UTC(2024, 0, 1);
      const messages = ids.map((id, i) => {
        const message = createSampleMessageV2({
          threadId: thread.id,
          resourceId,
          content: { content: `include many ${i}` },
          createdAt: new Date(base + i * 1000),
        });
        message.id = id;
        return message;
      });
      const otherMessages = otherIds.map((id, i) => {
        const message = createSampleMessageV2({
          threadId: otherThread.id,
          resourceId: otherResourceId,
          content: { content: `other ${i}` },
          createdAt: new Date(base + i * 1000 + 500),
        });
        message.id = id;
        return message;
      });
      await memoryStorage.saveMessages({ messages: [...messages, ...otherMessages] });
    });

    for (const count of [500, 501, 700]) {
      it(`listMessages returns ${count} included ids in chronological order`, async () => {
        const requested = ids.slice(0, count);
        // Reversed so the result order cannot just echo the request order.
        const result = await memoryStorage.listMessages({
          threadId: thread.id,
          resourceId,
          perPage: 0,
          include: [...requested].reverse().map(id => ({ id })),
        });

        expect(idsOf(result.messages)).toEqual(requested);
      });

      it(`listMessagesByResourceId returns ${count} included ids in chronological order`, async () => {
        const requested = ids.slice(0, count);
        const result = await memoryStorage.listMessagesByResourceId({
          resourceId,
          perPage: 0,
          include: [...requested].reverse().map(id => ({ id })),
        });

        expect(idsOf(result.messages)).toEqual(requested);
      });
    }

    it('returns the next message for each of more than 500 included ids', async () => {
      // Every other id with its next neighbour: 350 targets, each needing a backward and a
      // forward window, together cover every stored id.
      const targets = ids.filter((_, i) => i % 2 === 0);
      const result = await memoryStorage.listMessages({
        threadId: thread.id,
        resourceId,
        perPage: 0,
        include: targets.map(id => ({ id, withNextMessages: 1 })),
      });

      expect(idsOf(result.messages)).toEqual(ids);
    });

    it('returns previous context for more than 500 included ids', async () => {
      const targets = ids.slice(100, 650);
      const result = await memoryStorage.listMessagesByResourceId({
        resourceId,
        perPage: 0,
        include: targets.map(id => ({ id, withPreviousMessages: 2 })),
      });

      expect(idsOf(result.messages)).toEqual(ids.slice(98, 650));
    });

    it('mixes exact and windowed includes past the limit', async () => {
      const result = await memoryStorage.listMessages({
        threadId: thread.id,
        resourceId,
        perPage: 0,
        include: [
          ...ids.slice(0, 600).map(id => ({ id })),
          { id: ids[650]!, withPreviousMessages: 1, withNextMessages: 1 },
        ],
      });

      expect(idsOf(result.messages)).toEqual([...ids.slice(0, 600), ids[649]!, ids[650]!, ids[651]!]);
    });

    it('returns each message once when ids repeat and skips unknown ids', async () => {
      const requested = ids.slice(0, 520);
      const result = await memoryStorage.listMessages({
        threadId: thread.id,
        resourceId,
        perPage: 0,
        include: [
          ...requested.map(id => ({ id })),
          ...requested.map(id => ({ id })),
          ...Array.from({ length: 30 }, (_, i) => ({ id: `include-many-missing-${i}` })),
        ],
      });

      expect(idsOf(result.messages)).toEqual(requested);
    });

    it('keeps included ids inside the requested resource', async () => {
      const include = [...ids.slice(0, 600), ...otherIds].map(id => ({ id }));

      const own = await memoryStorage.listMessagesByResourceId({ resourceId, perPage: 0, include });
      expect(idsOf(own.messages)).toEqual(ids.slice(0, 600));

      const other = await memoryStorage.listMessagesByResourceId({
        resourceId: otherResourceId,
        perPage: 0,
        include: include.map(inc => ({ ...inc, withNextMessages: 1 })),
      });
      expect(idsOf(other.messages)).toEqual(otherIds);
    });

    it('merges more than 500 included ids into a paginated page', async () => {
      const result = await memoryStorage.listMessages({
        threadId: thread.id,
        resourceId,
        perPage: 10,
        page: 0,
        orderBy: { field: 'createdAt', direction: 'DESC' },
        include: ids.slice(0, 600).map(id => ({ id })),
      });

      // Newest 10 from the page plus the 600 oldest from the include, newest first.
      expect(idsOf(result.messages)).toEqual([...ids.slice(0, 600), ...ids.slice(TOTAL - 10)].reverse());
    });
  });
}
