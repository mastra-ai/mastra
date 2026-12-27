import { randomUUID } from 'node:crypto';
import type { MastraDBMessage } from '@mastra/core/agent';
import { getThreadOMMetadata } from '@mastra/core/memory';
import { InMemoryStore } from '@mastra/core/storage';
import { expect, it, vi } from 'vitest';
import { Memory } from '../../../index';
import { ObservationalMemory } from '../observational-memory';
import { removeThreadObservationState } from '../thread-state';

async function fixture() {
  const store = new InMemoryStore();
  const storage = (await store.getStore('memory'))!;
  const ids = { threadId: randomUUID(), resourceId: randomUUID() };
  const start = Date.now() - 60000;
  await storage.saveThread({
    thread: {
      id: ids.threadId,
      resourceId: ids.resourceId,
      title: 'test',
      createdAt: new Date(start),
      updatedAt: new Date(start),
    },
  });
  function instance() {
    const om = new ObservationalMemory({
      storage,
      observation: { model: 'openai/gpt-4o-mini', messageTokens: 1000, bufferTokens: 200 },
      reflection: { model: 'openai/gpt-4o-mini', observationTokens: 10000 },
    });
    const calls = vi
      .spyOn(om.observer, 'call')
      .mockImplementation(async () => ({ observations: `- group ${randomUUID()}` }));
    return { om, calls };
  }
  const { om, calls } = instance();
  const message = (n: number, callId?: string, result = false): MastraDBMessage => ({
    ...ids,
    id: `m${n}`,
    createdAt: new Date(start + n * 100),
    type: 'text',
    role: callId ? 'assistant' : 'user',
    content: {
      format: 2,
      parts: [
        { type: 'text', text: `original ${n}` },
        ...(callId
          ? [
              {
                type: 'tool-invocation' as const,
                toolInvocation: {
                  toolCallId: callId,
                  toolName: 'lookup',
                  args: {},
                  ...(result ? { state: 'result' as const, result: 'LATE-42' } : { state: 'call' as const }),
                },
              },
            ]
          : []),
      ],
    },
  });
  const entry = async () => {
    const thread = await storage.getThreadById(ids);
    const meta = getThreadOMMetadata(thread?.metadata);
    return meta && 'pendingCalls' in meta ? meta.pendingCalls : [];
  };
  const observe = (messages: MastraDBMessage[], engine = om) => engine.observe({ ...ids, messages, force: true });
  const park = async () => {
    const messages = [message(1, 'x'), message(2)];
    await storage.saveMessages({ messages });
    await observe(messages);
    calls.mockClear();
  };
  const settle = () => storage.saveMessages({ messages: [message(1, 'x', true)] });
  return { store, storage, ids, om, calls, message, entry, observe, park, settle, instance };
}

it('keeps moving past an unfinished call and observes only its result once without changing the stored message', async () => {
  const f = await fixture();
  await f.park();
  await f.observe([f.message(3)]);
  expect(await f.entry()).toMatchObject([{ messageId: 'm1', toolCallId: 'x' }]);
  await f.settle();
  await f.observe([f.message(4)]);
  await f.observe([f.message(5)]);
  expect(f.calls.mock.calls.map(c => JSON.stringify(c[1]).includes('LATE-42'))).toEqual([false, true, false]);
  expect(JSON.stringify(f.calls.mock.calls[1]![1])).not.toContain('original 1');
  expect(await f.entry()).toEqual([]);
  const head = await f.om.getOrCreateRecord(f.ids.threadId, f.ids.resourceId);
  expect(head.lastObservedAt).toEqual(f.message(5).createdAt);
  expect(head.observedMessageIds?.some(id => id.startsWith('om-late-result:'))).toBe(false);
  expect((await f.storage.listMessagesById({ messageIds: ['m1'] })).messages[0]?.content.parts).toHaveLength(2);
});

it('uses a settled part on a later message instead of replaying the old call', async () => {
  const f = await fixture();
  await f.park();
  expect(await f.entry()).toHaveLength(1);
  await f.settle();
  await f.observe([f.message(3, 'x', true)]);
  expect(JSON.stringify(f.calls.mock.calls[0]![1]).match(/LATE-42/g)).toHaveLength(1);
  expect(await f.entry()).toEqual([]);
});

it('keeps only 50 calls and clears them with the observation state', async () => {
  const f = await fixture();
  using warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  await f.observe([...Array.from({ length: 51 }, (_, i) => f.message(i + 1, `call-${i}`)), f.message(52)]);
  expect(warn.mock.calls).toEqual([['Dropped pending observation call', f.ids.threadId, 'm1', 'call-0']]);
  expect(await f.entry()).toHaveLength(50);
  expect(await f.entry()).not.toContainEqual(expect.objectContaining({ toolCallId: 'call-0' }));
  await removeThreadObservationState(f.storage, f.ids.threadId);
  expect(await f.entry()).toEqual([]);
});

