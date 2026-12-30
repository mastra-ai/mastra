import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { describe, expect, it } from 'vitest';
import type { ThinkingLevelSetting } from '../../llm/reasoning/thinking';
import { Mastra } from '../../mastra';
import { InMemoryStore } from '../../storage';
import { Agent } from '../agent';
import { createDurableAgent } from '../durable';
import type { ModelWithRetries } from '../types';

function recordingModel(provider: string, modelId: string, { fails = false } = {}) {
  const sent: unknown[] = [];
  const model = new MockLanguageModelV2({
    provider,
    modelId,
    doStream: async ({ providerOptions }) => {
      sent.push(providerOptions);
      if (fails) throw new Error(`${modelId} is down`);
      return {
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: '1' },
          { type: 'text-delta', id: '1', delta: 'Done.' },
          { type: 'text-end', id: '1' },
          { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
        ]),
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
      };
    },
  });
  return { model, sent };
}

const gpt = (options?: { fails?: boolean }) => recordingModel('openai.responses', 'gpt-5-mini', options);
const claude = () => recordingModel('anthropic.messages', 'claude-sonnet-4-5');
const nonReasoning = () => recordingModel('openai.responses', 'gpt-4o-mini');

describe.each(['plain', 'durable'] as const)('thinkingLevel on a %s agent', kind => {
  async function run(model: ModelWithRetries[] | MockLanguageModelV2, thinkingLevel?: ThinkingLevelSetting) {
    const agent = new Agent({ id: 'notes', name: 'Notes', instructions: 'Be brief.', model });
    if (kind === 'plain') {
      return (await agent.stream('Hi', { thinkingLevel })).text;
    }
    const durable = createDurableAgent({ agent });
    new Mastra({ logger: false, storage: new InMemoryStore(), agents: { notes: durable } });
    const { output, cleanup } = await durable.stream('Hi', { thinkingLevel });
    const text = await output.text;
    await cleanup?.();
    return text;
  }

  it("asks the model that answers at its own entry's level, in its provider's form", async () => {
    const first = gpt({ fails: true });
    const second = claude();

    const text = await run([
      { model: first.model, maxRetries: 0, thinkingLevel: 'low' },
      { model: second.model, maxRetries: 0, thinkingLevel: 'high' },
    ]);

    expect(text).toBe('Done.');
    expect(first.sent[0]).toEqual({ openai: { reasoningEffort: 'low' } });
    expect(second.sent).toEqual([{ anthropic: { thinking: { type: 'enabled', budgetTokens: expect.any(Number) } } }]);
  });

  it("sends no thinking to a fallback that can't reason when the call sets a level", async () => {
    const first = gpt({ fails: true });
    const second = nonReasoning();

    const text = await run(
      [
        { model: first.model, maxRetries: 0 },
        { model: second.model, maxRetries: 0 },
      ],
      'high',
    );

    expect(text).toBe('Done.');
    expect(first.sent[0]).toEqual({ openai: { reasoningEffort: 'high' } });
    expect(second.sent[0] ?? {}).toEqual({});
  });

  it.each([
    { call: 'low', sent: { openai: { reasoningEffort: 'low' } } },
    { call: 'off', sent: {} },
    { call: undefined, sent: { openai: { reasoningEffort: 'high' } } },
  ] as const)("runs an entry saved at high with $sent when the call's level is $call", async ({ call, sent }) => {
    const only = gpt();

    await run([{ model: only.model, thinkingLevel: 'high' }], call);

    expect(only.sent[0] ?? {}).toEqual(sent);
  });

  it("applies the call's level to an agent with a single model", async () => {
    const only = gpt();

    await run(only.model, 'medium');

    expect(only.sent).toEqual([{ openai: { reasoningEffort: 'medium' } }]);
  });

  it("replaces the entry's own thinking options and keeps the others", async () => {
    const only = gpt();

    await run([
      {
        model: only.model,
        thinkingLevel: 'high',
        providerOptions: { openai: { reasoningEffort: 'low', store: false } },
      },
    ]);

    expect(only.sent).toEqual([{ openai: { reasoningEffort: 'high', store: false } }]);
  });
});
