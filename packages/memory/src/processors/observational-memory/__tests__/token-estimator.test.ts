import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import type { MastraDBMessage } from '@mastra/core/agent';
import { InMemoryStore } from '@mastra/core/storage';
import { estimateTokenCount } from 'tokenx';
import { afterEach, expect, it, vi } from 'vitest';
import { Memory } from '../../../index';
import { TokenCounter } from '../token-counter';

const input = 'Paris,France,42\n'.repeat(200);
const scope = { threadId: 'thread', resourceId: 'r' };
const summary = '<observations>\n* City: Paris\n</observations>';

function message(text = input, i = 0): MastraDBMessage {
  return {
    ...scope,
    id: `m${i}`,
    createdAt: new Date(1700000000000 + i),
    role: 'user',
    content: { format: 2, parts: [{ type: 'text', text }] },
  };
}

function model(text: string, seen: string[] = []) {
  const usage = { inputTokens: 20, outputTokens: 10, totalTokens: 30 };
  return new MockLanguageModelV2({
    doGenerate: async () => ({ content: [{ type: 'text', text }], finishReason: 'stop', usage, warnings: [] }),
    doStream: async ({ prompt }) => {
      seen.push(JSON.stringify(prompt));
      return {
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: 't' },
          { type: 'text-delta', id: 't', delta: text },
          { type: 'text-end', id: 't' },
          { type: 'finish', finishReason: 'stop', usage },
        ]),
      };
    },
  });
}

class DoubleCounter {
  id = 'double';
  factor = 2;
  countString(text: string) {
    return this.factor * estimateTokenCount(text);
  }
}

function setup(tokenEstimator?: { id: string; countString(text: string): number }) {
  const seen: string[] = [];
  const memory = new Memory({
    storage: new InMemoryStore(),
    options: {
      observationalMemory: {
        model: model(summary, seen),
        observation: { messageTokens: Math.floor(estimateTokenCount(input) * 1.5), bufferTokens: false },
        tokenEstimator,
      },
    },
  });
  const agent = new Agent({ id: 'a', name: 'a', instructions: 'Reply briefly.', memory, model: model('Noted.') });
  return {
    memory,
    seen,
    answer: () => agent.generate(input, { memory: { thread: scope.threadId, resource: scope.resourceId } }),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

it('observes earlier through Memory with a class estimator that uses this', async () => {
  const stock = setup();
  const custom = setup(new DoubleCounter());
  expect((await stock.answer()).text).toBe('Noted.');
  expect(stock.seen).toHaveLength(0);
  expect((await custom.answer()).text).toBe('Noted.');
  expect(custom.seen.join('')).toContain('Paris,France');
});

it('reuses saved counts only for the same id, including an id named tokenx', () => {
  const m = message();
  const stock = new TokenCounter().countMessage(m);
  const countString = vi.fn((s: string) => (s === input ? 17.2 : estimateTokenCount(s)));
  const custom = new TokenCounter({ tokenEstimator: { id: 'tokenx', countString } });
  expect(custom.countMessage(m)).toBe(stock - estimateTokenCount(input) + 18);
  const saved = structuredClone(m);
  new TokenCounter({ tokenEstimator: { id: 'tokenx', countString } }).countMessage(saved);
  expect(countString.mock.calls.filter(([text]) => text === input)).toHaveLength(1);
  new TokenCounter({ tokenEstimator: { id: 'other', countString } }).countMessage(saved);
  expect(countString.mock.calls.filter(([text]) => text === input)).toHaveLength(2);
  expect(custom.countString('')).toBe(0);
  expect(countString).not.toHaveBeenCalledWith('');
});

it('keeps default retention independent of the observation model when no estimator is set', async () => {
  const memory = new Memory({
    storage: new InMemoryStore(),
    options: { observationalMemory: { model: 'anthropic/claude-sonnet-4-5' } },
  });
  const engine = (await memory.omEngine)!;
  // PNG header for a 1024 x 1024 image.
  const png = Buffer.from('89504e470d0a1a0a0000000d494844520000040000000400080200000000000000', 'hex');
  const image = message('', 1);
  image.content.parts = [{ type: 'image', image: `data:image/png;base64,${png.toString('base64')}` }];
  expect(
    await engine.getObservedMessageIdsForCleanup({
      ...scope,
      messages: [message('old'), image],
      observedMessageIds: ['m0'],
      retentionFloor: 1428,
    }),
  ).toEqual([]);
});

it('keeps custom counts through retention and the next threshold check', async () => {
  const countString = vi.fn((s: string) => (s === input ? 1000 : 1));
  const engine = (await setup({ id: 'floor', countString }).memory.omEngine)!;
  const messages = [message('old'), message(input, 1)];
  const counter = engine.getTokenCounter();
  counter.countMessages(messages);
  await engine.getObservedMessageIdsForCleanup({ ...scope, messages, observedMessageIds: ['m0'], retentionFloor: 100 });
  counter.countMessages(structuredClone(messages));
  expect(countString.mock.calls.filter(([text]) => text === input)).toHaveLength(1);
});

it.each(['throw', NaN, Infinity, -1, 'invalid'])('falls back without caching or logging text for %s', async value => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const invalid = vi.fn().mockReturnValue(value);
  const tokenEstimator = {
    id: `bad-${value}`,
    countString(text: string) {
      if (value === 'throw') throw new Error(text);
      return invalid();
    },
  };
  const counter = new TokenCounter({ tokenEstimator });
  const m = message();
  expect(counter.countMessage(m)).toBe(new TokenCounter().countMessage(message()));
  expect((await setup(tokenEstimator).answer()).text).toBe('Noted.');
  expect(warn).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(warn.mock.calls)).not.toContain('Paris,France');
  tokenEstimator.countString = () => 123;
  expect(counter.countMessage(m)).toBe(counter.countMessage(message()));
  expect(JSON.stringify(m)).toContain(`v9:custom:${tokenEstimator.id}`);
});

