import { randomUUID } from 'node:crypto';
import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import type { MastraDBMessage } from '@mastra/core/agent';
import { InMemoryStore } from '@mastra/core/storage';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { LibSQLStore } from '../../../../../../stores/libsql/src/storage';
import { ObservationalMemory } from '../observational-memory';
import type { ObservationalMemoryConfig } from '../types';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const reply = (text: string) => ({
  stream: new ReadableStream({
    start(controller) {
      for (const chunk of [
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: text },
        { type: 'text-end', id: 't' },
        { type: 'finish', finishReason: 'stop', usage },
      ])
        controller.enqueue(chunk);
      controller.close();
    },
  }),
});
const blank = '<observations>  </observations>';
const notes = '<observations>\n* User recorded apples and pears\n</observations>';

describe.each(['memory', 'libsql'])('blank rounds on %s', adapter => {
  async function setup(
    responses: string[],
    failurePolicy: 'abort' | 'continue' = 'abort',
    scope: 'resource' | 'thread' = 'thread',
    buffer = false,
    hooks?: ObservationalMemoryConfig['hooks'],
  ) {
    const store = adapter === 'memory' ? new InMemoryStore() : new LibSQLStore({ id: randomUUID(), url: ':memory:' });
    await store.init();
    const storage = (await store.getStore('memory'))!;
    const threadId = randomUUID(),
      resourceId = randomUUID();
    const now = new Date();
    const add = async (id: string) =>
      storage.saveThread({ thread: { id, title: 'test', createdAt: now, updatedAt: now, resourceId } });
    await add(threadId);
    const inputs: string[] = [];
    const model = new MockLanguageModelV2({
      doStream: async ({ prompt }) => {
        inputs.push(JSON.stringify(prompt));
        return reply(responses.shift() ?? blank);
      },
    });
    const open = () =>
      new ObservationalMemory({
        storage,
        scope,
        observation: {
          model,
          messageTokens: 100,
          ...(buffer ? {} : { bufferTokens: false }),
          maxRetries: 0,
          failurePolicy,
        },
        reflection: { model, observationTokens: 100000 },
        hooks,
      });
    let engine = open();
    const messages: MastraDBMessage[] = [];
    const push = async (text: string, tid: string = threadId) => {
      const m: MastraDBMessage = {
        threadId: tid,
        resourceId,
        id: randomUUID(),
        role: 'user',
        createdAt: new Date(+now + messages.length + 1),
        content: { format: 2, parts: [{ type: 'text', text }] },
      };
      await storage.saveMessages({ messages: [m] });
      messages.push(m);
      return m;
    };
    const observe = async (force = false) => {
      if (scope === 'resource') {
        const record = await engine.getOrCreateRecord(threadId, resourceId);
        vi.spyOn(engine, 'getOrCreateRecord').mockResolvedValueOnce({ ...record, pendingMessageTokens: 150 });
      }
      return engine.observe({ threadId, resourceId, messages: messages.filter(m => m.threadId === threadId), force });
    };
    const metadata = async () => (await storage.getThreadById({ threadId }))!.metadata;
    return {
      inputs,
      add,
      push,
      threadId,
      metadata,
      storage,
      observe,
      buffer: () => engine.buffer({ threadId, resourceId, messages, skipMinimumTokenCheck: true }),
      seal: (sealed: MastraDBMessage[]) => engine.sealMessagesForBuffering(sealed),
      restart: () => {
        engine = open();
      },
      close: async () => {
        if (store instanceof LibSQLStore) await store.close();
      },
    };
  }
  for (const policy of ['abort', 'continue'] as const) {
    it.each([blank, '', '<current-task>buy fruit</current-task>'])('retries %s once under ' + policy, async first => {
      const f = await setup([first, notes], policy);
      onTestFinished(f.close);
      await f.push('apples and pears '.repeat(70));
      const result = await f.observe();
      expect(f.inputs).toHaveLength(2);
      expect(result.record.activeObservations).toContain('apples and pears');
    });
    it('waits across restart and only accepts the common prefix under ' + policy, async () => {
      const f = await setup([], policy);
      onTestFinished(f.close);
      const a = await f.push('apples '.repeat(200));
      expect((await f.observe()).observed).toBe(false);
      f.restart();
      await f.push('tiny');
      await f.observe();
      expect(f.inputs).toHaveLength(2);
      const b = await f.push('pears '.repeat(200));
      const next = await f.observe();
      expect(f.inputs).toHaveLength(4);
      expect(next.record.observedMessageIds).toEqual([a.id]);
      expect(next.record.lastObservedAt).toEqual(a.createdAt);
      expect((await f.storage.listMessagesById({ messageIds: [a.id, b.id] })).messages).toHaveLength(2);
    });
  }
  it('retains the task when neither response adds notes', async () => {
    const f = await setup(['<current-task>buy fruit</current-task>', blank]);
    onTestFinished(f.close);
    await f.push('apples '.repeat(200));
    expect((await f.observe()).observed).toBe(false);
    expect(await f.metadata()).toMatchObject({ mastra: { om: { currentTask: 'buy fruit' } } });
  });
  it('keeps both facts for good notes in round two', async () => {
    const f = await setup([blank, blank, notes]);
    onTestFinished(f.close);
    await f.push('apples '.repeat(200));
    await f.observe();
    await f.push('pears '.repeat(200));
    const next = await f.observe();
    expect(f.inputs).toHaveLength(3);
    expect(f.inputs[2]).toContain('apples');
    expect(f.inputs[2]).toContain('pears');
    expect(next.record.activeObservations).toContain('apples and pears');
  });
  it('does not accept early after losing or restoring stale metadata', async () => {
    const f = await setup([]);
    onTestFinished(f.close);
    await f.push('apples '.repeat(200));
    await f.observe();
    const stale = await f.metadata();
    const patch = async (metadata: Record<string, unknown>) => f.storage.patchThread({ id: f.threadId, metadata });
    await patch({ mastra: {} });
    expect((await f.observe()).observed).toBe(false);
    await f.observe(true);
    await patch(stale!);
    await f.push('pears '.repeat(200));
    expect((await f.observe()).observed).toBe(false);
    expect(f.inputs).toHaveLength(8);
  });
  it('bypasses waiting on forced overflow recovery', async () => {
    const f = await setup([]);
    onTestFinished(f.close);
    await f.push('apples '.repeat(200));
    await f.observe();
    expect((await f.observe(true)).observed).toBe(true);
    expect(f.inputs).toHaveLength(4);
  });
  it('leaves the saved notes unchanged when it accepts a blank round', async () => {
    const f = await setup([notes]);
    onTestFinished(f.close);
    await f.push('apples '.repeat(200));
    const before = (await f.observe()).record.activeObservations;
    await f.push('pears '.repeat(200));
    await f.observe();
    await f.push('plums '.repeat(200));
    const next = await f.observe();
    expect(next.observed).toBe(true);
    expect(next.record.activeObservations).toBe(before);
  });
  it('accepts a waiting message that buffering sealed between rounds', async () => {
    const f = await setup([]);
    onTestFinished(f.close);
    const a = await f.push('apples '.repeat(200));
    await f.observe();
    f.seal([a]);
    await f.push('pears '.repeat(200));
    expect((await f.observe()).record.observedMessageIds).toEqual([a.id]);
  });
  it.each([true, false])('clears a waiting round only when buffered notes land (good notes: %s)', async good => {
    const f = await setup([blank, blank, good ? notes : blank], 'abort', 'thread', true);
    onTestFinished(f.close);
    await f.push('apples '.repeat(200));
    await f.observe();
    const path = 'mastra.om.blankRound';
    const before = await f.metadata();
    expect(before).toHaveProperty(path);
    await f.push('pears '.repeat(200));
    expect((await f.buffer()).record.bufferedObservationChunks ?? []).toHaveLength(good ? 1 : 0);
    expect(f.inputs[2]).toContain('pears');
    if (good) expect(await f.metadata()).not.toHaveProperty(path);
    else expect(await f.metadata()).toMatchObject(before!);
  });
  it('retries only the blank thread', async () => {
    const responses: string[] = [];
    const f = await setup(responses, 'abort', 'resource');
    onTestFinished(f.close);
    await f.add('sibling');
    await f.push('apples '.repeat(20));
    const b = await f.push('pears '.repeat(20), 'sibling');
    responses.push(
      `<observations><thread id="${f.threadId}"> </thread><thread id="sibling">* pears</thread></observations>`,
      `<observations><thread id="${f.threadId}"> </thread></observations>`,
    );
    const result = await f.observe();
    expect(result.record.observedMessageIds).toEqual([b.id]);
    expect(f.inputs).toHaveLength(2);
    expect(f.inputs[1]).not.toContain('pears pears');
  });
  it.each(['thread', 'resource'] as const)(
    'keeps notes an afterObservation hook adds to blank output (%s)',
    async scope => {
      const afterObservation = vi.fn(async ({ observations }: { observations: string }) => ({
        observations: observations.trim() || '* Hook recorded apples',
      }));
      const f = await setup([], 'abort', scope, false, { afterObservation });
      onTestFinished(f.close);
      const a = await f.push('apples '.repeat(200));
      const result = await f.observe();
      expect(f.inputs).toHaveLength(2);
      expect(result.record.activeObservations).toContain('Hook recorded apples');
      expect(result.record.observedMessageIds).toEqual([a.id]);
      expect(await f.metadata()).not.toHaveProperty(['mastra', 'om', 'blankRound']);
    },
  );
  it.each([true, false])('bounds 30 turns (buffering %s)', async buffer => {
    const f = await setup([], 'continue', 'thread', buffer);
    try {
      for (let i = 0; i < 30; i++) {
        await f.push(`fruit-${i} ` + 'apples '.repeat(200));
        await f.observe();
      }
      expect(f.inputs).toHaveLength(60);
      for (const input of f.inputs) expect(input.match(/fruit-\d+/g)!.length).toBeLessThanOrEqual(2);
    } finally {
      await f.close();
    }
  });
});
