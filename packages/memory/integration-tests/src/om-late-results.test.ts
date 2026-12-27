import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MastraDBMessage } from '@mastra/core/agent';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { getThreadOMMetadata } from '@mastra/core/memory';
import { createTool } from '@mastra/core/tools';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { MockLanguageModelV2, convertArrayToReadableStream } from 'ai-v5/test';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => {
    resolve = done;
  });
  return { resolve, promise };
}

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const textParts = (text: string) => [
  { type: 'text-start' as const, id: 't' },
  { type: 'text-delta' as const, id: 't', delta: text },
  { type: 'text-end' as const, id: 't' },
];
const observations = '<observations>\n* The user asked a question.\n</observations>';

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => {
    release = resolve;
  });
  return { wait, release };
}

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'late-result-'));
  const ids = { threadId: randomUUID(), resourceId: randomUUID() };
  const stores: LibSQLStore[] = [];
  async function instance() {
    const storage = new LibSQLStore({ id: randomUUID(), url: `file:${join(dir, 'db')}` });
    stores.push(storage);
    const memory = new Memory({
      storage,
      options: { observationalMemory: { model: 'openai/gpt-4o-mini', observation: { bufferTokens: false } } },
    });
    const om = (await memory.omEngine)!;
    const calls = vi
      .spyOn(om.observer, 'call')
      .mockImplementation(async () => ({ observations: `- group ${randomUUID()}` }));
    return { om, calls };
  }
  const { om, calls } = await instance();
  const storage = om.getStorage();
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
  return {
    om,
    calls,
    instance,
    ids,
    park,
    observe,
    settle,
    message,
    entry,
    async close() {
      for (const store of stores) await store.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
it.each([true, false])('commits one overlapping group; winner saw result: %s', async winnerSawResult => {
  const f = await fixture();
  await f.park();
  const other = await f.instance();
  const first = gate(),
    second = gate();
  f.calls.mockImplementationOnce(async () => {
    await first.wait;
    return { observations: '- first winner' };
  });
  other.calls.mockImplementationOnce(async () => {
    await second.wait;
    return { observations: '- second loser' };
  });
  if (winnerSawResult) await f.settle();
  const messages = [f.message(3)];
  const a = f.observe(messages);
  try {
    await vi.waitFor(() => expect(f.calls).toHaveBeenCalled());
    if (!winnerSawResult) await f.settle();
    const b = f.observe(messages, other.om);
    await vi.waitFor(() => expect(other.calls).toHaveBeenCalled());
    first.release();
    await a;
    second.release();
    await b;
    expect(JSON.stringify(other.calls.mock.calls[0]![1])).toContain('LATE-42');
    expect(JSON.stringify(f.calls.mock.calls[0]![1]).includes('LATE-42')).toBe(winnerSawResult);
    const head = await f.om.getOrCreateRecord(f.ids.threadId, f.ids.resourceId);
    expect(head.activeObservations).toContain('first winner');
    expect(head.activeObservations).not.toContain('second loser');
    expect(await f.entry()).toHaveLength(winnerSawResult ? 0 : 1);
    await f.observe([f.message(4)]);
    expect(JSON.stringify(f.calls.mock.calls[1]![1]).includes('LATE-42')).toBe(!winnerSawResult);
    expect(await f.entry()).toEqual([]);
  } finally {
    first.release();
    second.release();
    await f.close();
  }
});

it.each(['approved', 'buffered', 'during execution', 'declined', 'threw', 'large'])(
  'delivers the late outcome when the parked call was %s',
  async mode => {
    const thread = randomUUID();
    const ids = { threadId: thread, resourceId: 'user' };
    const storage = new LibSQLStore({ id: 'store', url: ':memory:' });
    const observer = new MockLanguageModelV2({
      doGenerate: async () => ({
        content: [{ type: 'text', text: observations }],
        finishReason: 'stop',
        usage,
        warnings: [],
      }),
      doStream: async () => ({
        stream: convertArrayToReadableStream([
          ...textParts(observations),
          { type: 'finish', finishReason: 'stop', usage },
        ]),
      }),
    });
    const memory = new Memory({
      storage,
      options: {
        lastMessages: 50,
        observationalMemory: {
          model: observer,
          observation: { messageTokens: 20000, bufferTokens: 10000, bufferActivation: 0.8 },
        },
      },
    });
    const running = deferred(),
      finish = deferred();
    const guarded = createTool({
      id: 'guarded',
      description: 'Check a ticket',
      inputSchema: z.object({}),
      requireApproval: true,
      ...(mode === 'large' ? { toModelOutput: () => ({ type: 'text' as const, value: 'short output' }) } : {}),
      execute: async () => {
        running.resolve();
        await finish.promise;
        if (mode === 'threw') throw new Error('ticket failed');
        return { code: 'LATE-42', data: mode === 'large' ? 'secret '.repeat(50000) : '' };
      },
    });
    let first = true;
    const model = new MockLanguageModelV2({
      doStream: async () => {
        const call = first;
        first = false;
        return {
          stream: convertArrayToReadableStream([
            { type: 'stream-start', warnings: [] },
            ...(call
              ? [{ type: 'tool-call' as const, toolName: 'guarded', toolCallId: 'c1', input: '{}' }]
              : textParts('ok')),
            { type: 'finish', finishReason: call ? 'tool-calls' : 'stop', usage },
          ]),
        };
      },
    });
    const agent = new Agent({ id: 'agent', name: 'agent', instructions: 'Help.', model, memory, tools: { guarded } });
    new Mastra({ agents: { agent }, storage, logger: false });
    const ask = (text: string) => agent.stream(text, { memory: { thread, resource: 'user' } });
    try {
      const a = await ask('Question A');
      await a.consumeStream();
      const engine = (await memory.omEngine)!;
      async function resume() {
        const options = { runId: a.runId, toolCallId: 'c1' };
        const result =
          mode === 'declined' ? await agent.declineToolCall(options) : await agent.approveToolCall(options);
        await result.consumeStream();
      }
      const inFlight = mode === 'during execution' ? resume() : undefined;
      if (inFlight) await running.promise;
      await (await ask('Question B')).consumeStream();
      if (mode === 'buffered') {
        await engine.buffer({ ...ids, skipMinimumTokenCheck: true });
        await memory.settled();
      } else await engine.observe({ ...ids, force: true });
      finish.resolve();
      await (inFlight ?? resume());
      if (mode === 'buffered') expect((await engine.activate(ids)).activated).toBe(true);
      const prompts = [];
      for (const q of ['Question C', 'Question D']) {
        await (await ask(q)).consumeStream();
        const prompt = model.doStreamCalls.at(-1)!.prompt;
        prompts.push(prompt);
        if (mode === 'large') {
          expect(JSON.stringify(prompt)).toContain('short output');
          expect(JSON.stringify(prompt)).not.toContain('secret secret');
        }
        const parts = prompt.flatMap(m => (typeof m.content === 'string' ? [] : [...m.content]));
        for (const type of ['tool-call', 'tool-result'])
          expect(parts.filter(p => p.type === type && 'toolCallId' in p && p.toolCallId === 'c1')).toHaveLength(1);
      }
      const pair = prompts[0]!.findIndex(m => JSON.stringify(m).includes('c1'));
      expect(prompts[1]!.slice(0, pair + 2)).toEqual(prompts[0]!.slice(0, pair + 2));
      const before = observer.doGenerateCalls.length + observer.doStreamCalls.length;
      await engine.observe({ ...ids, force: true });
      await (await ask('Question E')).consumeStream();
      await engine.observe({ ...ids, force: true });
      const later = [...observer.doGenerateCalls, ...observer.doStreamCalls].slice(before);
      expect(
        later.filter(call =>
          JSON.stringify(call.prompt).includes(
            mode === 'declined'
              ? 'guarded'
              : mode === 'threw'
                ? 'ticket failed'
                : mode === 'large'
                  ? 'short output'
                  : 'LATE-42',
          ),
        ),
      ).toHaveLength(1);
      if (mode === 'large') expect(JSON.stringify(later)).not.toContain('secret '.repeat(50000));
      expect(JSON.stringify(model.doStreamCalls.at(-1)!.prompt)).not.toContain('"toolCallId":"c1"');
      const rows = await engine.getStorage().listMessages({ threadId: thread, perPage: false });
      expect(rows.messages.some(m => m.id.startsWith('om-late-result:'))).toBe(false);
    } finally {
      finish.resolve();
      await memory.settled();
      await storage.close();
    }
  },
);
