import { Agent } from '@mastra/core/agent';
import type { MastraDBMessage } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { MASTRA_RESOURCE_ID_KEY, RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import { beforeEach, describe, expect, it } from 'vitest';
import { HTTPException } from '../http-exception';
import { GET_AGENT_BY_ID_ROUTE, SUGGEST_AGENT_THREAD_PROMPT_ROUTE } from './agents';

const QUESTION = 'Here are two plans. Do you want the 2-day or the 3-day itinerary?';

/** A model that answers every call with `reply` and keeps the prompts it was sent. */
function recordingModel(reply: string) {
  const prompts: unknown[] = [];
  const model = {
    specificationVersion: 'v2' as const,
    provider: 'test',
    modelId: 'test-model',
    supportedUrls: {},
    doGenerate: async ({ prompt }: { prompt: unknown }) => {
      prompts.push(prompt);
      return {
        content: [{ type: 'text' as const, text: reply }],
        finishReason: 'stop' as const,
        usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
        warnings: [],
      };
    },
    doStream: async () => {
      throw new Error('Suggestions are not streamed');
    },
  };
  return { model, prompts };
}

function storedMessage(id: string, role: 'user' | 'assistant', text: string, minute: number): MastraDBMessage {
  return {
    id,
    role,
    threadId: 'thread-1',
    resourceId: 'user-a',
    createdAt: new Date(Date.UTC(2026, 0, 1, 12, minute)),
    content: { format: 2, parts: [{ type: 'text', text }] },
  };
}

describe('agent prompt suggestion route', () => {
  let mastra: Mastra;
  let suggester: ReturnType<typeof recordingModel>;

  beforeEach(async () => {
    const storage = new InMemoryStore();
    const memory = new MockMemory({ storage });
    suggester = recordingModel('The 3-day one');
    // The agent's model has no router ID, so suggestions use the agent's own model.
    const planner = new Agent({
      id: 'planner',
      name: 'Planner',
      instructions: 'Plan trips',
      model: suggester.model,
      memory,
      promptSuggestions: true,
    });
    const plain = new Agent({ id: 'plain', name: 'Plain', instructions: 'Plan trips', model: suggester.model, memory });
    mastra = new Mastra({ agents: { planner, plain }, storage, logger: false });

    await memory.createThread({ threadId: 'thread-1', resourceId: 'user-a', title: 'Lisbon' });
    await memory.saveMessages({
      messages: [
        storedMessage('u1', 'user', 'Plan a weekend in Lisbon for me.', 0),
        storedMessage('a1', 'assistant', QUESTION, 1),
      ],
    });
  });

  function request(resourceId: string, agentId = 'planner', threadId = 'thread-1') {
    const requestContext = new RequestContext();
    requestContext.set(MASTRA_RESOURCE_ID_KEY, resourceId);
    return { mastra, requestContext, agentId, threadId, resourceId, abortSignal: new AbortController().signal };
  }

  it("suggests the user's next prompt from the thread's latest reply", async () => {
    const result = await SUGGEST_AGENT_THREAD_PROMPT_ROUTE.handler(request('user-a'));

    expect(result).toEqual({ suggestion: { text: 'The 3-day one', afterMessageId: 'a1' } });
    expect(suggester.prompts).toHaveLength(1);
    expect(JSON.stringify(suggester.prompts[0])).toContain(`Assistant: ${QUESTION}`);
  });

  it('tells clients which agents offer suggestions', async () => {
    const planner = await GET_AGENT_BY_ID_ROUTE.handler({ ...request('user-a'), agentId: 'planner' } as any);
    const plain = await GET_AGENT_BY_ID_ROUTE.handler({ ...request('user-a'), agentId: 'plain' } as any);

    expect(planner.promptSuggestions).toBe(true);
    expect(plain.promptSuggestions).toBe(false);
  });

  it('returns no suggestion for an agent with suggestions turned off', async () => {
    const result = await SUGGEST_AGENT_THREAD_PROMPT_ROUTE.handler(request('user-a', 'plain'));

    expect(result).toEqual({ suggestion: null });
    expect(suggester.prompts).toHaveLength(0);
  });

  it("refuses another resource's thread before calling the model", async () => {
    await expect(SUGGEST_AGENT_THREAD_PROMPT_ROUTE.handler(request('user-b'))).rejects.toBeInstanceOf(HTTPException);
    expect(suggester.prompts).toHaveLength(0);
  });

  it('returns no suggestion for a thread that is not stored yet', async () => {
    const result = await SUGGEST_AGENT_THREAD_PROMPT_ROUTE.handler(request('user-a', 'planner', 'no-such-thread'));

    expect(result).toEqual({ suggestion: null });
    expect(suggester.prompts).toHaveLength(0);
  });
});
