import { randomUUID } from 'node:crypto';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import type { MastraDBMessage } from '@mastra/core/agent';
import { Agent } from '@mastra/core/agent';
import { InMemoryDB, InMemoryMemory, InMemoryStore } from '@mastra/core/storage';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Memory } from '../../../index';
import { Extractor } from '../extractor';
import { ObservationalMemory } from '../observational-memory';
import { TokenCounter } from '../token-counter';

const overflow = (statusCode = 400) =>
  Object.assign(new Error('prompt is too long: 8000 tokens > 5000 maximum'), { statusCode, isRetryable: false });
const invalid = () => Object.assign(new Error('invalid parameter'), { statusCode: 400 });
const observation = (fact: string) => `<observations>\n* ${fact}\n</observations>`;
const threadId = 'thread-one';
const resourceId = 'resource';
function message(text: string, thread = threadId): MastraDBMessage {
  return {
    id: randomUUID(),
    threadId: thread,
    resourceId,
    createdAt: new Date(),
    role: 'user',
    type: 'text',
    content: { format: 2, parts: [{ type: 'text', text }] },
  };
}
function scripted(reply: (prompt: string, call: number) => string) {
  const prompts: string[] = [];
  const model = new MockLanguageModelV2({
    provider: 'mock',
    modelId: 'small-window',
    doStream: async ({ prompt }) => {
      const input = JSON.stringify(prompt);
      prompts.push(input);
      const text = reply(input, prompts.length);
      return {
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: '1' },
          { type: 'text-delta', id: '1', delta: text },
          { type: 'text-end', id: '1' },
          { type: 'finish', finishReason: 'stop', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
        ]),
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
      };
    },
  });
  return { model, prompts };
}
function setup(reply: Parameters<typeof scripted>[0], extractors: Extractor<any>[] = []) {
  const { model, prompts } = scripted(reply);
  const storage = new InMemoryMemory({ db: new InMemoryDB() });
  const om = new ObservationalMemory({
    storage,
    observation: { model, threadTitle: true, extract: extractors },
    reflection: { model },
  });
  return { om, runner: om.observer, storage, prompts };
}
const pair = () => [message('first-payload'), message('last-payload')];