it.each(['', '   '])('requires a nonblank estimator id (%s)', id => {
  expect(() => new TokenCounter({ tokenEstimator: { id, countString: () => 0 } })).toThrow(/id/i);
});

async function history() {
  const { memory } = setup({ id: 'budget', countString: text => (text.startsWith('row') ? 300 : 1) });
  await memory.saveThread({
    thread: { id: scope.threadId, resourceId: scope.resourceId, createdAt: new Date(), updatedAt: new Date() },
  });
  await memory.saveMessages({ messages: [message('row-old'), message('row-new', 1)] });
  return memory;
}

it('uses the configured estimator for token-limited recall', async () => {
  const memory = await history();
  const result = await memory.recall({
    ...scope,
    threadConfig: { messageHistory: { maxTokens: 500, atMaxRemoveTokens: 0 } },
  });
  expect(result.messages.map(m => m.id)).toEqual(['m1']);
});

it('uses the configured estimator to bound summarizeThread input', async () => {
  const memory = await history();
  const seen: string[] = [];
  await memory.summarizeThread({ ...scope, maxInputTokens: 500, model: model(summary, seen) });
  expect(seen[0]).toContain('row-new');
  expect(seen[0]).not.toContain('row-old');
});

it('guard: keeps stock and subclass sources and image estimates', () => {
  class Custom extends TokenCounter {
    override countString(text: string) {
      return estimateTokenCount(text);
    }
  }
  const m = message();
  const stock = new TokenCounter();
  stock.countMessage(m);
  expect(JSON.stringify(m)).toContain('v9:tokenx');
  new Custom().countMessage(m);
  expect(JSON.stringify(m)).toContain('v9:custom"');
  const image = message();
  image.content.parts = [{ type: 'image', image: 'https://example.com/pic.png' }];
  const custom = new TokenCounter({
    tokenEstimator: { id: 'image', countString: s => (s === 'user' ? estimateTokenCount(s) : 99999) },
  });
  expect(custom.countMessage(image)).toBe(stock.countMessage(image));
});
