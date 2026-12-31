import type { KVNamespace } from '@cloudflare/workers-types';
import { TABLE_MESSAGES, TABLE_RESOURCES, TABLE_THREADS } from '@mastra/core/storage';
import { Miniflare } from 'miniflare';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryStorageCloudflare } from './index';

const threadId = 'thread-1';
const resourceId = 'resource-1';

describe('listMessagesById', () => {
  let mf: Miniflare;
  let failLookups: boolean;
  let memory: MemoryStorageCloudflare;

  beforeEach(async () => {
    mf = new Miniflare({
      script: 'export default {};',
      modules: true,
      kvNamespaces: [TABLE_THREADS, TABLE_MESSAGES, TABLE_RESOURCES],
    });
    failLookups = false;
    const messages = (await mf.getKVNamespace(TABLE_MESSAGES)) as unknown as KVNamespace;
    // Miniflare bindings are proxies, so fail lookups through a wrapper rather than a spy.
    const messagesNamespace = new Proxy(messages, {
      get(target, prop) {
        if (prop === 'getWithMetadata' && failLookups) return () => Promise.reject(new Error('KV unavailable'));
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    memory = new MemoryStorageCloudflare({
      bindings: {
        [TABLE_THREADS]: await mf.getKVNamespace(TABLE_THREADS),
        [TABLE_MESSAGES]: messagesNamespace,
        [TABLE_RESOURCES]: await mf.getKVNamespace(TABLE_RESOURCES),
      } as any,
      keyPrefix: 'test',
    });
    (memory as any).logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), trackException: vi.fn() };

    await memory.saveThread({
      thread: { id: threadId, resourceId, title: 'Test', createdAt: new Date(), updatedAt: new Date() },
    });
    await memory.saveMessages({
      messages: [
        {
          id: 'msg-1',
          threadId,
          resourceId,
          role: 'user',
          content: { format: 2, parts: [{ type: 'text', text: 'hello' }] },
          createdAt: new Date(),
        },
      ],
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await mf.dispose();
  });

  it('returns stored messages and omits ids that do not exist', async () => {
    const { messages } = await memory.listMessagesById({ messageIds: ['msg-1', 'missing'] });
    expect(messages.map(message => message.id)).toEqual(['msg-1']);
  });

  // Thread IDs may contain colons, and KV keys are colon-separated, so the lookup must keep the whole thread ID.
  it('finds a message in a thread whose ID contains colons', async () => {
    const colonThreadId = 'org:team:thread-1';
    await memory.saveThread({
      thread: { id: colonThreadId, resourceId, title: 'Colon', createdAt: new Date(), updatedAt: new Date() },
    });
    await memory.saveMessages({
      messages: [
        {
          id: 'msg-colon',
          threadId: colonThreadId,
          resourceId,
          role: 'user',
          content: { format: 2, parts: [{ type: 'text', text: 'colon' }] },
          createdAt: new Date(),
        },
      ],
    });

    const { messages } = await memory.listMessagesById({ messageIds: ['msg-colon'] });

    expect(messages.map(message => message.id)).toEqual(['msg-colon']);
    expect(messages[0]?.threadId).toBe(colonThreadId);
  });

  const saveIn = async (id: string, thread: string, text: string) => {
    await memory.saveThread({
      thread: { id: thread, resourceId, title: thread, createdAt: new Date(), updatedAt: new Date() },
    });
    await memory.saveMessages({
      messages: [
        {
          id,
          threadId: thread,
          resourceId,
          role: 'user',
          content: { format: 2, parts: [{ type: 'text', text }] },
          createdAt: new Date(),
        },
      ],
    });
  };

  // Keys are colon-separated, so thread "a" + message "b:m" and thread "a:b" + message "m" share one key.
  it('does not return a different message whose key overlaps the lookup key', async () => {
    await saveIn('b:m', 'a', 'real');
    await saveIn('other', 'a:b', 'other');

    const missing = await memory.listMessagesById({ messageIds: ['m'] });
    expect(missing.messages).toEqual([]);

    const real = await memory.listMessagesById({ messageIds: ['b:m'] });
    expect(real.messages.map(message => [message.id, message.threadId])).toEqual([['b:m', 'a']]);
  });

  it('finds a message in a thread named "messages"', async () => {
    await saveIn('msg-named', 'messages', 'named');

    const { messages } = await memory.listMessagesById({ messageIds: ['msg-named'] });

    expect(messages.map(message => [message.id, message.threadId])).toEqual([['msg-named', 'messages']]);
  });

  it('keeps a message in its thread when moving it to a missing thread fails', async () => {
    await saveIn('msg-move', 'org:team:source', 'move me');

    await expect(
      memory.saveMessages({
        messages: [
          {
            id: 'msg-move',
            threadId: 'org:team:missing',
            resourceId,
            role: 'user',
            content: { format: 2, parts: [{ type: 'text', text: 'move me' }] },
            createdAt: new Date(),
          },
        ],
      }),
    ).rejects.toThrow('Thread org:team:missing not found');

    const { messages } = await memory.listMessagesById({ messageIds: ['msg-move'] });
    expect(messages.map(message => [message.id, message.threadId])).toEqual([['msg-move', 'org:team:source']]);
  });

  it('moves a message to an existing colon-containing thread', async () => {
    await saveIn('msg-ok', 'org:team:source', 'move me');
    await memory.saveThread({
      thread: { id: 'org:team:dest', resourceId, title: 'dest', createdAt: new Date(), updatedAt: new Date() },
    });

    await memory.saveMessages({
      messages: [
        {
          id: 'msg-ok',
          threadId: 'org:team:dest',
          resourceId,
          role: 'user',
          content: { format: 2, parts: [{ type: 'text', text: 'move me' }] },
          createdAt: new Date(),
        },
      ],
    });

    const { messages } = await memory.listMessagesById({ messageIds: ['msg-ok'] });
    expect(messages.map(message => [message.id, message.threadId])).toEqual([['msg-ok', 'org:team:dest']]);
  });

  it('removes a moved message from the source thread order', async () => {
    await saveIn('msg-stale', 'org:team:source', 'move me');
    await saveIn('msg-stay', 'org:team:source', 'stay');
    await saveIn('msg-other', 'other', 'other');
    await memory.saveThread({
      thread: { id: 'dest', resourceId, title: 'dest', createdAt: new Date(), updatedAt: new Date() },
    });

    await memory.saveMessages({
      messages: [
        {
          id: 'msg-stale',
          threadId: 'dest',
          resourceId,
          role: 'user',
          content: { format: 2, parts: [{ type: 'text', text: 'move me' }] },
          createdAt: new Date(),
        },
      ],
    });

    const { messages } = await memory.listMessages({ threadId: ['org:team:source', 'other'], perPage: false });
    expect(messages.map(message => [message.id, message.threadId]).sort()).toEqual([
      ['msg-other', 'other'],
      ['msg-stay', 'org:team:source'],
    ]);
  });

  it('removes a message moved by updateMessages from the source thread order', async () => {
    await saveIn('msg-upd-stale', 'org:team:source', 'move me');
    await saveIn('msg-upd-stay', 'org:team:source', 'stay');
    await saveIn('msg-upd-other', 'other', 'other');
    await memory.saveThread({
      thread: { id: 'dest', resourceId, title: 'dest', createdAt: new Date(), updatedAt: new Date() },
    });

    await memory.updateMessages({ messages: [{ id: 'msg-upd-stale', threadId: 'dest' }] });

    const { messages } = await memory.listMessages({ threadId: ['org:team:source', 'other'], perPage: false });
    expect(messages.map(message => [message.id, message.threadId]).sort()).toEqual([
      ['msg-upd-other', 'other'],
      ['msg-upd-stay', 'org:team:source'],
    ]);
  });

  it('does not restore a moved message to the source order when another move into that thread runs at once', async () => {
    await saveIn('msg-a', 'thread-a', 'a');
    await saveIn('msg-c', 'thread-c', 'c');
    await memory.saveThread({
      thread: { id: 'thread-b', resourceId, title: 'b', createdAt: new Date(), updatedAt: new Date() },
    });
    await saveIn('msg-x', 'thread-x', 'x');

    // Hold the incoming move after it reads thread-a's order, so the outgoing move's removal runs before its write.
    const orderKeyA = (memory as any).getThreadMessagesKey('thread-a');
    const realGetSorted = (memory as any).getSortedMessages.bind(memory);
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    let held = false;
    let heldRead!: () => void;
    const heldReached = new Promise<void>(resolve => (heldRead = resolve));
    (memory as any).getSortedMessages = async (key: string) => {
      const entries = await realGetSorted(key);
      if (key === orderKeyA && !held) {
        held = true;
        heldRead();
        await gate;
      }
      return entries;
    };

    const incoming = memory.updateMessages({ messages: [{ id: 'msg-c', threadId: 'thread-a' }] });
    await heldReached;
    const outgoing = memory.updateMessages({ messages: [{ id: 'msg-a', threadId: 'thread-b' }] });
    // The outgoing move finishes within this window unless it is queued behind the held read.
    await Promise.race([outgoing, new Promise(resolve => setTimeout(resolve, 500))]);
    release();
    await Promise.all([incoming, outgoing]);
    (memory as any).getSortedMessages = realGetSorted;

    const { messages } = await memory.listMessages({ threadId: ['thread-a', 'thread-x'], perPage: false });
    expect(messages.map(message => [message.id, message.threadId]).sort()).toEqual([
      ['msg-c', 'thread-a'],
      ['msg-x', 'thread-x'],
    ]);
  });

  // Messages written by an earlier partial update have no stored thread ID; the key still names their thread.
  it('finds a legacy message whose stored record has no thread ID', async () => {
    await saveIn('msg-legacy', 'org:team:legacy', 'old');
    const kv = await mf.getKVNamespace(TABLE_MESSAGES);
    const { keys } = await kv.list();
    const key = keys.map(k => k.name).find(name => name.endsWith(':msg-legacy'))!;
    const record = (await kv.get(key, 'json')) as Record<string, unknown>;
    delete record.threadId;
    await kv.put(key, JSON.stringify(record));

    const { messages } = await memory.listMessagesById({ messageIds: ['msg-legacy'] });
    expect(messages.map(message => [message.id, message.threadId])).toEqual([['msg-legacy', 'org:team:legacy']]);
  });

  it('keeps the stored thread ID when a partial update passes threadId undefined', async () => {
    await saveIn('msg-partial', 'org:team:source', 'keep me');

    await memory.updateMessages({ messages: [{ id: 'msg-partial', threadId: undefined }] as any });

    const { messages } = await memory.listMessagesById({ messageIds: ['msg-partial'] });
    expect(messages.map(message => [message.id, message.threadId])).toEqual([['msg-partial', 'org:team:source']]);
  });

  // An empty result means the messages were deleted, so a failed lookup must not look like one.
  it('throws when the lookup fails instead of reporting the messages as missing', async () => {
    failLookups = true;

    await expect(memory.listMessagesById({ messageIds: ['msg-1'] })).rejects.toMatchObject({
      id: 'MASTRA_STORAGE_CLOUDFLARE_LIST_MESSAGES_BY_ID_FAILED',
    });
  });
});
