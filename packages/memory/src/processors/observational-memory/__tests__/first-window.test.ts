import { randomUUID } from 'node:crypto';

import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import type { MastraDBMessage } from '@mastra/core/agent';
import { InMemoryDB, InMemoryMemory, InMemoryStore } from '@mastra/core/storage';
import { describe, expect, it, vi } from 'vitest';

import { Memory } from '../../../index';
import { ObservationalMemory } from '../observational-memory';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const words = (count: number) => 'word '.repeat(count);
const pad = (text: string, repeats: number) => `${text}. ${'lorem ipsum dolor '.repeat(repeats)}`;

function textStream(text: string) {
  return convertArrayToReadableStream([
    { type: 'stream-start' as const, warnings: [] },
    { type: 'text-start' as const, id: 't' },
    { type: 'text-delta' as const, id: 't', delta: text },
    { type: 'text-end' as const, id: 't' },
    { type: 'finish' as const, finishReason: 'stop' as const, usage },
  ]);
}

type Row = { id: string; text: string; offsetMs: number; threadId?: string };

/**
 * Saves rows stamped relative to the Observational Memory record, runs the first observation and
 * returns everything the Observer was sent.
 */
async function firstObservation(rows: Row[], scope: 'thread' | 'resource' = 'thread', otherThreadOffsetMs = 0) {
  const storage = new InMemoryMemory({ db: new InMemoryDB() });
  const om = new ObservationalMemory({
    storage,
    scope,
    observation: { model: 'openai/gpt-4o-mini', messageTokens: 1_000, bufferTokens: false },
    reflection: { model: 'openai/gpt-4o-mini', observationTokens: 2_000 },
  });
  const threadId = randomUUID();
  const otherThreadId = randomUUID();
  const resourceId = randomUUID();
  const now = new Date();
  await storage.saveThread({ thread: { id: threadId, resourceId, title: '', createdAt: now, updatedAt: now } });
  const record = await om.getOrCreateRecord(threadId, resourceId);
  if (scope === 'resource') {
    const at = new Date(record.createdAt.getTime() + otherThreadOffsetMs);
    await storage.saveThread({ thread: { id: otherThreadId, resourceId, title: '', createdAt: at, updatedAt: at } });
  }
  await storage.saveMessages({
    messages: rows.map(
      (row, index): MastraDBMessage => ({
        id: row.id,
        role: index % 2 ? 'assistant' : 'user',
        threadId: row.threadId === 'other' ? otherThreadId : threadId,
        resourceId,
        createdAt: new Date(record.createdAt.getTime() + row.offsetMs),
        content: { format: 2, parts: [{ type: 'text', text: row.text }] },
      }),
    ),
  });
  if (scope === 'resource') {
    const call = vi.spyOn(om.observer, 'callMultiThread').mockResolvedValue({ results: new Map() });
    await om.observe({ threadId, resourceId });
    expect(call).toHaveBeenCalled();
    return JSON.stringify(call.mock.calls.map(([, byThread]) => [...byThread.values()]));
  }
  const call = vi.spyOn(om.observer, 'call').mockResolvedValue({ observations: '* fact' } as never);
  await om.observe({ threadId, resourceId });
  expect(call).toHaveBeenCalled();
  return JSON.stringify(call.mock.calls);
}

