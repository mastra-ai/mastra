import type { MastraDBMessage } from '@mastra/core/agent';
import { getThreadOMMetadata } from '@mastra/core/memory';
import { InMemoryStore } from '@mastra/core/storage';
import { describe, expect, it, vi } from 'vitest';

import { Memory } from '../../../index';
import { ObservationalMemory } from '../observational-memory';

const T = new Date('2026-01-01T10:00:00.000Z');
const resourceId = 'resource';
let threads = 0;

async function setup() {
  // Buffer cursors are process-wide and keyed by thread.
  const threadId = `async-boundary-${++threads}`;
  const store = new InMemoryStore();
  const storage = store.stores.memory;
  await storage.saveThread({ thread: { id: threadId, resourceId, title: 't', createdAt: T, updatedAt: T } });
  const om = new ObservationalMemory({
    storage,
    scope: 'thread',
    observation: { model: 'openai/gpt-4o-mini', messageTokens: 10_000, bufferTokens: 1_000, blockAfter: 1.2 },
    reflection: { model: 'openai/gpt-4o-mini', observationTokens: 1_000_000 },
  });
  const observed: string[][] = [];
  vi.spyOn(om.observer, 'call').mockImplementation(async (_context, messages) => {
    observed.push(messages.map(m => m.id));
    return { observations: '* user asked something' } as Awaited<ReturnType<typeof om.observer.call>>;
  });
  const save = (id: string, offsetMs: number) => {
    const message: MastraDBMessage = {
      id,
      role: 'user',
      createdAt: new Date(T.getTime() + offsetMs),
      threadId,
      resourceId,
      content: { format: 2, parts: [{ type: 'text', text: `text-${id}` }] },
    };
    return storage.saveMessages({ messages: [message] });
  };
  const buffer = () => om.buffer({ threadId, resourceId, skipMinimumTokenCheck: true });
  const activate = () => om.activate({ threadId, resourceId });
  const context = async () => (await om.loadUnobservedMessages({ threadId, resourceId })).map(m => m.id);
  return { threadId, store, storage, om, observed, save, buffer, activate, context };
}

