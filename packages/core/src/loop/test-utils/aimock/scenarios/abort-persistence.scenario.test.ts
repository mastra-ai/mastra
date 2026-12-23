/**
 * AIMock Scenario: Abort persistence
 *
 * When a reply is cut short, the text the user already saw must still be saved
 * to the thread:
 * - cancelling mid-stream persists the partial assistant text, without an error part
 * - a response processor that throws a non-TripWire AbortError after the reply
 *   streamed must not discard the streamed text (#22593)
 * - the partial text is saved under the message id that `step-start` announced,
 *   merged into that step's message when a tool step came first (#32036)
 *
 * The runs go through `agent.stream` directly because `runLoopScenario` does not
 * forward `onAbort`/`onFinish` and drains the stream itself.
 */

import { expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { MockMemory } from '../../../../memory/mock';
import { createTool } from '../../../../tools';
import { createSharedAgent, describeForAllEngines, useLoopScenarioAimock } from '../aimock-scenario';

const REPLY = 'Here is a long answer that the user cancels before it finishes streaming.';
const slowStream = { chunkSize: 4, latency: 30 };

async function savedAssistantMessages(memory: MockMemory, threadId: string, resourceId: string) {
  const { messages } = await memory.recall({ threadId, resourceId });
  return messages.filter(message => message.role === 'assistant');
}

type SavedMessage = Awaited<ReturnType<typeof savedAssistantMessages>>[number];

function textOf(message: SavedMessage) {
  return (message.content.parts ?? []).map(part => (part.type === 'text' ? part.text : '')).join('');
}

describeForAllEngines('AIMock loop scenario: abort persistence', engine => {
  const getMock = useLoopScenarioAimock();

  it('cancelling a streaming reply saves the partial text to the thread', async () => {
    const llm = getMock();
    llm.on({ endpoint: 'chat' }, { content: REPLY }, slowStream);
    const memory = new MockMemory();
    const { agent } = await createSharedAgent(llm, { engine, memory });
    const threadId = `thread-abort-persist-${engine}`;
    const resourceId = 'customer-abort';
    const onFinish = vi.fn();

    const controller = new AbortController();
    const result = await agent.stream('Tell me something long.', {
      memory: { thread: threadId, resource: resourceId },
      abortSignal: controller.signal,
      onFinish,
    });
    const output = result.output ?? result;
    let streamed = '';
    try {
      for await (const chunk of output.fullStream) {
        if (chunk.type === 'text-delta') {
          streamed += chunk.payload.text;
          controller.abort();
        }
      }
    } catch {
      // Durable streams can reject with AbortError after the abort chunk.
    }

    // Guard: the abort really landed mid-reply.
    expect(streamed.length).toBeGreaterThan(0);
    expect(streamed.length).toBeLessThan(REPLY.length);

    await vi.waitFor(async () => {
      const [assistant] = await savedAssistantMessages(memory, threadId, resourceId);
      expect(assistant, 'partial assistant message was not persisted after abort').toBeDefined();
      const savedText = textOf(assistant!);
      expect(savedText).toContain(streamed);
      expect(savedText.length).toBeLessThan(REPLY.length);
      expect(assistant!.content.parts?.some(part => part.type === 'error')).toBe(false);
    });
    expect(onFinish).not.toHaveBeenCalled();
    result.cleanup?.();
  });

  // The canceled path must not add again the text a step stored before running its tools. (#32124)
  it.each([
    { when: 'the first tool', toolStepFirst: false, replies: ['Checking the carrier.'] },
    { when: 'a later tool', toolStepFirst: true, replies: ['Looking up your order.', 'Checking the carrier.'] },
  ])('cancelling during $when saves each reply once (#32124)', async ({ toolStepFirst, replies }) => {
    const llm = getMock();
    if (toolStepFirst) {
      llm.on(
        { endpoint: 'chat', sequenceIndex: 0 },
        { content: 'Looking up your order.', toolCalls: [{ id: 'call_1', name: 'lookupOrder', arguments: {} }] },
      );
    }
    llm.on(
      { endpoint: 'chat' },
      { content: 'Checking the carrier.', toolCalls: [{ id: 'call_2', name: 'trackParcel', arguments: {} }] },
    );
    const controller = new AbortController();
    let finishTool!: () => void;
    const toolFinished = new Promise<void>(resolve => (finishTool = resolve));
    const lookupOrder = createTool({
      id: 'lookupOrder',
      description: 'Look up an order.',
      inputSchema: z.object({}),
      execute: async () => ({ status: 'shipped' }),
    });
    // The customer presses Stop while this tool is still running.
    const trackParcel = createTool({
      id: 'trackParcel',
      description: 'Track a parcel.',
      inputSchema: z.object({}),
      execute: async () => {
        controller.abort();
        await new Promise(resolve => setTimeout(resolve, 300));
        finishTool();
        return { eta: 'Thursday' };
      },
    });
    const memory = new MockMemory();
    const { agent } = await createSharedAgent(llm, { engine, memory, tools: { lookupOrder, trackParcel } });
    const threadId = `thread-abort-tool-${toolStepFirst}-${engine}`;
    const resourceId = 'customer-abort';

    const result = await agent.stream('Where is my order?', {
      memory: { thread: threadId, resource: resourceId },
      abortSignal: controller.signal,
      maxSteps: 3,
    });
    const output = result.output ?? result;
    try {
      for await (const _ of output.fullStream) {
      }
    } catch {
      // Durable streams can reject with AbortError after the abort chunk.
    }
    await toolFinished;
    await new Promise(resolve => setTimeout(resolve, 300));

    await vi.waitFor(async () => {
      const saved = await savedAssistantMessages(memory, threadId, resourceId);
      const texts = saved.flatMap(message =>
        message.content.parts.flatMap(part => (part.type === 'text' ? [part.text] : [])),
      );
      expect(texts).toEqual(replies);
    });
    result.cleanup?.();
  });

  it('a response processor that throws AbortError after streaming keeps the streamed text (#22593)', async () => {
    const llm = getMock();
    llm.on({ endpoint: 'chat' }, { content: 'Hello' });
    const memory = new MockMemory();
    // A non-TripWire AbortError from processLLMResponse is rethrown into the
    // step's outer catch, which must still persist the already-streamed text.
    const processLLMResponse = vi.fn(async () => {
      const error = new Error('Aborted by processor');
      error.name = 'AbortError';
      throw error;
    });
    const abortingProcessor = {
      id: 'abort-on-response',
      name: 'abort-on-response',
      processLLMResponse,
    };
    const { agent } = await createSharedAgent(llm, {
      engine,
      memory,
      inputProcessors: [abortingProcessor as any],
    });
    const threadId = `thread-processor-abort-${engine}`;
    const resourceId = 'customer-abort';

    const result = await agent.stream('Go', { memory: { thread: threadId, resource: resourceId } });
    const output = result.output ?? result;
    let streamed = '';
    let streamError: unknown;
    try {
      for await (const chunk of output.fullStream) {
        if (chunk.type === 'text-delta') streamed += chunk.payload.text;
      }
    } catch (error) {
      streamError = error;
    }

    // Guard: the reply streamed and the processor ran (and threw) afterwards.
    expect(streamed).toBe('Hello');
    expect(processLLMResponse).toHaveBeenCalled();
    if (streamError) expect((streamError as Error).name).toBe('AbortError');

    await vi.waitFor(async () => {
      const [assistant] = await savedAssistantMessages(memory, threadId, resourceId);
      expect(assistant, 'streamed assistant message was not persisted after processor abort').toBeDefined();
      expect(textOf(assistant!)).toContain('Hello');
    });
    result.cleanup?.();
  });

  async function streamAndAbortOnText(agent: any, threadId: string, resourceId: string, prompt: string) {
    const controller = new AbortController();
    const result = await agent.stream(prompt, {
      memory: { thread: threadId, resource: resourceId },
      abortSignal: controller.signal,
    });
    const output = result.output ?? result;
    const stepMessageIds: string[] = [];
    let streamed = '';
    try {
      for await (const chunk of output.fullStream) {
        if (chunk.type === 'step-start') stepMessageIds.push(chunk.payload.messageId);
        if (chunk.type === 'text-delta') {
          streamed += chunk.payload.text;
          controller.abort();
        }
      }
    } catch {
      // Durable streams can reject with AbortError after the abort chunk.
    }
    return { result, stepMessageIds, streamed };
  }

  it('cancelling mid-text saves the partial text under the step-start message id (#32036)', async () => {
    const llm = getMock();
    llm.on({ endpoint: 'chat' }, { content: REPLY }, slowStream);
    const memory = new MockMemory();
    const { agent } = await createSharedAgent(llm, { engine, memory });
    const threadId = `thread-abort-id-${engine}`;
    const resourceId = 'customer-abort';

    const { result, stepMessageIds, streamed } = await streamAndAbortOnText(agent, threadId, resourceId, 'Go');

    expect(streamed.length).toBeGreaterThan(0);
    expect(streamed.length).toBeLessThan(REPLY.length);
    const announcedId = stepMessageIds.at(-1);
    expect(announcedId).toBeDefined();

    await vi.waitFor(async () => {
      const assistants = await savedAssistantMessages(memory, threadId, resourceId);
      expect(assistants).toHaveLength(1);
      expect(assistants[0]!.id).toBe(announcedId);
      expect(textOf(assistants[0]!)).toContain(streamed);
      expect(assistants[0]!.content.parts?.filter(part => part.type === 'text')).toHaveLength(1);
    });
    result.cleanup?.();
  });

  it('cancelling the reply after a tool step keeps the text in the tool step message (#32036)', async () => {
    const llm = getMock();
    llm.on(
      { endpoint: 'chat', hasToolResult: false },
      { toolCalls: [{ id: 'call-lookup-1', name: 'lookup', arguments: { query: 'weather' } }] },
    );
    llm.on({ endpoint: 'chat', hasToolResult: true }, { content: REPLY }, slowStream);
    const lookup = createTool({
      id: 'lookup',
      description: 'Looks something up',
      inputSchema: z.object({ query: z.string() }),
      execute: async () => ({ answer: 'sunny' }),
    });
    const memory = new MockMemory();
    const { agent } = await createSharedAgent(llm, { engine, memory, tools: { lookup } });
    const threadId = `thread-abort-tool-id-${engine}`;
    const resourceId = 'customer-abort';

    const { result, stepMessageIds, streamed } = await streamAndAbortOnText(
      agent,
      threadId,
      resourceId,
      'Look up the weather',
    );

    expect(streamed.length).toBeGreaterThan(0);
    expect(streamed.length).toBeLessThan(REPLY.length);
    const announcedId = stepMessageIds.at(-1);
    expect(announcedId).toBeDefined();

    await vi.waitFor(async () => {
      const assistants = await savedAssistantMessages(memory, threadId, resourceId);
      const textMessages = assistants.filter(message => textOf(message).length > 0);
      expect(textMessages, 'aborted text was split into its own message').toHaveLength(1);
      const [message] = textMessages;
      expect(message!.id).toBe(announcedId);
      expect(textOf(message!)).toContain(streamed);
      expect(message!.content.parts?.filter(part => part.type === 'text')).toHaveLength(1);
      expect(message!.content.parts?.some(part => part.type === 'tool-invocation')).toBe(true);
    });
    result.cleanup?.();
  });
});
