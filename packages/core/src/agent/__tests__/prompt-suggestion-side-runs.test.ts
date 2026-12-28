/**
 * Runs whose thread no person writes in: a delegated sub-agent, a forked subagent and an experiment item.
 * Their agent suggests next prompts by default, which would pay for suggestions nobody sees.
 */
import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { describe, expect, it, vi } from 'vitest';

import { AgentController } from '../../agent-controller/agent-controller';
import { createMockWorkspace } from '../../agent-controller/test-utils';
import { executeTarget } from '../../datasets/experiment/executor';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { InMemoryStore } from '../../storage/mock';
import { Agent } from '../agent';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

type Turn = { text: string } | { toolName: string; input: unknown };

/** Plays `turns` in order, then repeats the last one. */
function scriptedModel(...turns: [Turn, ...Turn[]]) {
  let call = 0;
  const next = () => turns[Math.min(call++, turns.length - 1)]!;
  return new MockLanguageModelV2({
    doGenerate: async () => {
      const turn = next();
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        finishReason: 'stop' as const,
        usage,
        content: [{ type: 'text' as const, text: 'text' in turn ? turn.text : '' }],
      };
    },
    doStream: async () => {
      const turn = next();
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        stream: convertArrayToReadableStream([
          { type: 'stream-start' as const, warnings: [] },
          ...('text' in turn
            ? [
                { type: 'text-start' as const, id: 't' },
                { type: 'text-delta' as const, id: 't', delta: turn.text },
                { type: 'text-end' as const, id: 't' },
              ]
            : [
                {
                  type: 'tool-call' as const,
                  toolCallId: `call-${call}`,
                  toolName: turn.toolName,
                  input: JSON.stringify(turn.input),
                },
              ]),
          {
            type: 'finish' as const,
            finishReason: 'text' in turn ? ('stop' as const) : ('tool-calls' as const),
            usage,
          },
        ]),
      };
    },
  });
}

const settle = () => new Promise(resolve => setTimeout(resolve, 100));

/** An agent that suggests next prompts by default, and the model it would do so with. */
function suggestingAgent(
  options: Partial<ConstructorParameters<typeof Agent>[0]> = {},
  ownMemory?: { thread: string; resource: string },
) {
  const suggestionModel = scriptedModel({ text: 'The 3-day one' });
  const agent = new Agent({
    id: 'planner',
    name: 'Planner',
    description: 'Plans trips',
    instructions: 'You plan trips.',
    model: scriptedModel({ text: 'Do you want the 2-day or the 3-day itinerary?' }),
    memory: new MockMemory(),
    defaultOptions: { suggestNextPrompt: { model: suggestionModel }, ...(ownMemory && { memory: ownMemory }) },
    ...options,
  });
  return { agent, suggestionModel };
}

describe('an agent that suggests next prompts by default suggests nothing', () => {
  it.each([
    ['', undefined],
    [' to a subagent with a thread of its own', { thread: 'own', resource: 'planner' }],
  ])("for a supervisor's delegation%s", async (_name, ownMemory) => {
    const { agent, suggestionModel } = suggestingAgent({}, ownMemory);
    const supervisor = new Agent({
      id: 'supervisor',
      name: 'Supervisor',
      instructions: 'You delegate.',
      model: scriptedModel({ toolName: 'agent-planner', input: { prompt: 'Plan Lisbon' } }, { text: 'Done.' }),
      memory: new MockMemory(),
      agents: { planner: agent },
    });
    const delegated = vi.spyOn(agent, 'stream');

    const result = await supervisor.stream('Plan a weekend in Lisbon.', {
      memory: { thread: 'supervised', resource: 'traveller' },
    });
    await result.consumeStream();
    await settle();

    expect(delegated).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ suggestNextPrompt: false }));
    expect(suggestionModel.doGenerateCalls).toHaveLength(0);
  });

  it('for a forked subagent, only for the thread the user is on', async () => {
    const storage = new InMemoryStore();
    const memory = new MockMemory({ storage });
    const { agent, suggestionModel } = suggestingAgent({
      memory,
      model: scriptedModel(
        { toolName: 'subagent', input: { agentType: 'explore', task: 'Find flights', forked: true } },
        { text: 'Two flights fit.' },
        { text: 'Do you want the 2-day or the 3-day itinerary?' },
      ),
    });
    const controller = new AgentController({
      id: 'fork-controller',
      workspace: createMockWorkspace(),
      storage,
      memory,
      initialState: { yolo: true },
      subagents: [{ id: 'explore', name: 'Explore', description: 'Explores', instructions: 'Explore.', forked: true }],
      modes: [{ id: 'default', name: 'Default', default: true, agent }],
    });
    await controller.init();
    const session = await controller.createSession({ id: 'traveller', ownerId: 'owner' });
    const events: string[] = [];
    session.subscribe(event => events.push(event.type));

    await session.sendMessage({ content: 'Plan a weekend in Lisbon.' });
    await vi.waitFor(() => expect(events).toContain('prompt_suggestion'), { timeout: 10_000 });
    await settle();

    expect(events).toContain('subagent_end');
    expect(suggestionModel.doGenerateCalls).toHaveLength(1);
  });

  it('for an experiment item', async () => {
    const { agent, suggestionModel } = suggestingAgent();

    const { output } = await executeTarget(agent, 'agent', { input: 'Plan a weekend in Lisbon.' });
    await settle();

    expect(output).toMatchObject({ text: 'Do you want the 2-day or the 3-day itinerary?' });
    expect(suggestionModel.doGenerateCalls).toHaveLength(0);
  });
});

it('a versioned agent stops the suggestion of its previous run', async () => {
  const release: Array<() => void> = [];
  const aborted: boolean[] = [];
  const slowModel = new MockLanguageModelV2({
    doGenerate: ({ abortSignal }) =>
      new Promise((_, reject) => {
        const index = aborted.push(false) - 1;
        release.push(() => reject(new Error('released')));
        abortSignal?.addEventListener('abort', () => {
          aborted[index] = true;
          reject(abortSignal.reason);
        });
      }),
  });
  const { agent } = suggestingAgent({ defaultOptions: { suggestNextPrompt: { model: slowModel } } });
  new Mastra({ agents: { planner: agent }, logger: false });
  // The editor runs each request of a versioned agent on its own fork.
  const reply = async () =>
    agent.__fork().generate('Plan a weekend in Lisbon.', { memory: { thread: 'versioned', resource: 'traveller' } });

  await reply();
  await vi.waitFor(() => expect(aborted).toEqual([false]));
  await reply();
  await vi.waitFor(() => expect(aborted).toEqual([true, false]));
  release.forEach(done => done());
});
