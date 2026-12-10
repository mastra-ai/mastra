import { createOpenAI } from '@ai-sdk/openai-v5';
import { expect, it } from 'vitest';
import { MockMemory } from '../../../../memory/mock';
import { describeForAllEngines, runLoopScenario, useLoopScenarioAimock } from '../aimock-scenario';
import type { EngineVariant } from '../types';

/**
 * A chat composer asks the agent for the user's likely next message once a reply lands, and shows
 * it as the input's placeholder. The suggestion call reads the thread's stored messages, so these
 * scenarios run a real turn first, then call `agent.suggestNextPrompt()` and check what the
 * suggestion model was sent and what came back.
 */

const RESOURCE = 'traveler-1';
const PROMPT = 'Plan a weekend in Lisbon for me.';
const AGENT_PROMPT = 'You are a test agent';
const QUESTION = 'Here are two plans. Do you want the 2-day or the 3-day itinerary?';

describeForAllEngines('Next-prompt suggestions', (engine: EngineVariant) => {
  const getMock = useLoopScenarioAimock();

  async function askAboutLisbon(opts: {
    threadId: string;
    promptSuggestions?: unknown;
    suggestion?: string;
    model?: any;
  }) {
    const memory = new MockMemory();
    const result = await runLoopScenario({
      engine,
      llm: getMock(),
      memory,
      threadId: opts.threadId,
      resourceId: RESOURCE,
      prompt: PROMPT,
      ...(opts.promptSuggestions ? { promptSuggestions: opts.promptSuggestions } : {}),
      ...(opts.model ? { model: opts.model } : {}),
      fixtures: llm => {
        // The suggestion request quotes the user's prompt, so match it before the agent's turn.
        llm.on(
          { endpoint: 'chat', userMessage: /Write the user's next message\.$/ },
          { content: opts.suggestion ?? 'NONE' },
        );
        llm.on({ endpoint: 'chat', userMessage: PROMPT }, { content: QUESTION });
      },
    });
    const turnRequests = result.requests.length;
    const suggestionRequests = () => getMock().getRequests().slice(turnRequests);
    return { ...result, memory, suggestionRequests };
  }

  it('offers the answer to the question the agent just asked', async () => {
    const threadId = `lisbon-answer-${engine}`;
    const { agent, memory, suggestionRequests } = await askAboutLisbon({
      threadId,
      promptSuggestions: true,
      suggestion: '"The 3-day one, please."',
    });

    const suggestion = await agent.suggestNextPrompt({ threadId, resourceId: RESOURCE });

    const { messages } = await memory.recall({ threadId, resourceId: RESOURCE });
    expect(suggestion).toEqual({
      text: 'The 3-day one, please.',
      afterMessageId: messages.findLast(message => message.role === 'assistant')!.id,
    });

    const sent = suggestionRequests();
    expect(sent).toHaveLength(1);
    const prompt = String(sent[0]!.body.messages.at(-1)!.content);
    expect(prompt).toContain(`User: ${PROMPT}`);
    expect(prompt).toContain(`Assistant: ${QUESTION}`);
    // A side call: none of the agent's own instructions or tools go with it.
    expect(JSON.stringify(sent[0]!.body.messages)).not.toContain(AGENT_PROMPT);
    expect(sent[0]!.body.tools).toBeUndefined();
  });

  it('makes one model call for every composer open on the same reply', async () => {
    const threadId = `lisbon-shared-${engine}`;
    const { agent, suggestionRequests } = await askAboutLisbon({
      threadId,
      promptSuggestions: true,
      suggestion: 'The 3-day one',
    });

    const [first, second] = await Promise.all([
      agent.suggestNextPrompt({ threadId, resourceId: RESOURCE }),
      agent.suggestNextPrompt({ threadId, resourceId: RESOURCE }),
    ]);
    const later = await agent.suggestNextPrompt({ threadId, resourceId: RESOURCE });

    expect(first?.text).toBe('The 3-day one');
    expect(second).toEqual(first);
    expect(later).toEqual(first);
    expect(suggestionRequests()).toHaveLength(1);
  });

  it('asks a reasoning model to think as little as it can', async () => {
    const threadId = `lisbon-effort-${engine}`;
    const openai = createOpenAI({ apiKey: 'aimock-test-key', baseURL: `${getMock().url}/v1` });
    const { agent, suggestionRequests } = await askAboutLisbon({
      threadId,
      promptSuggestions: true,
      suggestion: 'The 3-day one',
      // An agent model built with its own client keeps its route, so `'auto'` reuses it.
      model: openai.chat('gpt-5'),
    });

    const suggestion = await agent.suggestNextPrompt({ threadId, resourceId: RESOURCE });

    expect(suggestion?.text).toBe('The 3-day one');
    const [sent] = suggestionRequests();
    expect(sent!.body.model).toBe('gpt-5');
    expect(sent!.body).toMatchObject({ reasoning_effort: 'minimal' });
  });

  it('offers nothing when the model sees no likely next message', async () => {
    const threadId = `lisbon-none-${engine}`;
    const { agent, suggestionRequests } = await askAboutLisbon({ threadId, promptSuggestions: true });

    expect(await agent.suggestNextPrompt({ threadId, resourceId: RESOURCE })).toBeNull();
    expect(suggestionRequests()).toHaveLength(1);
  });

  it('makes no model call for an agent without suggestions, or for a thread the caller does not own', async () => {
    const off = await askAboutLisbon({ threadId: `lisbon-off-${engine}` });
    expect(await off.agent.suggestNextPrompt({ threadId: `lisbon-off-${engine}`, resourceId: RESOURCE })).toBeNull();
    expect(off.suggestionRequests()).toHaveLength(0);

    const threadId = `lisbon-owner-${engine}`;
    const on = await askAboutLisbon({ threadId, promptSuggestions: true, suggestion: 'The 3-day one' });
    expect(await on.agent.suggestNextPrompt({ threadId, resourceId: 'someone-else' })).toBeNull();
    expect(on.suggestionRequests()).toHaveLength(0);
  });
});
