import { describe, expect, it, vi } from 'vitest';
import { buildMessageEmbeddingRows, upsertMessageVectors } from '../../../memory/message-embeddings';
import type { MastraVector } from '../../../vector';
import { MessageList } from '../message-list';
import type { MastraDBMessage } from '../state/types';

// Mirrors toPgJson in stores/pg/src/storage/db/sanitize-json.ts: PostgreSQL rejects NUL in jsonb,
// so the store strips it from keys and values and refuses keys that collide afterwards.
function pgNormalize<T>(value: T): T {
  const repair = (input: unknown): unknown => {
    if (typeof input === 'string') return input.replaceAll('\0', '');
    if (Array.isArray(input)) return input.map(repair);
    if (input && typeof input === 'object') {
      const repaired: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(input)) {
        const repairedKey = key.replaceAll('\0', '');
        if (Object.hasOwn(repaired, repairedKey)) {
          throw new Error(`JSON keys collide after PostgreSQL normalization: ${repairedKey}`);
        }
        repaired[repairedKey] = repair(entry);
      }
      return repaired;
    }
    return input;
  };
  return repair(JSON.parse(JSON.stringify(value))) as T;
}

// The embedded-messages record lets the semantic recall writers skip messages this run already
// embedded. Durable runs move it between steps and workers through serialized snapshots.
describe('MessageList embedded-messages record', () => {
  it('survives a snapshot round trip, so a durable step on another worker still skips embedded messages', () => {
    const list = new MessageList();
    list.getEmbeddedMessages().set('msg-1', 'hash-1');

    const restored = new MessageList().deserialize(JSON.parse(JSON.stringify(list.serialize())));
    expect([...restored.getEmbeddedMessages()]).toEqual([['msg-1', 'hash-1']]);
    expect([...list.clone().getEmbeddedMessages()]).toEqual([['msg-1', 'hash-1']]);
  });

  it('loads snapshots written before the record existed', () => {
    const state = new MessageList().serialize();
    expect(state.embeddedMessages).toBeUndefined();
    expect(new MessageList().deserialize(state).getEmbeddedMessages().size).toBe(0);
  });

  it('keeps entries on the live list when an older snapshot is restored onto it at durable finalize', () => {
    const olderSnapshot = new MessageList().serialize();
    const live = new MessageList();
    live.getEmbeddedMessages().set('user-msg', 'hash-input');

    live.deserialize(olderSnapshot);
    expect(live.getEmbeddedMessages().get('user-msg')).toBe('hash-input');
  });

  describe('through PostgreSQL snapshots', () => {
    const indexName = 'memory_messages_2000';
    const message: MastraDBMessage = {
      id: '187fb6b6-a8f7-4081-8b52-574574246390',
      role: 'user',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      threadId: 'thread-1',
      resourceId: 'resource-1',
      content: { format: 2, parts: [{ type: 'text', text: 'call the approval tool' }] },
    };

    async function embedInto(list: MessageList) {
      const embed = vi.fn(async (chunks: string[]) => ({ embeddings: chunks.map(() => [1, 0, 0]) }));
      const rows = await buildMessageEmbeddingRows({
        items: [{ message }],
        embed,
        maxChunkChars: 100,
        embeddedMessages: list.getEmbeddedMessages(),
        indexName,
      });
      const vector = { upsert: vi.fn() } as unknown as MastraVector;
      await upsertMessageVectors(vector, indexName, rows, list.getEmbeddedMessages());
      return { rows, embed };
    }

    it('skips the embedded message after a resume on a fresh list, and saves the next snapshot', async () => {
      const list = new MessageList();
      list.add(message, 'input');
      const first = await embedInto(list);
      expect(first.rows.ids).toEqual([message.id]);

      const restored = new MessageList().deserialize(pgNormalize(list.serialize()));
      const second = await embedInto(restored);

      expect(second.rows.ids).toEqual([]);
      expect(second.embed).not.toHaveBeenCalled();
      expect(() => pgNormalize(restored.serialize())).not.toThrow();
    });

    it('saves the next snapshot after a PostgreSQL snapshot is restored onto the live list', async () => {
      const live = new MessageList();
      live.add(message, 'input');
      await embedInto(live);

      live.deserialize(pgNormalize(live.serialize()));

      expect(live.getEmbeddedMessages().size).toBe(1);
      expect(() => pgNormalize(live.serialize())).not.toThrow();
    });
  });
});
