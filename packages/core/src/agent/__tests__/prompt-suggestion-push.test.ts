import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { EventEmitterPubSub } from '../../events/event-emitter';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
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

describe('prompt suggestions after a run', () => {
  const subscriptions: AgentThreadSubscription<unknown, boolean, boolean>[] = [];
  afterEach(() => {
    for (const subscription of subscriptions.splice(0)) subscription.unsubscribe();
  });

  function setup({ promptSuggestions = true }: { promptSuggestions?: boolean } = {}) {
    const suggestion = slowSuggestionModel();
    const memory = new MockMemory();
    const agent = new Agent({
      id: 'planner',
      name: 'Planner',
      instructions: 'You plan trips.',
      model: textModel(QUESTION),
      memory,
      pubsub: new EventEmitterPubSub(),
      ...(promptSuggestions ? { promptSuggestions: { model: suggestion.model } } : {}),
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
      promptSuggestion: true,
      memory: { thread: threadId, resource: RESOURCE, onPromptSuggestion },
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
      promptSuggestion: true,
      memory: { thread: threadId, resource: RESOURCE, onPromptSuggestion },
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

  it('ignores the request when the agent has prompt suggestions off', async () => {
    const { agent, suggestion } = setup({ promptSuggestions: false });
    suggestion.release();
    const onPromptSuggestion = vi.fn();

    await agent.generate('Plan a weekend in Lisbon.', {
      promptSuggestion: true,
      memory: { thread: 'off', resource: RESOURCE, onPromptSuggestion },
    });
    await new Promise(resolve => setTimeout(resolve, 50));

    expect(suggestion.calls()).toBe(0);
    expect(onPromptSuggestion).not.toHaveBeenCalled();
  });

  it('suggests nothing after an aborted run', async () => {
    const { agent, memory, suggestion } = setup();
    suggestion.release();
    const onPromptSuggestion = vi.fn();
    const controller = new AbortController();

    const result = await agent.stream('Plan a weekend in Lisbon.', {
      promptSuggestion: true,
      abortSignal: controller.signal,
      memory: { thread: 'aborted', resource: RESOURCE, onPromptSuggestion },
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
      options: { threadId: string; abortSignal?: AbortSignal; onPromptSuggestion: () => void },
    ) {
      const background: Promise<unknown>[] = [];
      await agent.generate('Plan a weekend in Lisbon.', {
        promptSuggestion: true,
        abortSignal: options.abortSignal,
        serverless: { waitUntil: promise => background.push(promise) },
        memory: { thread: options.threadId, resource: RESOURCE, onPromptSuggestion: options.onPromptSuggestion },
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
        promptSuggestions: {
          model: suggestion.model,
          instructions: gate.instructions,
        },
      });
      const threadId = 'aborted-after-finish';
      await agent.generate('Plan a weekend in Lisbon.', { memory: { thread: threadId, resource: RESOURCE } });
      const controller = new AbortController();
      const onPromptSuggestion = vi.fn();

      // The post-run step, holding the signal the run was given.
      const pending = agent.__suggestNextPromptAfterRun({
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
        promptSuggestions: { model: silentModel },
      });
      const onPromptSuggestion = vi.fn();
      let settled = false;

      const background = await runAskingForSuggestion(agent, { threadId: 'silent-model', onPromptSuggestion });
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
        promptSuggestions: { model: suggestion.model },
      });
      const durableAgent =
        engine === 'evented' ? createEventedAgent({ agent, pubsub }) : createDurableAgent({ agent, pubsub });
      new Mastra({ agents: { planner: durableAgent }, storage: memory.storage, pubsub, logger: false });
      return { durableAgent, memory, suggestion };
    }

    it('saves the suggestion and calls onPromptSuggestion after the run', async () => {
      const { durableAgent, memory } = setupDurable();
      const threadId = `durable-${engine}`;
      const onPromptSuggestion = vi.fn();

      const result = await durableAgent.stream('Plan a weekend in Lisbon.', {
        promptSuggestion: true,
        memory: { thread: threadId, resource: RESOURCE, onPromptSuggestion },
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
        promptSuggestions: {
          model: suggestion.model,
          instructions: gate.instructions,
        },
      });
      const durableAgent =
        engine === 'evented' ? createEventedAgent({ agent, pubsub }) : createDurableAgent({ agent, pubsub });
      new Mastra({ agents: { planner: durableAgent }, storage: memory.storage, pubsub, logger: false });
      const controller = new AbortController();
      const onPromptSuggestion = vi.fn();

      const result = await durableAgent.stream('Plan a weekend in Lisbon.', {
        promptSuggestion: true,
        abortSignal: controller.signal,
        memory: { thread: `durable-aborted-${engine}`, resource: RESOURCE, onPromptSuggestion },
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
