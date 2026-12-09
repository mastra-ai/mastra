import { MessageList } from '@mastra/core/agent';
import type { MastraDBMessage } from '@mastra/core/agent';
import { buildMessageEmbeddingRows, upsertMessageVectors } from '@mastra/core/memory';
import type { MastraVector } from '@mastra/core/vector';
import { describe, expect, it, vi } from 'vitest';
import { toPgJson } from '../../db/sanitize-json';

describe('PostgreSQL JSON serialization', () => {
  it('removes NUL characters from values and keys', () => {
    expect(JSON.parse(toPgJson({ 'a\0b': 'before\0after' }))).toEqual({ ab: 'beforeafter' });
  });

  it('replaces unpaired surrogates without changing valid emoji', () => {
    expect(JSON.parse(toPgJson({ text: 'a\uD800b\uDFFF', emoji: '😀' }))).toEqual({ text: 'a�b�', emoji: '😀' });
  });

  it('preserves literal Unicode escape text and real backslashes preceding invalid characters', () => {
    const value = {
      literalNull: String.raw`literal\u0000`,
      literalSurrogate: String.raw`literal\uD800`,
      path: 'C:\\path\\\uD800-end',
      nullPath: 'C:\\path\\\0-end',
      regex: String.raw`[^\ud800-\udfff]`,
    };
    expect(JSON.parse(toPgJson(value))).toEqual({
      ...value,
      path: 'C:\\path\\�-end',
      nullPath: 'C:\\path\\-end',
    });
  });

  it('normalizes nested arrays and keys without changing JSON.stringify handling of Dates', () => {
    const value = { nested: [{ 'x\uD800': 'y\0z' }], date: new Date('2020-01-01T00:00:00.000Z') };
    expect(JSON.parse(toPgJson(value))).toEqual({ nested: [{ 'x�': 'yz' }], date: value.date.toISOString() });
  });

  it('preserves JSON.stringify behavior for shared references and circular objects', () => {
    const shared = { 'a\0b': 'value' };
    expect(toPgJson({ first: shared, second: shared })).toBe('{"first":{"ab":"value"},"second":{"ab":"value"}}');

    const circular: Record<string, unknown> = { 'a\0b': 'value' };
    circular.self = circular;
    expect(() => toPgJson(circular)).toThrow(TypeError);
  });

  it('preserves native JSON serialization for boxed values, getters, and custom toJSON', () => {
    const value = {
      number: new Number(4),
      boolean: new Boolean(true),
      string: new String('hello'),
      nested: { toJSON: () => ({ text: 'normal' }) },
      get computed() {
        return this.string.toString();
      },
    };
    expect(toPgJson(value)).toBe(JSON.stringify(value));
    expect(toPgJson(JSON.rawJSON('3'))).toBe(JSON.stringify(JSON.rawJSON('3')));
  });

  it('rejects keys that collide after repair rather than silently overwriting values', () => {
    expect(() => toPgJson({ ab: 1, 'a\0b': 2 })).toThrow('JSON keys collide');
  });

  it('preserves native behavior for top-level values without JSON output', () => {
    expect(toPgJson(undefined)).toBe(JSON.stringify(undefined));
  });

  it('round-trips the semantic recall embedded-messages record of a suspended run', async () => {
    const indexName = 'memory_messages_2000';
    const message: MastraDBMessage = {
      id: '187fb6b6-a8f7-4081-8b52-574574246390',
      role: 'user',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      threadId: 'thread-1',
      resourceId: 'resource-1',
      content: { format: 2, parts: [{ type: 'text', text: 'call the approval tool' }] },
    };
    const embedInto = async (list: MessageList) => {
      const rows = await buildMessageEmbeddingRows({
        items: [{ message }],
        embed: async chunks => ({ embeddings: chunks.map(() => [1, 0, 0]) }),
        maxChunkChars: 100,
        embeddedMessages: list.getEmbeddedMessages(),
        indexName,
      });
      const vector = { upsert: vi.fn() } as unknown as MastraVector;
      await upsertMessageVectors(vector, indexName, rows, list.getEmbeddedMessages());
      return rows;
    };

    const live = new MessageList();
    live.add(message, 'input');
    expect((await embedInto(live)).ids).toEqual([message.id]);
    const snapshot = JSON.parse(toPgJson(live.serialize()));

    const resumed = new MessageList().deserialize(snapshot);
    expect((await embedInto(resumed)).ids).toEqual([]);
    expect(() => toPgJson(resumed.serialize())).not.toThrow();

    live.deserialize(snapshot);
    expect(() => toPgJson(live.serialize())).not.toThrow();
  });
});