it('does not look up messages on ordinary turns; a failure preserves an entry but a missing message removes it', async () => {
  const f = await fixture();
  const read = vi.spyOn(f.storage, 'listMessagesById');
  await f.park();
  expect(read).toHaveBeenCalledTimes(2); // Existing end-marker reads, one per stored message.
  read.mockClear();
  read.mockRejectedValueOnce(new Error('offline'));
  await f.observe([f.message(3)]);
  expect(await f.entry()).toHaveLength(1);
  read.mockResolvedValueOnce({ messages: [] });
  await f.observe([f.message(4)]);
  expect(await f.entry()).toEqual([]);
  expect(read).toHaveBeenCalledTimes(2);
});

it('redelivers a result when the claimed chunk disappears', async () => {
  const f = await fixture();
  await f.park();
  await f.settle();
  await f.storage.updateThreadMetadata({
    id: f.ids.threadId,
    update: () => ({ mastra: { om: { pendingCalls: [{ messageId: 'm1', toolCallId: 'x', cycleId: 'discarded' }] } } }),
  });
  await f.observe([f.message(3)]);
  expect(JSON.stringify(f.calls.mock.calls[0]![1])).toContain('LATE-42');
  expect(await f.entry()).toEqual([]);
});

it('holds a result in exactly one buffered chunk until activation', async () => {
  const f = await fixture();
  await f.park();
  await f.settle();
  for (const n of [3, 5]) {
    const record = await f.om.getOrCreateRecord(f.ids.threadId, f.ids.resourceId);
    await f.om.buffer({ ...f.ids, record, skipMinimumTokenCheck: true, messages: [f.message(n), f.message(n + 1)] });
    await f.om.settled();
  }
  const head = await f.om.getOrCreateRecord(f.ids.threadId, f.ids.resourceId);
  expect(f.calls.mock.calls.map(c => JSON.stringify(c[1]).includes('LATE-42'))).toEqual([true, false]);
  expect(await f.entry()).toMatchObject([{ cycleId: head.bufferedObservationChunks?.[0]?.cycleId }]);
  expect(JSON.stringify(head.bufferedObservationChunks)).not.toContain('om-late-result:');
  await f.om.activate({ ...f.ids, pendingTokens: 999 });
  expect(await f.entry()).toEqual([]);
});

it('maps the pending call to the cloned message', async () => {
  const f = await fixture();
  await f.park();
  const memory = new Memory({ storage: f.store });
  const { thread, messageIdMap } = await memory.cloneThread({ sourceThreadId: f.ids.threadId });
  expect(getThreadOMMetadata((await f.storage.getThreadById({ threadId: thread.id }))?.metadata)).toMatchObject({
    pendingCalls: [{ messageId: messageIdMap!.m1, toolCallId: 'x' }],
  });
});
it('keeps entries added by simultaneous observations', async () => {
  const f = await fixture();
  const other = f.instance();
  const a = f.message(1, 'x'),
    b = f.message(2, 'y');
  await f.storage.saveMessages({ messages: [a, b] });
  await f.om.getOrCreateRecord(f.ids.threadId, f.ids.resourceId);
  await Promise.all([f.observe([a]), f.observe([b], other.om)]);
  expect(await f.entry()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ toolCallId: 'x' }),
      expect.objectContaining({ toolCallId: 'y' }),
    ]),
  );
});

it('delivers a late result only to the thread that owns the call in resource scope', async () => {
  const f = await fixture();
  const om = new ObservationalMemory({
    scope: 'resource',
    storage: f.storage,
    observation: { model: 'openai/gpt-4o-mini', messageTokens: 1000, bufferTokens: false },
    reflection: { model: 'openai/gpt-4o-mini', observationTokens: 10000 },
  });
  const multi = vi
    .spyOn(om.observer, 'callMultiThread')
    .mockImplementation(async (_, map) => ({
      results: new Map([...map.keys()].map(id => [id, { observations: '- note' }])),
    }));
  const first = [f.message(1, 'x'), f.message(2)];
  await f.storage.saveMessages({ messages: first });
  await f.observe(first, om);
  expect(await f.entry()).toHaveLength(1);
  await f.settle();
  const sibling = randomUUID();
  const now = new Date();
  await f.storage.saveThread({
    thread: { id: sibling, resourceId: f.ids.resourceId, title: 'other', createdAt: now, updatedAt: now },
  });
  const next = f.message(3);
  await f.storage.saveMessages({ messages: [next, { ...f.message(4), threadId: sibling }] });
  await f.observe([next], om);
  const batch = multi.mock.calls.at(-1)![1];
  expect(JSON.stringify(batch.get(f.ids.threadId))).toContain('LATE-42');
  expect(batch.has(sibling)).toBe(true);
  expect(JSON.stringify(batch.get(sibling))).not.toContain('LATE-42');
  expect(await f.entry()).toEqual([]);
});