describe('Observer context overflow', () => {
  it.each([false, true])('answers this turn and the next without losing rows (one large paste: %s)', async paste => {
    const accepted: string[] = [];
    const { model, prompts } = scripted(prompt => {
      const rows = prompt.match(/invoice-\d+/g) ?? [];
      if (rows.length > 400) throw overflow();
      accepted.push(...rows);
      return observation('Processed invoices');
    });
    const memory = new Memory({
      storage: new InMemoryStore(),
      options: {
        lastMessages: false,
        observationalMemory: { model, ...(!paste && { observation: { messageTokens: 1000, bufferTokens: false } }) },
      },
    });
    const agent = new Agent({
      id: 'chat',
      name: 'chat',
      instructions: 'Reply ok',
      memory,
      model: scripted(() => 'ok').model,
    });
    const thread = randomUUID();
    const say = async (text: string) => {
      const stream = await agent.stream(text, { memory: { thread, resource: resourceId } });
      await stream.consumeStream();
      await memory.settled();
      expect(await stream.text).toBe('ok');
    };
    const rows = Array.from(
      { length: paste ? 1600 : 500 },
      (_, i) => `invoice-${i} | ${'value '.repeat(paste ? 24 : 1)}`,
    );
    if (paste) await say(rows.join('\n'));
    else {
      await say(rows.slice(0, 100).join('\n'));
      await say(rows.slice(100).join('\n'));
    }
    await say('still there?');
    expect(prompts.length).toBeGreaterThan(2);
    expect(accepted).toEqual(rows.map(row => row.split(' ')[0]));
  });

  it('splits between threads first, then inside one thread, and keeps the results separate', async () => {
    const second = 'thread-two';
    const { runner, prompts } = setup(prompt => {
      const labels = prompt.match(/(?:first|last|other)-payload/g) ?? [];
      if (labels.length > 1) throw overflow();
      const id = labels[0] === 'other-payload' ? second : threadId;
      return `<observations>\n<thread id="${id}">\n* saved ${labels[0]?.split('-')[0]}\n</thread>\n</observations>`;
    });
    const out = await runner.callMultiThread(
      undefined,
      new Map([
        [threadId, pair()],
        [second, [message('other-payload', second)]],
      ]),
      [threadId, second],
    );
    expect(prompts).toHaveLength(5);
    expect(prompts[3]).toContain('saved first');
    expect(out.results.get(threadId)?.observations).toMatch(/saved first[\s\S]*saved last/);
    expect(out.results.get(second)?.observations.trim()).toBe('* saved other');
    expect(out.usage?.totalTokens).toBe(45);
  });

  it.each([false, true])('carries context forward and sums usage (updated hints: %s)', async update => {
    const { runner, prompts } = setup((_, call) => {
      if (call === 1) throw overflow(502);
      const name = call === 2 ? 'older' : 'newer';
      return (
        observation(`${name} fact`) +
        (call === 2 || update
          ? `\n<current-task>${name} task</current-task>\n<thread-title>${name} title</thread-title>`
          : '')
      );
    });
    const result = await runner.call('previous fact', pair());
    expect(prompts).toHaveLength(3);
    expect(prompts[1]).not.toContain('last-payload');
    for (const value of ['previous fact', 'older fact', 'older task', 'older title'])
      expect(prompts[2]).toContain(value);
    const name = update ? 'newer' : 'older';
    expect(result).toMatchObject({
      currentTask: `${name} task`,
      threadTitle: `${name} title`,
      usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
    });
    expect(result.observations).toMatch(/older fact[\s\S]*newer fact/);
  });

  it('keeps inline and structured values found only in the older half', async () => {
    const { runner } = setup(
      (_, call) => {
        if (call === 1) throw overflow();
        if (call === 2)
          return observation('mood noted') + '\n<extracted-values>\n{"city":"Paris"}\n</extracted-values>';
        if (call === 3) return '{"profile":{"mood":"calm"}}';
        if (call === 4) return observation('meeting ended');
        return '{}';
      },
      [
        new Extractor({ name: 'city', instructions: 'Find city.' }),
        new Extractor({ name: 'profile', instructions: 'Find mood.', schema: z.object({ mood: z.string() }) }),
      ],
    );
    const result = await runner.call(undefined, pair());
    expect(result.extractedValues).toMatchObject({ city: 'Paris', profile: { mood: 'calm' } });
  });

  it('does not commit either half when the newer request fails', async () => {
    const { om, prompts, storage } = setup((_, call) => {
      if (call === 1) throw overflow();
      if (call === 2) return observation('older fact');
      throw invalid();
    });
    await om.getOrCreateRecord(threadId, resourceId);
    const save = vi.spyOn(storage, 'updateActiveObservations');
    await expect(om.observe({ threadId, resourceId, messages: pair(), force: true })).rejects.toThrow();
    expect(prompts).toHaveLength(3);
    expect(save).not.toHaveBeenCalled();
    expect((await om.getOrCreateRecord(threadId, resourceId)).observedMessageIds ?? []).toHaveLength(0);
  });

  it('buffers both halves as a single chunk', async () => {
    const { om, storage } = setup((_, call) => {
      if (call === 1) throw overflow();
      return observation(`fact ${call}`);
    });
    const messages = pair();
    await storage.saveThread({
      thread: { id: threadId, resourceId, title: 'chat', createdAt: new Date(), updatedAt: new Date() },
    });
    await storage.saveMessages({ messages });
    await om.buffer({ threadId, resourceId, messages, skipMinimumTokenCheck: true });
    const chunks = (await om.getOrCreateRecord(threadId, resourceId)).bufferedObservationChunks;
    expect(chunks).toHaveLength(1);
    expect(chunks?.[0]?.observations).toMatch(/fact 2[\s\S]*fact 3/);
  });

  it('stops descending when even the smallest request is rejected', async () => {
    const { runner, prompts } = setup(() => {
      throw overflow();
    });
    await expect(runner.call(undefined, [message('a'.repeat(8000))])).rejects.toThrow(/prompt is too long/);
    expect(prompts).toHaveLength(4);
  });

  it.each(['invalid', 'abort', 'between'])('stops on %s without another call', async mode => {
    const controller = new AbortController();
    const { runner, prompts } = setup((_, call) => {
      if (mode === 'invalid') throw invalid();
      if (mode === 'abort' || call === 2) controller.abort();
      if (call === 2) return observation('older fact');
      throw overflow();
    });
    await expect(runner.call(undefined, pair(), controller.signal)).rejects.toThrow();
    expect(prompts).toHaveLength(mode === 'between' ? 2 : 1);
  });

  it('does not cache fragment estimates on the original text or split a surrogate pair', async () => {
    const { runner, prompts } = setup((_, call) => {
      if (call === 1) throw overflow();
      return observation('read fragment');
    });
    const msg = message('x'.repeat(1499) + '\u{1f600}' + 'y'.repeat(1499));
    new TokenCounter().countMessages([msg]);
    const before = structuredClone(msg);
    await runner.call(undefined, [msg]);
    expect(prompts[2]).toContain('\u{1f600}');
    expect(msg).toEqual(before);
  });

  it('keeps the tool name, arguments and result across a part split without editing the source', async () => {
    const { runner, prompts } = setup((_, call) => {
      if (call === 1) throw overflow();
      return observation(call === 2 ? 'looked up Oslo' : 'found rain');
    });
    const msg = message('');
    msg.role = 'assistant';
    const tool = { toolCallId: 'forecast-1', toolName: 'forecast', args: { city: 'Oslo' } };
    msg.content.parts = [
      { type: 'tool-invocation', toolInvocation: { ...tool, state: 'call' } },
      { type: 'tool-invocation', toolInvocation: { ...tool, state: 'result', result: 'rain' } },
    ];
    // Normal token counting caches estimates on the parts, even without a split.
    new TokenCounter().countMessages([msg]);
    const before = structuredClone(msg);
    await runner.call(undefined, [msg]);
    expect(prompts[1]).toContain('Oslo');
    expect(prompts[2]).toContain('forecast');
    expect(prompts[2]).toContain('looked up Oslo');
    expect(prompts[2]).toContain('rain');
    expect(msg).toEqual(before);
  });
});
