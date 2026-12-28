import { randomUUID } from 'node:crypto';
import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import { InMemoryStore } from '@mastra/core/storage';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { LibSQLStore } from '../../../../../../stores/libsql/src/storage';
import { Memory } from '../../../index';
import { Extractor } from '../extractor';
import { RETRY_CONFIG } from '../retry';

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
const REPEATING = 'getLanguageModel().doGenerate(options): PromiseLike<LanguageModelV2GenerateResult>, '.repeat(100);

const failures = [
  'AbortError',
  'TimeoutError',
  'custom error',
  'repetition',
  'empty',
  'idle timeout',
  'extraction',
] as const;
type Failure = (typeof failures)[number] | 'user abort' | 'abort extraction' | 'abort retry';

async function run(
  storage: InMemoryStore | LibSQLStore,
  stage: 'observer' | 'reflector',
  failure: Failure,
  failurePolicy: 'abort' | 'continue',
) {
  const controller = new AbortController();
  const observations = Array.from({ length: 60 }, (_, i) => `* User shared distinct note ${i} about topic ${i * 7}.`);
  const extracting = failure === 'extraction' || failure === 'abort extraction';
  let failing = true;
  let observedInput = '';
  let failuresSeen = 0;
  const model = (name: 'observer' | 'reflector') =>
    new MockLanguageModelV2({
      provider: 'mock',
      modelId: name,
      doStream: async ({ prompt, abortSignal }) => {
        const input = JSON.stringify(prompt);
        const extractionCall = input.includes('Extract structured data from');
        if (stage === name && failing && extracting === extractionCall) {
          failuresSeen++;
          switch (failure) {
            case 'user abort':
            case 'abort extraction':
              controller.abort();
              break;
            case 'abort retry':
              setTimeout(() => controller.abort(), 10);
              throw Object.assign(new Error('unavailable'), { statusCode: 503 });
            case 'custom error':
              throw new Error('wrapper budget exceeded');
            case 'repetition':
              return reply(REPEATING);
            case 'empty':
              return reply('');
            case 'idle timeout':
              return new Promise<never>((_, reject) =>
                abortSignal?.addEventListener('abort', () => reject(abortSignal.reason), { once: true }),
              );
            case 'TimeoutError':
              throw new DOMException('time budget exceeded', 'TimeoutError');
          }
          throw new DOMException('time budget exceeded', 'AbortError');
        }
        if (extractionCall) return reply('{}');
        if (name === 'observer') observedInput += input;
        return reply(
          name === 'observer'
            ? `<observations>\n${observations.join('\n')}\n</observations>`
            : '<observations>\n* User shared notes.\n</observations>',
        );
      },
    });
  const extract = extracting
    ? [new Extractor({ name: 'Priority', instructions: 'Extract priority.', schema: z.object({ level: z.string() }) })]
    : undefined;
  const maxRetries = failure === 'abort retry' ? 1 : 0;
  const memory = new Memory({
    storage,
    options: {
      observationalMemory: {
        observation: {
          model: model('observer'),
          maxRetries,
          failurePolicy,
          bufferTokens: false,
          messageTokens: 400,
          extract: stage === 'observer' ? extract : undefined,
        },
        reflection: {
          model: model('reflector'),
          maxRetries,
          failurePolicy,
          observationTokens: stage === 'reflector' ? 200 : 40000,
          extract: stage === 'reflector' ? extract : undefined,
        },
      },
    },
  });
  const agent = new Agent({
    id: 'agent',
    name: 'agent',
    instructions: 'help',
    model: new MockLanguageModelV2({ doStream: async () => reply('answered') }),
    memory,
  });
  const thread = randomUUID();
  const say = async (text: string) => {
    const stream = await agent.stream(text, { memory: { thread, resource: 'user' }, abortSignal: controller.signal });
    await stream.consumeStream({ onError() {} });
    const answer = await stream.text.catch(() => '');
    await memory.settled();
    return { answer, tripwire: stream.tripwire };
  };
  const first = await say(`FAILED-INPUT ${'item costs thirteen euro; '.repeat(90)}`);
  expect(failuresSeen).toBeGreaterThan(0);
  failing = false;
  if (['user abort', 'abort extraction', 'abort retry'].includes(failure)) {
    expect(controller.signal.aborted).toBe(true);
    expect(failuresSeen).toBe(1);
    expect(first.answer).toBe('');
    return;
  }
  if (failurePolicy === 'abort') {
    expect(first.tripwire).toBeDefined();
    expect(first.answer).toBe('');
    return;
  }
  expect(first.tripwire).toBeUndefined();
  expect(first.answer).toBe('answered');
  const record = await (await storage.getStore('memory'))!.getObservationalMemory(thread, 'user');
  if (stage === 'observer') {
    expect(record?.lastObservedAt).toBeFalsy();
    observedInput = '';
    await say('next message');
    expect(observedInput).toContain('FAILED-INPUT');
  } else {
    expect(record?.activeObservations).toContain('distinct note 59');
  }
}

describe.each(['memory', 'libsql'])('%s', store => {
  describe.each(['observer', 'reflector'] as const)('%s', stage => {
    describe.each(['continue', 'abort'] as const)('%s', policy => {
      it.each<Failure>([...failures, 'user abort', 'abort extraction', 'abort retry'])('handles %s', async failure => {
        const storage =
          store === 'libsql' ? new LibSQLStore({ id: randomUUID(), url: ':memory:' }) : new InMemoryStore();
        const timeout = RETRY_CONFIG.modelCallIdleTimeoutMs;
        try {
          if (failure === 'idle timeout') RETRY_CONFIG.modelCallIdleTimeoutMs = 100;
          await run(storage, stage, failure, policy);
        } finally {
          RETRY_CONFIG.modelCallIdleTimeoutMs = timeout;
          if (storage instanceof LibSQLStore) await storage.close();
        }
      });
    });
  });
});
