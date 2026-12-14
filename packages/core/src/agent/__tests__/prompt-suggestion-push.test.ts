import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { EventEmitterPubSub } from '../../events/event-emitter';
import { MastraLogger } from '../../logger';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import type { StorageThreadType } from '../../memory/types';
import { RequestContext } from '../../request-context';
import { Agent } from '../agent';
import { createDurableAgent } from '../durable/create-durable-agent';
import { createEventedAgent } from '../durable/create-evented-agent';
import { PROMPT_SUGGESTION_TIMEOUT_MS } from '../prompt-suggestion/generate';
import type { AgentThreadSubscription } from '../types';

const RESOURCE = 'traveller';
const QUESTION = 'Do you want the 2-day or the 3-day itinerary?';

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

/** Suggestion instructions that hold the suggestion just before its model call until released. */
function gatedInstructions() {
  let reach!: () => void;
  const reached = new Promise<void>(resolve => {
    reach = resolve;
  });
  let release!: () => void;
  const released = new Promise<void>(resolve => {
    release = resolve;
  });
  const instructions = async () => {
    reach();
    await released;
    return 'Guess the next message.';
  };
  return { instructions, reached, release };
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

  function setup() {
    const suggestion = slowSuggestionModel();
    const memory = new MockMemory();
    const agent = new Agent({
      id: 'planner',
      name: 'Planner',
      instructions: 'You plan trips.',
      model: textModel(QUESTION),
      memory,
      pubsub: new EventEmitterPubSub(),
    });
    return { agent, memory, suggestion };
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

  async function lastAssistantMessageId(memory: MockMemory, threadId: string) {
    const { messages } = await memory.recall({ threadId, resourceId: RESOURCE });
    return messages.findLast(message => message.role === 'assistant')!.id;
  }

  it('saves the suggestion on the thread and pushes it to thread subscribers without holding finish', async () => {
    const { agent, memory, suggestion } = setup();
    const threadId = 'pushed';
    const chunks = await watchThread(agent, threadId);
    const onPromptSuggestion = vi.fn();

    const result = await agent.stream('Plan a weekend in Lisbon.', {
      suggestNextPrompt: { model: suggestion.model },
      onPromptSuggestion,
      memory: { thread: threadId, resource: RESOURCE },
    });
    const parts: string[] = [];
    for await (const part of result.fullStream) parts.push(part.type);

    // The run finished while the suggestion model is still waiting.
    expect(parts).toContain('finish');
    await vi.waitFor(() => expect(suggestion.calls()).toBe(1));
    expect(onPromptSuggestion).not.toHaveBeenCalled();

    suggestion.release();

    const afterMessageId = await lastAssistantMessageId(memory, threadId);
    await vi.waitFor(() => expect(onPromptSuggestion).toHaveBeenCalledWith({ text: 'The 3-day one', afterMessageId }));
    const thread = await memory.getThreadById({ threadId });
    expect(thread?.metadata?.mastra).toEqual({ promptSuggestion: { text: 'The 3-day one', afterMessageId } });
    await vi.waitFor(() =>
      expect(chunks).toContainEqual({
        type: 'data-prompt-suggestion',
        data: { threadId, text: 'The 3-day one', afterMessageId },
        transient: true,
      }),
    );
  });

  it("keeps the thread's other Mastra metadata", async () => {
    const { agent, memory, suggestion } = setup();
    const threadId = 'with-om';
    await memory.createThread({
      threadId,
      resourceId: RESOURCE,
      metadata: { mastra: { om: { currentTask: 'Plan Lisbon' } }, owner: 'app' },
    });
    suggestion.release();

    const onPromptSuggestion = vi.fn();
    await agent.generate('Plan a weekend in Lisbon.', {
      suggestNextPrompt: { model: suggestion.model },
      onPromptSuggestion,
      memory: { thread: threadId, resource: RESOURCE },
    });
    await vi.waitFor(() => expect(onPromptSuggestion).toHaveBeenCalled());

    const thread = await memory.getThreadById({ threadId });
    expect(thread?.metadata).toEqual({
      owner: 'app',
      mastra: {
        om: { currentTask: 'Plan Lisbon' },
        promptSuggestion: { text: 'The 3-day one', afterMessageId: await lastAssistantMessageId(memory, threadId) },
      },
    });
  });

  it('does not call the suggestion model when the run did not ask for a suggestion', async () => {
    const { agent, memory, suggestion } = setup();
    suggestion.release();

    await agent.generate('Plan a weekend in Lisbon.', { memory: { thread: 'not-asked', resource: RESOURCE } });
    await new Promise(resolve => setTimeout(resolve, 50));

    expect(suggestion.calls()).toBe(0);
    expect((await memory.getThreadById({ threadId: 'not-asked' }))?.metadata?.mastra).toBeUndefined();
  });

  it('suggests nothing after an aborted run', async () => {
    const { agent, memory, suggestion } = setup();
    suggestion.release();
    const onPromptSuggestion = vi.fn();
    const controller = new AbortController();

    const result = await agent.stream('Plan a weekend in Lisbon.', {
      suggestNextPrompt: { model: suggestion.model },
      onPromptSuggestion,
      abortSignal: controller.signal,
      memory: { thread: 'aborted', resource: RESOURCE },
    });
    controller.abort();
    for await (const _ of result.fullStream) {
      // drain
    }
    await new Promise(resolve => setTimeout(resolve, 50));

    expect(suggestion.calls()).toBe(0);
    expect(onPromptSuggestion).not.toHaveBeenCalled();
    expect((await memory.getThreadById({ threadId: 'aborted' }))?.metadata?.mastra).toBeUndefined();
  });

  describe('once the run has ended', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    /** Runs a reply that asks for a suggestion and returns the background suggestion work. */
    async function runAskingForSuggestion(
      agent: Agent,
      options: { threadId: string; model: MockLanguageModelV2; onPromptSuggestion: () => void },
    ) {
      const background: Promise<unknown>[] = [];
      await agent.generate('Plan a weekend in Lisbon.', {
        suggestNextPrompt: { model: options.model },
        onPromptSuggestion: options.onPromptSuggestion,
        serverless: { waitUntil: promise => background.push(promise) },
        memory: { thread: options.threadId, resource: RESOURCE },
      });
      return background;
    }

    it("makes no model call once the run's signal aborts", async () => {
      const suggestion = slowSuggestionModel();
      suggestion.release();
      const gate = gatedInstructions();
      const memory = new MockMemory();
      const agent = new Agent({
        id: 'planner',
        name: 'Planner',
        instructions: 'You plan trips.',
        model: textModel(QUESTION),
        memory,
        pubsub: new EventEmitterPubSub(),
      });
      const threadId = 'aborted-after-finish';
      await agent.generate('Plan a weekend in Lisbon.', { memory: { thread: threadId, resource: RESOURCE } });
      const controller = new AbortController();
      const onPromptSuggestion = vi.fn();

      // The post-run step, holding the signal the run was given.
      const pending = agent.__suggestNextPromptAfterRun({
        config: { model: suggestion.model, instructions: gate.instructions },
        memory,
        threadId,
        resourceId: RESOURCE,
        requestContext: new RequestContext(),
        onPromptSuggestion,
        abortSignal: controller.signal,
      });
      await gate.reached;
      controller.abort();
      gate.release();

      expect(await pending).toBeNull();
      expect(suggestion.calls()).toBe(0);
      expect(onPromptSuggestion).not.toHaveBeenCalled();
      expect((await memory.getThreadById({ threadId }))?.metadata?.mastra).toBeUndefined();
    });

    it('gives up on a suggestion model that never answers', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      // Answers only by failing once its call is aborted, like a provider whose request hangs.
      const neverAnswer = ({ abortSignal }: { abortSignal?: AbortSignal }) =>
        new Promise<never>((_, reject) => {
          abortSignal?.addEventListener('abort', () => reject(abortSignal.reason), { once: true });
        });
      const silentModel = new MockLanguageModelV2({ doGenerate: neverAnswer, doStream: neverAnswer });
      const memory = new MockMemory();
      const agent = new Agent({
        id: 'planner',
        name: 'Planner',
        instructions: 'You plan trips.',
        model: textModel(QUESTION),
        memory,
        pubsub: new EventEmitterPubSub(),
      });
      const onPromptSuggestion = vi.fn();
      let settled = false;

      const background = await runAskingForSuggestion(agent, {
        threadId: 'silent-model',
        model: silentModel,
        onPromptSuggestion,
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
      expect(onPromptSuggestion).not.toHaveBeenCalled();
      expect((await memory.getThreadById({ threadId: 'silent-model' }))?.metadata?.mastra).toBeUndefined();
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

    const engines = ['agent', 'durable', 'evented'] as const;
    const cases = engines.flatMap(engine =>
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
      const runner =
        engine === 'durable'
          ? createDurableAgent({ agent, pubsub })
          : engine === 'evented'
            ? createEventedAgent({ agent, pubsub })
            : agent;
      new Mastra({ agents: { planner: runner }, storage: memory.storage, pubsub, logger });
      const threadId = `failing-suggestion-${engine}`;
      const chunks = await watchThread(agent, threadId);

      const result = await runner.stream('Plan a weekend in Lisbon.', {
        suggestNextPrompt: { model: suggestionModel },
        memory: { thread: threadId, resource: RESOURCE },
      });
      const parts: string[] = [];
      let text = '';
      try {
        for await (const part of result.fullStream) {
          parts.push(part.type);
          if (part.type === 'text-delta') text += part.payload.text;
        }
      } finally {
        if ('cleanup' in result) result.cleanup();
      }
      await vi.waitFor(() =>
        expect(logger.records).toContainEqual(
          expect.objectContaining({ level: 'warn', message: expect.stringMatching(/prompt suggestion|next prompt/) }),
        ),
      );

      expect(text).toBe(QUESTION);
      expect(parts).toContain('finish');
      expect(parts).not.toContain('error');
      expect(chunks.map(chunk => chunk.type)).not.toContain('error');
      expect(logger.records.filter(record => record.level === 'error')).toEqual([]);
    });
  });

  describe('a new run on the same thread', () => {
    it.each(['agent', 'durable', 'evented'] as const)(
      'stops the suggestion still being made for the previous %s run',
      async engine => {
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
        });
        const runner =
          engine === 'durable'
            ? createDurableAgent({ agent, pubsub })
            : engine === 'evented'
              ? createEventedAgent({ agent, pubsub })
              : agent;
        new Mastra({ agents: { planner: runner }, storage: memory.storage, pubsub, logger: false });
        const threadId = `superseded-${engine}`;
        const onPromptSuggestion = vi.fn();
        const reply = async (options: { suggestNextPrompt?: { model: MockLanguageModelV2 } }) => {
          const result = await runner.stream('Plan a weekend in Lisbon.', {
            ...options,
            onPromptSuggestion,
            memory: { thread: threadId, resource: RESOURCE },
          });
          try {
            for await (const _ of result.fullStream) {
              // drain
            }
          } finally {
            if ('cleanup' in result) result.cleanup();
          }
        };

        await reply({ suggestNextPrompt: { model: suggestion.model } });
        await vi.waitFor(() => expect(suggestion.calls()).toBe(1));
        const firstCall = suggestion.model.doGenerateCalls[0] ?? suggestion.model.doStreamCalls[0];
        expect(firstCall?.abortSignal?.aborted).toBe(false);

        await reply({});
        expect(firstCall?.abortSignal?.aborted).toBe(true);

        suggestion.release();
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(onPromptSuggestion).not.toHaveBeenCalled();
        expect((await memory.getThreadById({ threadId }))?.metadata?.mastra).toBeUndefined();
      },
    );
  });

  describe.each(['agent', 'durable', 'evented'] as const)("a %s run over the agent's default", engine => {
    const CALLER_TEXT = 'The 3-day itinerary, please';

    /** An agent suggesting by default with `defaultModel`, keeping suggestions to 20 characters. */
    function setupDefaults() {
      const defaultModel = textModel('The 3-day one');
      const callerModel = textModel(CALLER_TEXT);
      const memory = new MockMemory();
      const pubsub = new EventEmitterPubSub();
      const agent = new Agent({
        id: `planner-defaults-${engine}`,
        name: 'Planner',
        instructions: 'You plan trips.',
        model: textModel(QUESTION),
        memory,
        pubsub,
        defaultOptions: { suggestNextPrompt: { model: defaultModel, maxLength: 20 } },
      });
      const runner =
        engine === 'agent'
          ? agent
          : engine === 'evented'
            ? createEventedAgent({ agent, pubsub })
            : createDurableAgent({ agent, pubsub });
      new Mastra({ agents: { planner: runner }, storage: memory.storage, pubsub, logger: false });
      const onPromptSuggestion = vi.fn();
      const reply = async (
        threadId: string,
        options: { suggestNextPrompt?: boolean | { model: MockLanguageModelV2 } },
      ) => {
        const result = await runner.stream('Plan a weekend in Lisbon.', {
          ...options,
          onPromptSuggestion,
          memory: { thread: threadId, resource: RESOURCE },
        });
        for await (const _ of result.fullStream) {
          // drain
        }
        if ('cleanup' in result) result.cleanup();
      };
      return { memory, defaultModel, callerModel, onPromptSuggestion, reply };
    }

    it('suggests with the default when the run leaves it unset', async () => {
      const { memory, defaultModel, onPromptSuggestion, reply } = setupDefaults();
      const threadId = `defaults-unset-${engine}`;

      await reply(threadId, {});

      await vi.waitFor(() => expect(onPromptSuggestion).toHaveBeenCalled());
      const afterMessageId = await lastAssistantMessageId(memory, threadId);
      expect(onPromptSuggestion).toHaveBeenCalledWith({ text: 'The 3-day one', afterMessageId });
      expect(defaultModel.doGenerateCalls).toHaveLength(1);
    });

    it("keeps the default's settings when the run passes true", async () => {
      const { defaultModel, onPromptSuggestion, reply } = setupDefaults();

      await reply(`defaults-true-${engine}`, { suggestNextPrompt: true });

      await vi.waitFor(() => expect(onPromptSuggestion).toHaveBeenCalled());
      expect(onPromptSuggestion).toHaveBeenCalledWith(expect.objectContaining({ text: 'The 3-day one' }));
      expect(defaultModel.doGenerateCalls).toHaveLength(1);
    });

    it('suggests nothing when the run passes false', async () => {
      const { memory, defaultModel, onPromptSuggestion, reply } = setupDefaults();
      const threadId = `defaults-false-${engine}`;

      await reply(threadId, { suggestNextPrompt: false });
      await new Promise(resolve => setTimeout(resolve, 50));

      expect(defaultModel.doGenerateCalls).toHaveLength(0);
      expect(onPromptSuggestion).not.toHaveBeenCalled();
      expect((await memory.getThreadById({ threadId }))?.metadata?.mastra).toBeUndefined();
    });

    it("replaces the default's settings when the run passes its own", async () => {
      const { defaultModel, callerModel, onPromptSuggestion, reply } = setupDefaults();

      await reply(`defaults-object-${engine}`, { suggestNextPrompt: { model: callerModel } });

      // The caller's suggestion is longer than the default's 20 characters, so it lands only if
      // the default's `maxLength` was dropped along with its model.
      await vi.waitFor(() => expect(onPromptSuggestion).toHaveBeenCalled());
      expect(onPromptSuggestion).toHaveBeenCalledWith(expect.objectContaining({ text: CALLER_TEXT }));
      expect(defaultModel.doGenerateCalls).toHaveLength(0);
    });
  });

  describe.each(['durable', 'evented'] as const)('a %s agent', engine => {
    function setupDurable() {
      const suggestion = slowSuggestionModel();
      suggestion.release();
      const memory = new MockMemory();
      const pubsub = new EventEmitterPubSub();
      const agent = new Agent({
        id: `planner-${engine}`,
        name: 'Planner',
        instructions: 'You plan trips.',
        model: textModel(QUESTION),
        memory,
      });
      const durableAgent =
        engine === 'evented' ? createEventedAgent({ agent, pubsub }) : createDurableAgent({ agent, pubsub });
      new Mastra({ agents: { planner: durableAgent }, storage: memory.storage, pubsub, logger: false });
      return { durableAgent, memory, suggestion };
    }

    it('saves the suggestion and calls onPromptSuggestion after the run', async () => {
      const { durableAgent, memory, suggestion } = setupDurable();
      const threadId = `durable-${engine}`;
      const onPromptSuggestion = vi.fn();

      const result = await durableAgent.stream('Plan a weekend in Lisbon.', {
        suggestNextPrompt: { model: suggestion.model },
        onPromptSuggestion,
        memory: { thread: threadId, resource: RESOURCE },
      });
      try {
        for await (const _ of result.fullStream) {
          // drain
        }
      } finally {
        result.cleanup();
      }

      await vi.waitFor(() => expect(onPromptSuggestion).toHaveBeenCalled());
      const afterMessageId = await lastAssistantMessageId(memory, threadId);
      expect(onPromptSuggestion).toHaveBeenCalledWith({ text: 'The 3-day one', afterMessageId });
      const thread = await memory.getThreadById({ threadId });
      expect(thread?.metadata?.mastra).toEqual({ promptSuggestion: { text: 'The 3-day one', afterMessageId } });
    });

    it("makes no model call when the run's signal aborts after the run", async () => {
      const suggestion = slowSuggestionModel();
      suggestion.release();
      const gate = gatedInstructions();
      const memory = new MockMemory();
      const pubsub = new EventEmitterPubSub();
      const agent = new Agent({
        id: `planner-${engine}`,
        name: 'Planner',
        instructions: 'You plan trips.',
        model: textModel(QUESTION),
        memory,
      });
      const durableAgent =
        engine === 'evented' ? createEventedAgent({ agent, pubsub }) : createDurableAgent({ agent, pubsub });
      new Mastra({ agents: { planner: durableAgent }, storage: memory.storage, pubsub, logger: false });
      const controller = new AbortController();
      const onPromptSuggestion = vi.fn();

      const result = await durableAgent.stream('Plan a weekend in Lisbon.', {
        suggestNextPrompt: { model: suggestion.model, instructions: gate.instructions },
        onPromptSuggestion,
        abortSignal: controller.signal,
        memory: { thread: `durable-aborted-${engine}`, resource: RESOURCE },
      });
      try {
        for await (const _ of result.fullStream) {
          // drain
        }
      } finally {
        result.cleanup();
      }
      await gate.reached;
      controller.abort();
      gate.release();
      await new Promise(resolve => setTimeout(resolve, 50));

      expect(suggestion.calls()).toBe(0);
      expect(onPromptSuggestion).not.toHaveBeenCalled();
    });

    it('does not call the suggestion model when the run did not ask for a suggestion', async () => {
      const { durableAgent, suggestion } = setupDurable();

      const result = await durableAgent.stream('Plan a weekend in Lisbon.', {
        memory: { thread: `durable-not-asked-${engine}`, resource: RESOURCE },
      });
      try {
        for await (const _ of result.fullStream) {
          // drain
        }
      } finally {
        result.cleanup();
      }
      await new Promise(resolve => setTimeout(resolve, 50));

      expect(suggestion.calls()).toBe(0);
    });
  });
});
