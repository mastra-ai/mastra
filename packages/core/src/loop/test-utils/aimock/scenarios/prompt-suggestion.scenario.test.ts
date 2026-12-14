import { createOpenAI } from '@ai-sdk/openai-v5';
import { expect, it, vi } from 'vitest';
import type { PromptSuggestion } from '../../../../agent';
import { MockMemory } from '../../../../memory/mock';
import type { ThreadMastraMetadata } from '../../../../memory/types';
import { describeForAllEngines, runLoopScenario, useLoopScenarioAimock } from '../aimock-scenario';
import type { EngineVariant } from '../types';

/**
 * A chat composer shows the user's likely next message as the input's placeholder once a reply
 * lands. A run that passes `promptSuggestion: true` predicts it after it ends, saves it as
 * `thread.metadata.mastra.promptSuggestion` and calls `memory.onPromptSuggestion`. These scenarios
 * run a real turn and check what the suggestion model was sent and what was saved.
 */

const RESOURCE = 'traveler-1';
const PROMPT = 'Plan a weekend in Lisbon for me.';
const AGENT_PROMPT = 'You are a test agent';
const QUESTION = 'Here are two plans. Do you want the 2-day or the 3-day itinerary?';

/** Long enough for a fire-and-forget suggestion that was going to start to reach the model. */
const settle = () => new Promise(resolve => setTimeout(resolve, 150));

describeForAllEngines('Next-prompt suggestions', (engine: EngineVariant) => {
  const getMock = useLoopScenarioAimock();

  async function askAboutLisbon(opts: {
    threadId: string;
    promptSuggestions?: unknown;
    promptSuggestion?: boolean;
    suggestion?: string;
    model?: any;
    memory?: MockMemory;
  }) {
    const memory = opts.memory ?? new MockMemory();
    const onPromptSuggestion = vi.fn<(suggestion: PromptSuggestion) => void>();
    const result = await runLoopScenario({
      engine,
      llm: getMock(),
      memory,
      threadId: opts.threadId,
      resourceId: RESOURCE,
      prompt: PROMPT,
      ...(opts.promptSuggestions ? { promptSuggestions: opts.promptSuggestions } : {}),
      ...(opts.promptSuggestion !== undefined ? { promptSuggestion: opts.promptSuggestion } : {}),
      onPromptSuggestion,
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
    const savedSuggestion = async () => {
      const thread = await memory.getThreadById({ threadId: opts.threadId });
      return (thread?.metadata?.mastra as ThreadMastraMetadata | undefined)?.promptSuggestion;
    };
    return { ...result, memory, onPromptSuggestion, suggestionRequests, savedSuggestion };
  }

  it('offers the answer to the question the agent just asked', async () => {
    const threadId = `lisbon-answer-${engine}`;
    const { memory, onPromptSuggestion, suggestionRequests, savedSuggestion } = await askAboutLisbon({
      threadId,
      promptSuggestions: true,
      promptSuggestion: true,
      suggestion: '"The 3-day one, please."',
    });

    await vi.waitFor(() => expect(onPromptSuggestion).toHaveBeenCalledTimes(1));
    const { messages } = await memory.recall({ threadId, resourceId: RESOURCE });
    const expected = {
      text: 'The 3-day one, please.',
      afterMessageId: messages.findLast(message => message.role === 'assistant')!.id,
    };
    expect(onPromptSuggestion).toHaveBeenCalledWith(expected);
    expect(await savedSuggestion()).toEqual(expected);

    const sent = suggestionRequests();
    expect(sent).toHaveLength(1);
    const prompt = String(sent[0]!.body.messages.at(-1)!.content);
    expect(prompt).toContain(`User: ${PROMPT}`);
    expect(prompt).toContain(`Assistant: ${QUESTION}`);
    // A side call: none of the agent's own instructions or tools go with it.
    expect(JSON.stringify(sent[0]!.body.messages)).not.toContain(AGENT_PROMPT);
    expect(sent[0]!.body.tools).toBeUndefined();
  });

  it('asks a reasoning model to think as little as it can', async () => {
    const threadId = `lisbon-effort-${engine}`;
    const openai = createOpenAI({ apiKey: 'aimock-test-key', baseURL: `${getMock().url}/v1` });
    const { onPromptSuggestion, suggestionRequests } = await askAboutLisbon({
      threadId,
      promptSuggestions: true,
      promptSuggestion: true,
      suggestion: 'The 3-day one',
      // An agent model built with its own client keeps its route, so `'auto'` reuses it.
      model: openai.chat('gpt-5.4-mini'),
    });

    await vi.waitFor(() => expect(onPromptSuggestion).toHaveBeenCalledTimes(1));
    expect(onPromptSuggestion.mock.calls[0]![0].text).toBe('The 3-day one');
    const [sent] = suggestionRequests();
    expect(sent!.body.model).toBe('gpt-5.4-mini');
    expect(sent!.body).toMatchObject({ reasoning_effort: 'none' });
  });

  it('offers nothing when the model sees no likely next message', async () => {
    const threadId = `lisbon-none-${engine}`;
    const { onPromptSuggestion, suggestionRequests, savedSuggestion } = await askAboutLisbon({
      threadId,
      promptSuggestions: true,
      promptSuggestion: true,
    });

    await vi.waitFor(() => expect(suggestionRequests()).toHaveLength(1));
    await settle();
    expect(onPromptSuggestion).not.toHaveBeenCalled();
    expect(await savedSuggestion()).toBeUndefined();
  });

  it('makes no model call when the run does not ask for a suggestion', async () => {
    const run = await askAboutLisbon({
      threadId: `lisbon-not-asked-${engine}`,
      promptSuggestions: true,
      suggestion: 'The 3-day one',
    });
    await settle();

    expect(run.suggestionRequests()).toHaveLength(0);
    expect(run.onPromptSuggestion).not.toHaveBeenCalled();
    expect(await run.savedSuggestion()).toBeUndefined();
  });

  it('makes no model call for an agent without suggestions', async () => {
    const run = await askAboutLisbon({ threadId: `lisbon-off-${engine}`, promptSuggestion: true });
    await settle();

    expect(run.suggestionRequests()).toHaveLength(0);
    expect(run.onPromptSuggestion).not.toHaveBeenCalled();
    expect(await run.savedSuggestion()).toBeUndefined();
  });

  it('makes no model call for a thread another resource owns', async () => {
    const threadId = `lisbon-owner-${engine}`;
    const memory = new MockMemory();
    await memory.createThread({ threadId, resourceId: 'someone-else' });

    // The run refuses the thread, so it never reaches the suggestion step.
    await expect(
      askAboutLisbon({
        threadId,
        memory,
        promptSuggestions: true,
        promptSuggestion: true,
        suggestion: 'The 3-day one',
      }),
    ).rejects.toThrow();
    await settle();

    const suggestionCalls = getMock()
      .getRequests()
      .filter(request => JSON.stringify(request.body.messages ?? []).includes("Write the user's next message."));
    expect(suggestionCalls).toHaveLength(0);
    const thread = await memory.getThreadById({ threadId });
    expect((thread?.metadata?.mastra as ThreadMastraMetadata | undefined)?.promptSuggestion).toBeUndefined();
  });
});
