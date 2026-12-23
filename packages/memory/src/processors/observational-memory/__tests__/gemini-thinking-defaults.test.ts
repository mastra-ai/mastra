import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import { describe, expect, it, vi } from 'vitest';

import { OBSERVATIONAL_MEMORY_DEFAULTS } from '../constants';
import { geminiThinkingDefaultsProcessors } from '../gemini-thinking-defaults';
import { ObserverRunner } from '../observer-runner';
import { ReflectorRunner } from '../reflector-runner';

type Phase = 'observation' | 'reflection';

function createModel(modelId: string, { fail = false, text = 'ok' } = {}) {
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
          { type: 'text-delta', id: 't', delta: text },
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

const REPLY = '<observations>\n* 🔴 (14:00) User asked for the pile plan.\n</observations>';

describe('Observer and Reflector runners with default provider options', () => {
  const message = {
    id: 'msg-1',
    role: 'user',
    threadId: 'thread-1',
    resourceId: 'resource-1',
    content: { format: 2, parts: [{ type: 'text', text: 'Add the pile plan.' }] },
    type: 'text',
    createdAt: new Date(),
  } as any;

  // Google does not reroute gemini-2.5-flash-lite, so a user who pins it must still get a budget.
  it('sends the Observer budget to a pinned Gemini 2.x model', async () => {
    const model = createModel('gemini-2.5-flash-lite', { text: REPLY });
    const runner = new ObserverRunner({
      observationConfig: {
        model: 'google/gemini-2.5-flash-lite',
        messageTokens: 1000,
        bufferTokens: false,
        previousObserverTokens: 1000,
        observeAttachments: false,
        providerOptions: OBSERVATIONAL_MEMORY_DEFAULTS.observation.providerOptions,
      } as any,
      observedMessageIds: new Set(),
      resolveModel: () => ({ model: model as any }),
      tokenCounter: { countMessages: () => 1 } as any,
    });

    await runner.call(undefined, [message]).catch(() => {});

    expect(sentThinking(model)).toEqual({ thinkingBudget: 215 });
  });

  it('sends the Reflector budget to a pinned Gemini 2.x model', async () => {
    const model = createModel('gemini-2.5-flash-lite', { text: REPLY });
    const runner = new ReflectorRunner({
      reflectionConfig: {
        model: 'google/gemini-2.5-flash-lite',
        observationTokens: 1000,
        providerOptions: OBSERVATIONAL_MEMORY_DEFAULTS.reflection.providerOptions,
      } as any,
      observationConfig: { model: 'google/gemini-2.5-flash-lite', messageTokens: 1000 } as any,
      tokenCounter: { countObservations: (text: string) => text?.length ?? 0 } as any,
      storage: {} as any,
      scope: 'thread',
      buffering: {} as any,
      emitDebugEvent: vi.fn(),
      persistMarkerToStorage: vi.fn(),
      persistMarkerToMessage: vi.fn(),
      getCompressionStartLevel: async () => 0,
      resolveModel: () => ({ model: model as any }),
    });

    await runner.call('* 🔴 User asked for the pile plan.').catch(() => {});

    expect(sentThinking(model)).toEqual({ thinkingBudget: 1024 });
  });
});
