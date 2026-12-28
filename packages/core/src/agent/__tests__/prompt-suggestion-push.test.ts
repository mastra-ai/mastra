import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';

import { EventEmitterPubSub } from '../../events/event-emitter';
import type { PubSub } from '../../events/pubsub';
import { MastraLogger } from '../../logger';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { getThreadPromptSuggestion } from '../../memory/types';
import type { StorageThreadType } from '../../memory/types';
import { RequestContext } from '../../request-context';
import { createTool } from '../../tools';
import { Agent } from '../agent';
import { createDurableAgent } from '../durable/create-durable-agent';
import { createEventedAgent } from '../durable/create-evented-agent';
import { PROMPT_SUGGESTION_TIMEOUT_MS } from '../prompt-suggestion/generate';
import type { AgentThreadSubscription } from '../types';

const RESOURCE = 'traveller';
const QUESTION = 'Do you want the 2-day or the 3-day itinerary?';
const ENGINES = ['agent', 'durable', 'evented'] as const;
type Engine = (typeof ENGINES)[number];

const usage = { inputTokens: 10, outputTokens: 20, totalTokens: 30 };

/** A model answering `text`, from stream() and generate() alike. `ready` holds every answer back. */
function textModel(text: string, ready: Promise<void> = Promise.resolve()) {
  return new MockLanguageModelV2({
    doGenerate: async () => {
      await ready;
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        finishReason: 'stop' as const,
        usage,
        content: [{ type: 'text' as const, text }],
      };
    },
    doStream: async () => {
      await ready;
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        stream: convertArrayToReadableStream([
          { type: 'stream-start' as const, warnings: [] },
          { type: 'response-metadata' as const, id: 'reply', modelId: 'mock-model-id', timestamp: new Date(0) },
          { type: 'text-start' as const, id: 'text-1' },
          { type: 'text-delta' as const, id: 'text-1', delta: text },
          { type: 'text-end' as const, id: 'text-1' },
          { type: 'finish' as const, finishReason: 'stop' as const, usage },
        ]),
      };
    },
  });
}

/** A model that says it books, calls the `book` tool, then answers `text`. */
function bookingModel(text: string) {
  return new MockLanguageModelV2({
    doStream: async ({ prompt }) => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
      stream: convertArrayToReadableStream(
        prompt.some(message => message.role === 'tool')
          ? [
              { type: 'stream-start' as const, warnings: [] },
              { type: 'text-start' as const, id: 'text-1' },
              { type: 'text-delta' as const, id: 'text-1', delta: text },
              { type: 'text-end' as const, id: 'text-1' },
              { type: 'finish' as const, finishReason: 'stop' as const, usage },
            ]
          : [
              { type: 'stream-start' as const, warnings: [] },
              { type: 'text-start' as const, id: 'text-0' },
              { type: 'text-delta' as const, id: 'text-0', delta: 'Booking it now.' },
              { type: 'text-end' as const, id: 'text-0' },
              { type: 'tool-call' as const, toolCallId: 'call-book', toolName: 'book', input: '{}' },
              { type: 'finish' as const, finishReason: 'tool-calls' as const, usage },
            ],
      ),
    }),
  });
}

const bookTool = createTool({
  id: 'book',
  description: 'Books the trip',
  inputSchema: z.object({}),
  requireApproval: true,
  execute: async () => ({ booked: true }),
});

/** A suggestion model that answers only once the test releases it. */
function slowSuggestionModel(text = 'The 3-day one') {
  let release!: () => void;
  const released = new Promise<void>(resolve => {
    release = resolve;
  });
  const model = textModel(text, released);
  const calls = () => model.doGenerateCalls.length + model.doStreamCalls.length;
  return { model, release, calls };
}

function makeRunner(engine: Engine, agent: Agent, pubsub: PubSub) {
  if (engine === 'durable') return createDurableAgent({ agent, pubsub });
  if (engine === 'evented') return createEventedAgent({ agent, pubsub });
  return agent;
}

