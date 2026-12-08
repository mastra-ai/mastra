import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import { describe, expect, it } from 'vitest';

import { OBSERVATIONAL_MEMORY_DEFAULTS } from '../constants';
import { geminiThinkingDefaultsProcessors } from '../gemini-thinking-defaults';

type Phase = 'observation' | 'reflection';

function createModel(modelId: string, { fail = false } = {}) {
  return new MockLanguageModelV2({
    provider: 'google.generative-ai',
    modelId,
    doStream: async () => {
      if (fail) throw new Error(`${modelId} unavailable`);
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: 't' },
          { type: 'text-delta', id: 't', delta: 'ok' },
          { type: 'text-end', id: 't' },
          { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
        ]),
      };
    },
  });
}

async function run(phase: Phase, model: any, providerOptions = OBSERVATIONAL_MEMORY_DEFAULTS[phase].providerOptions) {
  const agent = new Agent({
    id: 'thinking-test',
    name: 'thinking-test',
    instructions: 'test',
    model,
    maxRetries: 0,
    inputProcessors: geminiThinkingDefaultsProcessors(providerOptions, phase),
  });
  const result = await agent.stream('hi', { maxSteps: 1, providerOptions: providerOptions as any });
  await result.consumeStream();
}

const sentThinking = (model: MockLanguageModelV2) =>
  (model.doStreamCalls[0]?.providerOptions as any)?.google?.thinkingConfig;

describe('Gemini thinking defaults', () => {
  it('sends a thinking level, not a budget, to Gemini 3', async () => {
    const model = createModel('gemini-3.5-flash-lite');
    await run('observation', model);
    expect(sentThinking(model)).toEqual({ thinkingLevel: 'low' });
  });

  it('sends the previous budgets to Gemini 2.x', async () => {
    const observer = createModel('gemini-2.5-flash');
    await run('observation', observer);
    expect(sentThinking(observer)).toEqual({ thinkingBudget: 215 });

    const reflector = createModel('gemini-2.5-flash');
    await run('reflection', reflector);
    expect(sentThinking(reflector)).toEqual({ thinkingBudget: 1024 });
  });

  it('uses the model an async model function resolves to', async () => {
    const model = createModel('gemini-2.5-flash');
    await run('reflection', async () => model);
    expect(sentThinking(model)).toEqual({ thinkingBudget: 1024 });
  });

  it('uses the model of each fallback attempt', async () => {
    const gemini2 = createModel('gemini-2.5-flash', { fail: true });
    const gemini3 = createModel('gemini-3.5-flash-lite');
    await run('reflection', [
      { model: gemini2, maxRetries: 0 },
      { model: gemini3, maxRetries: 0 },
    ]);
    expect(sentThinking(gemini2)).toEqual({ thinkingBudget: 1024 });
    expect(sentThinking(gemini3)).toEqual({ thinkingLevel: 'low' });
  });

  it('lets a budget set on a fallback entry replace the default level', async () => {
    const model = createModel('gemini-3.5-flash-lite');
    await run('observation', [
      { model, maxRetries: 0, providerOptions: { google: { thinkingConfig: { thinkingBudget: 512 } } } },
    ]);
    expect(sentThinking(model)).toEqual({ thinkingBudget: 512 });
  });

  it('keeps a budget set on a Gemini 2.x fallback entry', async () => {
    const model = createModel('gemini-2.5-flash');
    await run('observation', [
      { model, maxRetries: 0, providerOptions: { google: { thinkingConfig: { thinkingBudget: 2048 } } } },
    ]);
    expect(sentThinking(model)).toEqual({ thinkingBudget: 2048 });
  });

  it('sends provider options the user set unchanged', async () => {
    const providerOptions = { google: { thinkingConfig: { thinkingLevel: 'high' as const } } };
    expect(geminiThinkingDefaultsProcessors(providerOptions, 'observation')).toEqual([]);

    const model = createModel('gemini-2.5-flash');
    await run('observation', model, providerOptions);
    expect(sentThinking(model)).toEqual({ thinkingLevel: 'high' });
  });
});
