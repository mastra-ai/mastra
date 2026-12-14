import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { describe, expect, it, vi } from 'vitest';
import { Agent } from '../agent';
import { MockMemory } from '../memory/mock';
import { InMemoryStore } from '../storage/mock';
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

/** A controller whose agent asks the user a question, with suggestions on by default or not. */
async function startSession({ suggestNextPrompt }: { suggestNextPrompt: boolean }) {
  const storage = new InMemoryStore();
  const memory = new MockMemory({ storage });
  const suggestionModel = createTextModel('The 3-day one');
  const agent = new Agent({
    id: 'planner',
    name: 'planner',
    instructions: 'You plan trips.',
    model: createTextModel('Do you want the 2-day or the 3-day itinerary?'),
    memory,
    ...(suggestNextPrompt ? { defaultOptions: { suggestNextPrompt: { model: suggestionModel } } } : {}),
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
  session.subscribe(event => events.push(event));

  await session.sendMessage({ content: 'Plan a weekend in Lisbon for me.' });
  await vi.waitFor(() => expect(events.some(event => event.type === 'agent_end')).toBe(true), { timeout: 10_000 });

  return { session, memory, events, suggestionModel };
}

describe('AgentController prompt suggestions', () => {
  it('emits prompt_suggestion for the run thread once the turn ends', async () => {
    const { session, memory, events } = await startSession({ suggestNextPrompt: true });
    const threadId = session.thread.getId()!;

    await vi.waitFor(() => expect(events.some(event => event.type === 'prompt_suggestion')).toBe(true), {
      timeout: 10_000,
    });

    const thread = await memory.getThreadById({ threadId });
    const saved = (thread?.metadata?.mastra as { promptSuggestion?: { afterMessageId: string } } | undefined)
      ?.promptSuggestion;
    expect(saved?.afterMessageId).toEqual(expect.any(String));
    expect(events).toContainEqual({
      type: 'prompt_suggestion',
      threadId,
      text: 'The 3-day one',
      afterMessageId: saved!.afterMessageId,
    });
  });

  it('leaves the session idle once the suggestion arrives after the turn', async () => {
    const { session, events } = await startSession({ suggestNextPrompt: true });

    await vi.waitFor(() => expect(events.some(event => event.type === 'prompt_suggestion')).toBe(true), {
      timeout: 10_000,
    });
    await new Promise(resolve => setTimeout(resolve, 50));

    expect(events.filter(event => event.type === 'agent_start')).toHaveLength(1);
    expect(session.run.isRunning()).toBe(false);
  });

  it('emits nothing when the agent does not suggest next prompts', async () => {
    const { events, suggestionModel } = await startSession({ suggestNextPrompt: false });
    await new Promise(resolve => setTimeout(resolve, 50));

    expect(events.some(event => event.type === 'prompt_suggestion')).toBe(false);
    expect(suggestionModel.doGenerateCalls).toHaveLength(0);
  });
});
