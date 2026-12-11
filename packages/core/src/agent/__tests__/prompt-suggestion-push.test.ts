import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { EventEmitterPubSub } from '../../events/event-emitter';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { Agent } from '../agent';
import { createDurableAgent } from '../durable/create-durable-agent';
import { createEventedAgent } from '../durable/create-evented-agent';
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