describe('messages saved next to the last message of an activated chunk', () => {
  describe.each([0, 1])('saved %i ms after it', offset => {
    it.each(['before', 'after'])('stays in context and is buffered once when saved %s the activation', async when => {
      const { observed, save, buffer, activate, context } = await setup();
      await save('a', -10);
      await save('b', 0);
      await save('c', 0);
      expect((await buffer()).buffered).toBe(true);
      if (when === 'before') await save('late', offset);
      expect((await activate()).activated).toBe(true);
      if (when === 'after') await save('late', offset);

      expect(await context()).toEqual(['late']);

      await save('next', 500);
      expect((await buffer()).buffered).toBe(true);
      expect((await activate()).activated).toBe(true);
      expect(observed).toEqual([
        ['a', 'b', 'c'],
        ['late', 'next'],
      ]);
      expect(await context()).toEqual([]);
    });

    it('is observed once by a synchronous pass', async () => {
      const { threadId, om, observed, save, buffer, activate, context } = await setup();
      await save('b', 0);
      await save('c', 0);
      await buffer();
      await activate();
      await save('late', offset);
      await om.observe({ threadId, resourceId, force: true });
      expect(observed).toEqual([['b', 'c'], ['late']]);
      expect(await context()).toEqual([]);
    });
  });

  it('does not offer activated messages again when an earlier synchronous pass left observed ids', async () => {
    const { threadId, om, observed, save, buffer, activate, context } = await setup();
    await save('old', -1000);
    await om.observe({ threadId, resourceId, force: true });
    await save('b', 0);
    await save('c', 0);
    await buffer();
    await activate();
    expect(await context()).toEqual([]);
    await save('late', 0);
    expect(await context()).toEqual(['late']);
    await om.observe({ threadId, resourceId, force: true });
    expect(observed).toEqual([['old'], ['b', 'c'], ['late']]);
    expect(await context()).toEqual([]);
  });

  it('saves which messages were activated when the caller aborts straight after the swap', async () => {
    const { threadId, storage, om, save, buffer, context } = await setup();
    await save('b', 0);
    await save('c', 0);
    await buffer();
    const controller = new AbortController();
    const swap = storage.swapBufferedToActive.bind(storage);
    vi.spyOn(storage, 'swapBufferedToActive').mockImplementation(async input => {
      const result = await swap(input);
      controller.abort(new Error('stopped by the caller'));
      return result;
    });
    await expect(om.activate({ threadId, resourceId, abortSignal: controller.signal })).rejects.toThrow(
      'stopped by the caller',
    );

    const thread = await storage.getThreadById({ threadId });
    expect(getThreadOMMetadata(thread?.metadata)?.lastObservedMessageCursor?.createdAt).toBe(T.toISOString());
    await save('late', 0);
    expect(await context()).toEqual(['late']);
  });

  it('does not count activated messages as pending when an earlier synchronous pass left observed ids', async () => {
    const { threadId, om, save, buffer, activate } = await setup();
    await save('old', -1000);
    await om.observe({ threadId, resourceId, force: true });
    await save('b', 0);
    await buffer();
    await activate();
    expect((await om.getStatus({ threadId, resourceId })).pendingTokens).toBe(0);
  });

  it('does not offer activated messages while the activation has not saved its position yet', async () => {
    const { threadId, storage, om, save, buffer, context } = await setup();
    await save('old', -1000);
    await om.observe({ threadId, resourceId, force: true });
    await save('b', 0);
    await buffer();
    const swap = storage.swapBufferedToActive.bind(storage);
    let duringActivation: unknown;
    vi.spyOn(storage, 'swapBufferedToActive').mockImplementation(async input => {
      const result = await swap(input);
      duringActivation = await context();
      return result;
    });
    await om.activate({ threadId, resourceId });
    expect(duringActivation).toEqual([]);
  });

  describe('for a caller that reads the record without the saved position, after a restart', () => {
    async function restarted(
      save: () => Promise<unknown>,
      { threadId, store, storage }: Awaited<ReturnType<typeof setup>>,
    ) {
      await save();
      const memory = new Memory({
        storage: store,
        options: { observationalMemory: { model: 'openai/gpt-4o-mini', scope: 'thread' } },
      });
      const om = (await memory.omEngine)!;
      const record = (await om.getRecord(threadId, resourceId))!;
      const { messages } = await storage.listMessages({ threadId, perPage: false });
      const reads = vi.spyOn(storage, 'getThreadById');
      const unobserved = om.getUnobservedMessages(messages, record).map(m => m.id);
      expect(reads).not.toHaveBeenCalled();
      return unobserved;
    }

    it('keeps the last message of an activated chunk observed when the record lists older ids', async () => {
      const context = await setup();
      const { threadId, om, save, buffer, activate } = context;
      await save('old', -1000);
      await om.observe({ threadId, resourceId, force: true });
      await save('b', 0);
      await buffer();
      await activate();

      expect(await restarted(() => save('late', 1), context)).toEqual(['late']);
    });

    it('still returns a message saved in the same millisecond as one a synchronous pass observed', async () => {
      const context = await setup();
      const { threadId, om, save } = context;
      await save('b', 0);
      await om.observe({ threadId, resourceId, force: true });

      expect(await restarted(() => save('late', 0), context)).toEqual(['late']);
    });
  });

  it('checks status without storage reads while activated messages stay in the context', async () => {
    const { threadId, storage, om, save, buffer, activate } = await setup();
    await save('b', 0);
    await save('c', 0);
    const { messages } = await storage.listMessages({ threadId, perPage: false });
    await buffer();
    const { record } = await activate();
    const readThread = vi.spyOn(storage, 'getThreadById');
    // A step that activates can keep some activated messages, and every later step checks them again.
    for (let step = 0; step < 3; step++) {
      expect((await om.getStatus({ threadId, resourceId, record, messages })).pendingTokens).toBe(0);
    }
    expect(readThread).not.toHaveBeenCalled();
  });

  it('does not observe messages again when a buffered reflection drops the ids of two from one millisecond', async () => {
    const { threadId, storage, om, observed, save, context } = await setup();
    await save('b', 0);
    await save('c', 0);
    await om.observe({ threadId, resourceId, force: true });
    const observedRecord = (await om.getRecord(threadId, resourceId))!;
    await storage.updateBufferedReflection({
      id: observedRecord.id,
      reflection: '* the user asked something',
      tokenCount: 5,
      inputTokenCount: 5,
      reflectedObservationLineCount: observedRecord.activeObservations.split('\n').length,
    });
    const currentRecord = (await om.getRecord(threadId, resourceId))!;
    const reflected = await storage.swapBufferedReflectionToActive({ currentRecord, tokenCount: 5 });
    expect(reflected.generationCount).toBe(1);

    expect(await context()).toEqual([]);
    await save('next', 500);
    await om.observe({ threadId, resourceId, force: true });
    expect(observed).toEqual([['b', 'c'], ['next']]);
  });

  it.each(['clone', 'branch'])('keeps activated messages observed in a %s of the thread', async kind => {
    const { threadId, store, om, save, buffer, activate } = await setup();
    // The synchronous pass leaves observed ids on the record that do not name the activated messages.
    await save('old', -1000);
    await om.observe({ threadId, resourceId, force: true });
    await save('b', 0);
    await save('c', 0);
    await buffer();
    await activate();
    await save('late', 0);

    const memory = new Memory({
      storage: store,
      options: {
        observationalMemory: {
          model: 'openai/gpt-4o-mini',
          observation: { messageTokens: 10_000, bufferTokens: 1_000 },
        },
      },
    });
    const { thread } =
      kind === 'clone'
        ? await memory.cloneThread({ sourceThreadId: threadId })
        : await memory.branchThread({ threadId, branchPointMessageId: 'late' });
    const { messages } = await memory.getContext({ threadId: thread.id, resourceId });
    expect(messages.map(m => (m.content.parts[0] as { text: string }).text)).toEqual(['text-late']);
  });
});
