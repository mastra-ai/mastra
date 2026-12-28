import { randomUUID } from 'node:crypto';
import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { LibSQLStore } from '../../../../../../stores/libsql/src/storage';
import { Memory } from '../../../index';
import { isOmModelExecutionError } from '../error';
import { extractStructuredValues } from '../extraction-runner';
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
const internal = [
  'snapshot',
  'processInput',
  'processInputStep',
  'snapshot extraction',
  'snapshot retry',
  'refusal',
] as const;
type Failure =
  | (typeof internal)[number]
  | (typeof failures)[number]
  | 'user abort'
  | 'abort extraction'
  | 'abort retry';

async function run(
  storage: InMemoryStore | LibSQLStore,
  stage: 'observer' | 'reflector',
  failure: Failure,
  failurePolicy: 'abort' | 'continue',
) {
  const controller = new AbortController();
  const observations = Array.from({ length: 60 }, (_, i) => `* User shared distinct note ${i} about topic ${i * 7}.`);
  const extracting = failure === 'snapshot extraction' || failure === 'extraction' || failure === 'abort extraction';
  const internalFailure = internal.some(k => k === failure);
  let injected = 0;
  const fail = (): never => {
    injected++;
    throw new Error('processor unavailable');
  };
  const inputProcessors =
    failure === 'processInput'
      ? [{ id: 'bad-input', processInput: fail }]
      : failure === 'processInputStep'
        ? [{ id: 'bad-step', processInputStep: fail }]
        : [];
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
            case 'refusal':
              return reply("I'm sorry, but I can't help with that.");
            case 'snapshot retry':
              throw Object.assign(new Error('service unavailable'), { statusCode: 503 });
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
  const maxRetries = failure === 'snapshot retry' || failure === 'abort retry' ? 1 : 0;
  const memory = new Memory({
    storage,
    options: {
      observationalMemory: {
        observation: {
          model: model('observer'),
          inputProcessors: stage === 'observer' ? inputProcessors : [],
          maxRetries,
          failurePolicy,
          bufferTokens: false,
          messageTokens: 400,
          extract: stage === 'observer' ? extract : undefined,
        },
        reflection: {
          model: model('reflector'),
          inputProcessors: stage === 'reflector' ? inputProcessors : [],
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
  const mastra = internalFailure ? new Mastra({ agents: { agent }, storage }) : undefined;
  const log = mastra && vi.spyOn(mastra.getLogger(), 'error');
  if (failure.startsWith('snapshot')) {
    await storage.init();
    const workflows = (await storage.getStore('workflows'))!;
    const persist = workflows.persistWorkflowSnapshot.bind(workflows);
    // The actor starts first, then Observer, then Reflector. Extraction and retry each start a new loop.
    const target = (stage === 'observer' ? 2 : 3) + (failure === 'snapshot' ? 0 : 1);
    let loops = 0;
    vi.spyOn(workflows, 'persistWorkflowSnapshot').mockImplementation(async args => {
      if (args.workflowName === 'agentic-loop' && ++loops === target) {
        injected++;
        if (failure === 'snapshot extraction') throw new DOMException('storage timeout', 'AbortError');
        throw new Error('snapshot write failed');
      }
      return persist(args);
    });
  }
  const thread = randomUUID();
  const say = async (text: string) => {
    const stream = await agent.stream(text, { memory: { thread, resource: 'user' }, abortSignal: controller.signal });
    await stream.consumeStream({ onError() {} });
    const answer = await stream.text.catch(() => '');
    await memory.settled();
    return { answer, tripwire: stream.tripwire };
  };
  const first = await say(`FAILED-INPUT ${'item costs thirteen euro; '.repeat(90)}`);
  if (internalFailure) {
    if (failure === 'refusal') {
      expect(first.answer).toBe('answered');
      expect(log).toHaveBeenCalledWith(
        'OM observer provider call failed',
        expect.objectContaining({ threadId: thread }),
      );
    } else {
      expect(injected).toBe(1);
      expect(failuresSeen).toBe(failure === 'snapshot retry' ? 1 : 0);
      expect(first.answer).toBe('');
      expect(first.tripwire).toBeDefined();
    }
    return;
  }
  expect(failuresSeen).toBeGreaterThan(0);
  failing = false;
  if (['user abort', 'abort extraction', 'abort retry'].includes(failure)) {
    expect(controller.signal.aborted).toBe(true);
    expect(failuresSeen).toBe(1);
    expect(first.answer).toBe('');
    return;
  }
  if (failurePolicy === 'abort' && !(failure === 'empty' && stage === 'observer')) {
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
    await say(failure === 'empty' ? 'next message '.repeat(300) : 'next message');
    expect(observedInput).toContain('FAILED-INPUT');
  } else {
    expect(record?.activeObservations).toContain('distinct note 59');
  }
}

// Core warns once per agent ID, so exercise the healthy turn before any failing calls.
it('does not warn about processor retries on a healthy turn', async () => {
  const storage = new InMemoryStore({ id: randomUUID() });
  const notes = Array.from({ length: 60 }, (_, i) => `* User shared distinct note ${i} about topic ${i * 7}.`);
  const observe = vi.fn(async () => reply(`<observations>\n${notes.join('\n')}\n</observations>`));
  const reflect = vi.fn(async () => reply('<observations>\n* User shared notes.\n</observations>'));
  const memory = new Memory({
    storage,
    options: {
      observationalMemory: {
        observation: { model: new MockLanguageModelV2({ doStream: observe }), messageTokens: 400, bufferTokens: false },
        reflection: { model: new MockLanguageModelV2({ doStream: reflect }), observationTokens: 200 },
      },
    },
  });
  const agent = new Agent({
    id: 'healthy',
    name: 'healthy',
    instructions: 'help',
    model: new MockLanguageModelV2({ doStream: async () => reply('answered') }),
    memory,
  });
  const warn = vi.fn();
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn,
    error: vi.fn(),
    trackException: vi.fn(),
    getTransports: vi.fn().mockReturnValue(new Map()),
    listLogs: vi.fn(),
    listLogsByRunId: vi.fn(),
  };
  new Mastra({ agents: { agent }, storage, logger });
  const stream = await agent.stream('item costs thirteen euro; '.repeat(90), {
    memory: { thread: randomUUID(), resource: 'user' },
  });
  await stream.consumeStream();
  await memory.settled();
  expect(await stream.text).toBe('answered');
  expect(observe).toHaveBeenCalled();
  expect(reflect).toHaveBeenCalled();
  expect(warn.mock.calls.map(([message]) => message)).not.toContainEqual(
    expect.stringContaining('maxProcessorRetries'),
  );
});

describe.each(['memory', 'libsql'])('%s', store => {
  describe.each(['observer', 'reflector'] as const)('%s', stage => {
    it.each(internal.filter(f => f !== 'refusal' || stage === 'observer'))(
      'keeps %s distinct from model errors',
      async failure => {
        const storage =
          store === 'libsql' ? new LibSQLStore({ id: randomUUID(), url: ':memory:' }) : new InMemoryStore();
        try {
          await run(storage, stage, failure, 'continue');
        } finally {
          vi.restoreAllMocks();
          if (storage instanceof LibSQLStore) await storage.close();
        }
      },
    );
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

it('isolates overlapping structured extractions on one agent', async () => {
  let start!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => {
    start = resolve;
  });
  const waiting = new Promise<void>(resolve => {
    release = resolve;
  });
  let inputs = 0;
  const agent = new Agent({
    id: 'shared',
    name: 'shared',
    instructions: 'extract',
    inputProcessors: [
      {
        id: 'storage',
        processInput: async ({ messages }) => {
          if (++inputs === 2) throw new DOMException('storage timeout', 'AbortError');
          return messages;
        },
      },
    ],
    model: new MockLanguageModelV2({
      doStream: async () => {
        start();
        await waiting;
        throw new DOMException('provider timeout', 'AbortError');
      },
    }),
  });
  const extract = () =>
    extractStructuredValues({
      agent,
      source: 'observer',
      extractors: [
        new Extractor({ name: 'Priority', instructions: 'Extract priority.', schema: z.object({ level: z.string() }) }),
      ],
    }).catch(error => error);
  const first = extract();
  await started;
  const second = extract();
  release();
  const [provider, storage] = await Promise.all([first, second]);
  expect(isOmModelExecutionError(provider)).toBe(true);
  expect(storage).toBeInstanceOf(Error);
  expect(isOmModelExecutionError(storage)).toBe(false);
});
