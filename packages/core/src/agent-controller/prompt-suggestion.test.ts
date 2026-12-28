import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { Agent } from '../agent';
import type { ToolsInput } from '../agent';
import { MockMemory } from '../memory/mock';
import { getThreadPromptSuggestion } from '../memory/types';
import { InMemoryStore } from '../storage/mock';
import { createTool } from '../tools';
import { AgentController } from './agent-controller';
import { createMockWorkspace } from './test-utils';
import type { AgentControllerEvent } from './types';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

/** Answers `text` from stream() and generate() alike: the suggestion runs `methodType: 'generate'`. */
function createTextModel(text: string) {
  return new MockLanguageModelV2({
    doGenerate: async () => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
      finishReason: 'stop',
      usage,
      content: [{ type: 'text', text }],
    }),
    doStream: async () => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
      stream: convertArrayToReadableStream([
        { type: 'stream-start', warnings: [] },
        { type: 'response-metadata', id: 'id-0', modelId: 'mock-model-id', timestamp: new Date(0) },
        { type: 'text-start', id: 'text-1' },
        { type: 'text-delta', id: 'text-1', delta: text },
        { type: 'text-end', id: 'text-1' },
        { type: 'finish', finishReason: 'stop', usage },
      ]),
    }),
  });
}

/** Calls a tool, then answers `text`. */
function createToolThenTextModel(toolName: string, input: unknown, text: string) {
  return new MockLanguageModelV2({
    doStream: async ({ prompt }) => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
      stream: convertArrayToReadableStream([
        { type: 'stream-start', warnings: [] },
        ...(prompt.some(message => message.role === 'tool')
          ? [
              { type: 'text-start' as const, id: 'text-1' },
              { type: 'text-delta' as const, id: 'text-1', delta: text },
              { type: 'text-end' as const, id: 'text-1' },
              { type: 'finish' as const, finishReason: 'stop' as const, usage },
            ]
          : [
              { type: 'tool-call' as const, toolCallId: 'call-1', toolName, input: JSON.stringify(input) },
              { type: 'finish' as const, finishReason: 'tool-calls' as const, usage },
            ]),
      ]),
    }),
  });
}

const QUESTION = 'Do you want the 2-day or the 3-day itinerary?';

/** A controller whose agent asks the user a question and suggests next prompts by default. */
async function startSession({
  model = createTextModel(QUESTION),
  tools,
}: { model?: MockLanguageModelV2; tools?: ToolsInput } = {}) {
  const storage = new InMemoryStore();
  const memory = new MockMemory({ storage });
  const suggestionModel = createTextModel('The 3-day one');
  const agent = new Agent({
    id: 'planner',
    name: 'planner',
    instructions: 'You plan trips.',
    model,
    tools,
    memory,
    defaultOptions: { suggestNextPrompt: { model: suggestionModel } },
  });
  const controller = new AgentController({
    workspace: createMockWorkspace(),
    id: 'suggestion-controller',
    storage,
    modes: [{ id: 'default', name: 'Default', default: true, agent }],
  });
  await controller.init();
  const session = await controller.createSession({ id: 'traveller', ownerId: 'owner' });

  const events: AgentControllerEvent[] = [];
  session.subscribe(event => {
    events.push(event);
    if (event.type === 'tool_approval_required') {
      session.respondToToolApproval({ decision: 'approve', toolCallId: event.toolCallId });
    }
  });

  await session.sendMessage({ content: 'Plan a weekend in Lisbon for me.' });
  await vi.waitFor(() => expect(events.some(event => event.type === 'agent_end')).toBe(true), { timeout: 10_000 });

  return { session, memory, events, suggestionModel };
}

describe('AgentController prompt suggestions', () => {
  it('emits prompt_suggestion for the run thread once the turn ends', async () => {
    const { session, memory, events } = await startSession();
    const threadId = session.thread.getId()!;

    await vi.waitFor(() => expect(events.some(event => event.type === 'prompt_suggestion')).toBe(true), {
      timeout: 10_000,
    });

    const thread = await memory.getThreadById({ threadId });
    const saved = getThreadPromptSuggestion(thread?.metadata);
    expect(saved?.afterMessageId).toEqual(expect.any(String));
    expect(events).toContainEqual({
      type: 'prompt_suggestion',
      threadId,
      text: 'The 3-day one',
      afterMessageId: saved!.afterMessageId,
    });
  });

  it('emits prompt_suggestion once a turn the user had to approve ends', async () => {
    const { events } = await startSession({
      model: createToolThenTextModel('book', {}, QUESTION),
      tools: {
        book: createTool({
          id: 'book',
          description: 'Books the trip',
          inputSchema: z.object({}),
          requireApproval: true,
          execute: async () => ({ booked: true }),
        }),
      },
    });

    await vi.waitFor(() => expect(events.some(event => event.type === 'prompt_suggestion')).toBe(true), {
      timeout: 10_000,
    });
    expect(events.some(event => event.type === 'tool_approval_required')).toBe(true);
  });

  it('leaves the session idle once the suggestion arrives after the turn', async () => {
    const { session, events } = await startSession();

    await vi.waitFor(() => expect(events.some(event => event.type === 'prompt_suggestion')).toBe(true), {
      timeout: 10_000,
    });
    await new Promise(resolve => setTimeout(resolve, 50));

    expect(events.filter(event => event.type === 'agent_start')).toHaveLength(1);
    expect(session.run.isRunning()).toBe(false);
  });
});