describe('first observation of a thread', () => {
  it('observes every message saved since Observational Memory started on the thread', async () => {
    const sent = await firstObservation([
      { id: 'm0', text: 'EARLIER-FACT', offsetMs: 1 },
      { id: 'm1', text: 'ok', offsetMs: 2 },
      { id: 'm2', text: words(2_000), offsetMs: 3 },
    ]);
    expect(sent).toContain('EARLIER-FACT');
  });

  it('still bounds history saved before Observational Memory started', async () => {
    const sent = await firstObservation([
      { id: 'm0', text: 'EARLIER-FACT', offsetMs: -60_000 },
      { id: 'm1', text: 'ok', offsetMs: -59_999 },
      { id: 'm2', text: words(2_000), offsetMs: -59_998 },
    ]);
    expect(sent).not.toContain('EARLIER-FACT');
  });

  it('still bounds older history when a new turn follows the record', async () => {
    const sent = await firstObservation([
      { id: 'm0', text: 'EARLIER-FACT', offsetMs: -60_000 },
      { id: 'm1', text: words(2_000), offsetMs: -59_999 },
      { id: 'm2', text: 'NEW-QUESTION', offsetMs: 1 },
      { id: 'm3', text: 'ok', offsetMs: 2 },
    ]);
    expect(sent).toContain('NEW-QUESTION');
    expect(sent).not.toContain('EARLIER-FACT');
  });

  it.each([5, 3_600_000])(
    'keeps an opening message stamped %d ms before the record when a large answer follows',
    async earlyMs => {
      const sent = await firstObservation([
        { id: 'm0', text: 'EARLIER-FACT', offsetMs: -earlyMs },
        { id: 'm1', text: words(2_000), offsetMs: 2_000 },
        { id: 'm2', text: 'next question', offsetMs: 3_000 },
      ]);
      expect(sent).toContain('EARLIER-FACT');
    },
  );

  it('observes a new thread of the resource in full and still bounds an older thread', async () => {
    const sent = await firstObservation(
      [
        { id: 'o0', text: 'OLD-THREAD-FACT', offsetMs: -60_000, threadId: 'other' },
        { id: 'o1', text: words(2_000), offsetMs: -59_999, threadId: 'other' },
        { id: 'n0', text: 'NEW-THREAD-FACT', offsetMs: 1 },
        { id: 'n1', text: words(2_000), offsetMs: 2 },
        { id: 'n2', text: 'next question', offsetMs: 3 },
      ],
      'resource',
      -120_000,
    );
    expect(sent).toContain('NEW-THREAD-FACT');
    expect(sent).not.toContain('OLD-THREAD-FACT');
  });
});

describe('first observation during an agent conversation', () => {
  function setup(bufferTokens: false | undefined) {
    const observed: string[] = [];
    const replies: string[] = [];
    const observer = new MockLanguageModelV2({
      doStream: async ({ prompt }) => {
        observed.push(JSON.stringify(prompt));
        return { stream: textStream('<observations>\n* The user shared facts.\n</observations>') };
      },
    });
    const memory = new Memory({
      storage: new InMemoryStore(),
      options: {
        observationalMemory: {
          scope: 'thread',
          observation: { model: observer, messageTokens: 3_000, ...(bufferTokens === false ? { bufferTokens } : {}) },
          reflection: { model: observer, observationTokens: 1_000_000 },
        },
      },
    });
    const agent = new Agent({
      id: 'first-window',
      name: 'First window',
      instructions: 'Answer briefly.',
      model: new MockLanguageModelV2({ doStream: async () => ({ stream: textStream(replies.shift() ?? 'ok') }) }),
      memory,
    });
    const thread = randomUUID();
    const ask = async (text: string, reply: string) => {
      replies.push(reply);
      const stream = await agent.stream(text, { memory: { thread, resource: 'user' } });
      await stream.consumeStream();
      await memory.settled();
    };
    const neverObserved = (facts: string[]) =>
      facts.filter(fact => !observed.some(prompt => new RegExp(`${fact}(?!\\d)`).test(prompt)));
    return { ask, neverObserved };
  }

  it.each([undefined, false] as const)(
    'observes the opening turn after a large answer (bufferTokens: %s)',
    async bufferTokens => {
      const { ask, neverObserved } = setup(bufferTokens);
      await ask('FACT-1', 'FACT-2');
      await ask('FACT-3', pad('FACT-4', 1_500));
      await ask('FACT-5', 'FACT-6');
      for (let i = 0; i < 4; i++) await ask(pad('flush', 1_500), 'ok');
      expect(neverObserved(['FACT-1', 'FACT-2', 'FACT-3', 'FACT-4', 'FACT-5', 'FACT-6'])).toEqual([]);
    },
  );

  it('observes every turn of an ordinary conversation without buffering', async () => {
    const { ask, neverObserved } = setup(false);
    const facts: string[] = [];
    for (let i = 1; i < 21; i += 2) {
      facts.push(`FACT-${i}`, `FACT-${i + 1}`);
      await ask(i === 1 ? 'FACT-1' : pad(`FACT-${i}`, 25), pad(`FACT-${i + 1}`, 100));
    }
    for (let i = 0; i < 4; i++) await ask(pad('flush', 1_500), 'ok');
    expect(neverObserved(facts)).toEqual([]);
  });
});