/** Reads a run's stream to its end and returns its chunks. */
async function drain<TChunk>(result: { fullStream: AsyncIterable<TChunk>; cleanup?: () => void }) {
  const chunks: TChunk[] = [];
  try {
    for await (const chunk of result.fullStream) chunks.push(chunk);
  } finally {
    result.cleanup?.();
  }
  return chunks;
}

const settle = () => new Promise(resolve => setTimeout(resolve, 50));

async function savedSuggestion(memory: MockMemory, threadId: string) {
  return getThreadPromptSuggestion((await memory.getThreadById({ threadId }))?.metadata);
}

async function lastAssistantMessageId(memory: MockMemory, threadId: string) {
  const { messages } = await memory.recall({ threadId, resourceId: RESOURCE });
  return messages.findLast(message => message.role === 'assistant')!.id;
}

type LogRecord = { level: string; message: string; fields: unknown };

class RecordingLogger extends MastraLogger {
  records: LogRecord[] = [];
  debug(message: string, fields: unknown) {
    this.records.push({ level: 'debug', message, fields });
  }
  info(message: string, fields: unknown) {
    this.records.push({ level: 'info', message, fields });
  }
  warn(message: string, fields: unknown) {
    this.records.push({ level: 'warn', message, fields });
  }
  error(message: string, fields: unknown) {
    this.records.push({ level: 'error', message, fields });
  }
}

class FailingSaveMemory extends MockMemory {
  override async updateThreadMetadata(): Promise<StorageThreadType | null> {
    throw new Error('storage down');
  }
}

class FailingSuggestionPubSub extends EventEmitterPubSub {
  override async publish(...args: Parameters<EventEmitterPubSub['publish']>) {
    if (args[1].type === 'prompt-suggestion') throw new Error('pubsub down');
    return super.publish(...args);
  }
}

describe('prompt suggestions after a run', () => {
  const subscriptions: AgentThreadSubscription<unknown, boolean, boolean>[] = [];
  afterEach(() => {
    for (const subscription of subscriptions.splice(0)) subscription.unsubscribe();
  });

  /** A planner agent on `engine`, registered with Mastra, that asks the user a question. */
  function setup(engine: Engine = 'agent', overrides: Partial<ConstructorParameters<typeof Agent>[0]> = {}) {
    const suggestion = slowSuggestionModel();
    const memory = new MockMemory();
    const pubsub = new EventEmitterPubSub();
    const agent = new Agent({
      id: 'planner',
      name: 'Planner',
      instructions: 'You plan trips.',
      model: textModel(QUESTION),
      memory,
      pubsub,
      ...overrides,
    });
    const runner = makeRunner(engine, agent, pubsub);
    new Mastra({ agents: { planner: runner }, storage: memory.storage, pubsub, logger: false });
    return { agent, runner, memory, suggestion };
  }

  async function watchThread(agent: Agent, threadId: string) {
    const subscription = await agent.subscribeToThread({ threadId, resourceId: RESOURCE });
    subscriptions.push(subscription);
    const chunks: Array<{ type: string }> = [];
    void (async () => {
      for await (const chunk of subscription.stream) chunks.push(chunk as { type: string });
    })();
    return chunks;
  }

  it('saves the suggestion on the thread and pushes it to thread subscribers without holding finish', async () => {
    const { agent, memory, suggestion } = setup();
    const threadId = 'pushed';
    const chunks = await watchThread(agent, threadId);

    const result = await agent.stream('Plan a weekend in Lisbon.', {
      suggestNextPrompt: { model: suggestion.model },
      memory: { thread: threadId, resource: RESOURCE },
    });
    const parts = await drain(result);

    // The run finished while the suggestion model is still waiting.
    expect(parts.map(part => part.type)).toContain('finish');
    await vi.waitFor(() => expect(suggestion.calls()).toBe(1));
    expect(await savedSuggestion(memory, threadId)).toBeUndefined();

    suggestion.release();

    const afterMessageId = await lastAssistantMessageId(memory, threadId);
    await vi.waitFor(() =>
      expect(chunks).toContainEqual({
        type: 'data-prompt-suggestion',
        runId: result.runId,
        from: 'AGENT',
        data: { threadId, text: 'The 3-day one', afterMessageId },
        transient: true,
      }),
    );
    expect(await savedSuggestion(memory, threadId)).toEqual({ text: 'The 3-day one', afterMessageId });
  });

  it('gives the saved suggestion to a client that opens the thread later', async () => {
    const { agent, memory, suggestion } = setup();
    suggestion.release();
    const thread = { threadId: 'opened-later', resourceId: RESOURCE };
    await agent.generate('Plan a weekend in Lisbon.', {
      suggestNextPrompt: { model: suggestion.model },
      memory: { thread: thread.threadId, resource: RESOURCE },
    });
    await vi.waitFor(async () => expect(await savedSuggestion(memory, thread.threadId)).toBeDefined());

    const subscription = await agent.subscribeToThread({ ...thread, withInitialHistory: true });
    subscriptions.push(subscription);
    const first = await subscription.stream[Symbol.asyncIterator]().next();

    expect(first.value).toMatchObject({
      type: 'thread-history',
      payload: {
        promptSuggestion: {
          text: 'The 3-day one',
          afterMessageId: await lastAssistantMessageId(memory, thread.threadId),
        },
      },
    });
  });

  it.each(ENGINES)('does not call the suggestion model when the %s run did not ask for a suggestion', async engine => {
    const { runner, memory, suggestion } = setup(engine);
    suggestion.release();
    const threadId = `not-asked-${engine}`;

    await drain(await runner.stream('Plan a weekend in Lisbon.', { memory: { thread: threadId, resource: RESOURCE } }));
    await settle();

    expect(suggestion.calls()).toBe(0);
    expect(await savedSuggestion(memory, threadId)).toBeUndefined();
  });

  describe.each(ENGINES)('on a thread the user wrote in, a %s run', engine => {
    /** The thread holds one finished turn, whose suggestion was made; returns what the next run does. */
    async function afterFirstTurn() {
      const suggestion = slowSuggestionModel();
      suggestion.release();
      const { runner, memory } = setup(engine, {
        defaultOptions: { suggestNextPrompt: { model: suggestion.model } },
      });
      const thread = { threadId: `answers-user-${engine}`, resourceId: RESOURCE };
      const run = async (options: Record<string, unknown> = {}) =>
        drain(
          await runner.stream('Plan a weekend in Lisbon.', {
            memory: { thread: thread.threadId, resource: RESOURCE },
            ...options,
          }),
        );
      const replies = async () =>
        (await memory.recall(thread)).messages.filter(message => message.role === 'assistant').length;
      await run();
      await vi.waitFor(() => expect(suggestion.calls()).toBe(1));
      await vi.waitFor(async () => expect(await savedSuggestion(memory, thread.threadId)).toBeDefined());
      return { runner, thread, run, replies, calls: suggestion.calls };
    }

    it('suggests again after the next message of the user', async () => {
      const { runner, thread, calls } = await afterFirstTurn();

      runner.sendSignal({ type: 'user', tagName: 'user', contents: 'Make it 3 days.' }, thread);

      await vi.waitFor(() => expect(calls()).toBe(2));
    });

    it.each([
      ['a notification', { type: 'notification', tagName: 'notification', contents: 'CI passed.' }],
      ['a skill that automation started', { type: 'reactive', tagName: 'skill', contents: 'Review the change.' }],
    ] as const)('suggests nothing when %s woke it', async (_name, signal) => {
      const { runner, thread, replies, calls } = await afterFirstTurn();

      runner.sendSignal(signal, thread);

      await vi.waitFor(async () => expect(await replies()).toBe(2));
      await settle();
      expect(calls()).toBe(1);
    });

    it('suggests nothing when it answers in a channel, which has no composer', async () => {
      const { run, calls } = await afterFirstTurn();

      await run({ requestContext: new RequestContext([['channel', { platform: 'slack' }]]) });

      await settle();
      expect(calls()).toBe(1);
    });
  });

  it.each(ENGINES)('suggests nothing after a %s run with structured output', async engine => {
    const { runner, memory, suggestion } = setup(engine, { model: textModel('{"days":3}') });
    suggestion.release();
    const threadId = `structured-${engine}`;

    await drain(
      await runner.stream('Plan a weekend in Lisbon.', {
        structuredOutput: { schema: z.object({ days: z.number() }) },
        suggestNextPrompt: { model: suggestion.model },
        memory: { thread: threadId, resource: RESOURCE },
      }),
    );
    await settle();

    expect(suggestion.calls()).toBe(0);
    expect(await savedSuggestion(memory, threadId)).toBeUndefined();
  });

  it.each(ENGINES)('suggests nothing after a %s run whose answer a processor rejected', async engine => {
    const { runner, memory, suggestion } = setup(engine, {
      model: bookingModel(QUESTION),
      tools: { book: { ...bookTool, requireApproval: false } },
      outputProcessors: [
        {
          id: 'guard',
          processOutputStep: ({ stepNumber, messages, abort }) => (stepNumber === 1 ? abort('blocked') : messages),
        },
      ],
    });
    suggestion.release();
    const threadId = `rejected-${engine}`;

    const parts = await drain(
      await runner.stream('Plan a weekend in Lisbon.', {
        suggestNextPrompt: { model: suggestion.model },
        memory: { thread: threadId, resource: RESOURCE },
      }),
    );
    await settle();

    const finish = parts.find(part => part.type === 'finish');
    expect(finish).toMatchObject({ payload: { stepResult: { reason: 'tripwire' } } });
    expect(suggestion.calls()).toBe(0);
    expect(await savedSuggestion(memory, threadId)).toBeUndefined();
  });

  it.each(ENGINES)("keeps a %s run's own choice when its tool call is approved", async engine => {
    const asked = textModel('The 3-day one');
    const { runner, memory } = setup(engine, {
      model: bookingModel(QUESTION),
      tools: { book: bookTool },
      defaultOptions: { suggestNextPrompt: { model: asked } },
    });
    const bookTrip = async (threadId: string, options: Record<string, unknown>) => {
      const result = await runner.stream('Book a weekend in Lisbon.', {
        ...options,
        memory: { thread: threadId, resource: RESOURCE },
      });
      for await (const chunk of result.fullStream) if (chunk.type === 'tool-call-approval') break;
      await drain(await runner.approveToolCall({ runId: result.runId, toolCallId: 'call-book' }));
    };

    await bookTrip(`approved-off-${engine}`, { suggestNextPrompt: false });
    await bookTrip(`approved-channel-${engine}`, {
      requestContext: new RequestContext([['channel', { platform: 'slack' }]]),
    });
    await settle();
    expect(asked.doGenerateCalls).toHaveLength(0);

    await bookTrip(`approved-on-${engine}`, { suggestNextPrompt: true });
    await vi.waitFor(async () =>
      expect((await savedSuggestion(memory, `approved-on-${engine}`))?.text).toBe('The 3-day one'),
    );
  });

  it('suggests nothing after an aborted run', async () => {
    const { agent, memory, suggestion } = setup();
    suggestion.release();
    const controller = new AbortController();

    const result = await agent.stream('Plan a weekend in Lisbon.', {
      suggestNextPrompt: { model: suggestion.model },
      abortSignal: controller.signal,
      memory: { thread: 'aborted', resource: RESOURCE },
    });
    controller.abort();
    await drain(result);
    await settle();

    expect(suggestion.calls()).toBe(0);
    expect(await savedSuggestion(memory, 'aborted')).toBeUndefined();
  });

  describe('once the run has ended', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('gives up on a suggestion model that never answers', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      // Answers only by failing once its call is aborted, like a provider whose request hangs.
      const neverAnswer = ({ abortSignal }: { abortSignal?: AbortSignal }) =>
        new Promise<never>((_, reject) => {
          abortSignal?.addEventListener('abort', () => reject(abortSignal.reason), { once: true });
        });
      const silentModel = new MockLanguageModelV2({ doGenerate: neverAnswer, doStream: neverAnswer });
      const { agent, memory } = setup();
      const background: Promise<unknown>[] = [];
      let settled = false;

      await agent.generate('Plan a weekend in Lisbon.', {
        suggestNextPrompt: { model: silentModel },
        serverless: { waitUntil: promise => background.push(promise) },
        memory: { thread: 'silent-model', resource: RESOURCE },
      });
      void Promise.all(background).then(() => {
        settled = true;
      });
      await vi.waitFor(() => expect(silentModel.doGenerateCalls).toHaveLength(1));

      await vi.advanceTimersByTimeAsync(PROMPT_SUGGESTION_TIMEOUT_MS - 1_000);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(settled).toBe(true));
      expect(silentModel.doGenerateCalls[0]!.abortSignal?.aborted).toBe(true);
      expect(await savedSuggestion(memory, 'silent-model')).toBeUndefined();
    });
  });

  describe('when the suggestion fails', () => {
    const failures = {
      'the suggestion model throws': () => ({
        suggestionModel: new MockLanguageModelV2({
          doGenerate: async () => {
            throw new Error('provider down');
          },
          doStream: async () => {
            throw new Error('provider down');
          },
        }),
        memory: new MockMemory(),
        pubsub: new EventEmitterPubSub(),
      }),
      'saving it on the thread throws': () => ({
        suggestionModel: textModel('The 3-day one'),
        memory: new FailingSaveMemory(),
        pubsub: new EventEmitterPubSub(),
      }),
      'pushing it to subscribers throws': () => ({
        suggestionModel: textModel('The 3-day one'),
        memory: new MockMemory(),
        pubsub: new FailingSuggestionPubSub(),
      }),
    };

    const cases = ENGINES.flatMap(engine =>
      (Object.keys(failures) as Array<keyof typeof failures>).map(failure => [engine, failure] as const),
    );

    it.each(cases)('leaves a %s run untouched and only warns when %s', async (engine, failure) => {
      const { suggestionModel, memory, pubsub } = failures[failure]();
      const logger = new RecordingLogger();
      const agent = new Agent({
        id: 'planner',
        name: 'Planner',
        instructions: 'You plan trips.',
        model: textModel(QUESTION),
        memory,
        pubsub,
      });
      const runner = makeRunner(engine, agent, pubsub);
      new Mastra({ agents: { planner: runner }, storage: memory.storage, pubsub, logger });
      const threadId = `failing-suggestion-${engine}`;
      const chunks = await watchThread(agent, threadId);

      const parts = await drain(
        await runner.stream('Plan a weekend in Lisbon.', {
          suggestNextPrompt: { model: suggestionModel },
          memory: { thread: threadId, resource: RESOURCE },
        }),
      );
      await vi.waitFor(() =>
        expect(logger.records).toContainEqual(
          expect.objectContaining({ level: 'warn', message: expect.stringMatching(/prompt suggestion|next prompt/) }),
        ),
      );

      const text = parts.map(part => (part.type === 'text-delta' ? part.payload.text : '')).join('');
      expect(text).toBe(QUESTION);
      expect(parts.map(part => part.type)).toContain('finish');
      expect(parts.map(part => part.type)).not.toContain('error');
      expect(chunks.map(chunk => chunk.type)).not.toContain('error');
      expect(logger.records.filter(record => record.level === 'error')).toEqual([]);
    });
  });

  describe('a new run on the same thread', () => {
    it.each(ENGINES)('stops the suggestion still being made for the previous %s run', async engine => {
      const { runner, memory, suggestion } = setup(engine);
      const threadId = `superseded-${engine}`;
      const reply = async (options: { suggestNextPrompt?: { model: MockLanguageModelV2 } }) =>
        drain(
          await runner.stream('Plan a weekend in Lisbon.', {
            ...options,
            memory: { thread: threadId, resource: RESOURCE },
          }),
        );

      await reply({ suggestNextPrompt: { model: suggestion.model } });
      await vi.waitFor(() => expect(suggestion.calls()).toBe(1));
      const firstCall = suggestion.model.doGenerateCalls[0] ?? suggestion.model.doStreamCalls[0];
      expect(firstCall?.abortSignal?.aborted).toBe(false);

      await reply({});
      expect(firstCall?.abortSignal?.aborted).toBe(true);

      suggestion.release();
      await settle();
      expect(await savedSuggestion(memory, threadId)).toBeUndefined();
    });

    it("keeps the owner's suggestion when the run is refused for another resource", async () => {
      const { agent, memory, suggestion } = setup();
      const threadId = 'owned';

      await drain(
        await agent.stream('Plan a weekend in Lisbon.', {
          suggestNextPrompt: { model: suggestion.model },
          memory: { thread: threadId, resource: RESOURCE },
        }),
      );
      await vi.waitFor(() => expect(suggestion.calls()).toBe(1));

      await expect(
        agent.generate('Plan a weekend in Lisbon.', { memory: { thread: threadId, resource: 'someone-else' } }),
      ).rejects.toThrow();
      suggestion.release();

      await vi.waitFor(async () =>
        expect(await savedSuggestion(memory, threadId)).toEqual(expect.objectContaining({ text: 'The 3-day one' })),
      );
    });
  });

  describe.each(ENGINES)("a %s run over the agent's default", engine => {
    const CALLER_TEXT = 'The 3-day itinerary, please';

    /** An agent suggesting by default with `defaultModel`, keeping suggestions to 20 characters. */
    function setupDefaults() {
      const defaultModel = textModel('The 3-day one');
      const callerModel = textModel(CALLER_TEXT);
      const { runner, memory } = setup(engine, {
        id: `planner-defaults-${engine}`,
        defaultOptions: { suggestNextPrompt: { model: defaultModel, maxLength: 20 } },
      });
      const reply = async (
        threadId: string,
        options: { suggestNextPrompt?: boolean | { model: MockLanguageModelV2; maxLength?: number } },
      ) =>
        drain(
          await runner.stream('Plan a weekend in Lisbon.', {
            ...options,
            memory: { thread: threadId, resource: RESOURCE },
          }),
        );
      return { memory, defaultModel, callerModel, reply };
    }

    it.each([
      ['unset', {}],
      ['true', { suggestNextPrompt: true }],
    ])("suggests with the default's settings when the run's value is %s", async (value, options) => {
      const { memory, defaultModel, reply } = setupDefaults();
      const threadId = `defaults-${value}-${engine}`;

      await reply(threadId, options);

      const expected = { text: 'The 3-day one', afterMessageId: await lastAssistantMessageId(memory, threadId) };
      await vi.waitFor(async () => expect(await savedSuggestion(memory, threadId)).toEqual(expected));
      expect(defaultModel.doGenerateCalls).toHaveLength(1);
    });

    it('suggests nothing when the run passes false', async () => {
      const { memory, defaultModel, reply } = setupDefaults();
      const threadId = `defaults-false-${engine}`;

      await reply(threadId, { suggestNextPrompt: false });
      await settle();

      expect(defaultModel.doGenerateCalls).toHaveLength(0);
      expect(await savedSuggestion(memory, threadId)).toBeUndefined();
    });

    it("keeps the default's settings the run doesn't pass", async () => {
      const { memory, defaultModel, callerModel, reply } = setupDefaults();

      await reply(`defaults-model-${engine}`, { suggestNextPrompt: { model: callerModel } });
      await vi.waitFor(() => expect(callerModel.doGenerateCalls).toHaveLength(1));
      await settle();
      // The default's 20-character limit still applies, so the caller model's longer guess is dropped.
      expect(await savedSuggestion(memory, `defaults-model-${engine}`)).toBeUndefined();

      const threadId = `defaults-limit-${engine}`;
      await reply(threadId, { suggestNextPrompt: { model: callerModel, maxLength: 100 } });
      await vi.waitFor(async () => expect((await savedSuggestion(memory, threadId))?.text).toBe(CALLER_TEXT));
      expect(defaultModel.doGenerateCalls).toHaveLength(0);
    });
  });
});
