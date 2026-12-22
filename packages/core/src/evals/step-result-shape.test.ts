import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { describe, expect, it, vi } from 'vitest';
import { Agent } from '../agent';
import { Mastra } from '../mastra';
import { InMemoryStore } from '../storage';
import { createScorer } from './base';
import { wrapScalarStepResults } from './types';

// Preprocess and analyze results are stored as records. A scalar result used to pass
// `scorer.run()` while live scores were dropped at save time with nothing printed.

const run = { input: 'hi', output: 'hello' };

function scorerReturning(step: 'preprocess' | 'analyze', value: unknown) {
  const base = createScorer({ id: 'len', description: 'len', type: 'agent' });
  const withStep = step === 'preprocess' ? base.preprocess(() => value) : base.analyze(() => value);
  return withStep.generateScore(() => 1);
}

const nonObjectResults = [
  ['string', 'some text'],
  ['number', 42],
  ['boolean', false],
  ['array', ['a', 'b']],
  ['null', null],
] as const;

describe('scorer.run() with a non-object step result', () => {
  it.each(nonObjectResults)('returns the raw %s result', async (_, value) => {
    await expect(scorerReturning('preprocess', value).run(run)).resolves.toMatchObject({
      score: 1,
      preprocessStepResult: value,
    });
    await expect(scorerReturning('analyze', value).run(run)).resolves.toMatchObject({
      score: 1,
      analyzeStepResult: value,
    });
  });
});

describe('wrapScalarStepResults', () => {
  it('wraps non-object step results and leaves objects and undefined alone', () => {
    const payload = { scorerId: 'len', preprocessStepResult: 'text', analyzeStepResult: { length: 4 } };
    expect(wrapScalarStepResults(payload)).toEqual({
      scorerId: 'len',
      preprocessStepResult: { value: 'text' },
      analyzeStepResult: { length: 4 },
    });
    expect(payload.preprocessStepResult).toBe('text');

    const bothScalar = { scorerId: 'len', preprocessStepResult: 'text', analyzeStepResult: 4 };
    expect(wrapScalarStepResults(bothScalar)).toEqual({
      scorerId: 'len',
      preprocessStepResult: { value: 'text' },
      analyzeStepResult: { value: 4 },
    });
    expect(bothScalar).toEqual({ scorerId: 'len', preprocessStepResult: 'text', analyzeStepResult: 4 });

    const untouched = { scorerId: 'len', analyzeStepResult: { length: 4 } };
    expect(wrapScalarStepResults(untouched)).toBe(untouched);
  });
});

describe('live agent scoring with a non-object step result', () => {
  function createSetup(step: 'preprocess' | 'analyze', result: unknown) {
    const model = new MockLanguageModelV2({
      doGenerate: async () => ({
        content: [{ type: 'text', text: 'hello' }],
        finishReason: 'stop',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
      }),
      doStream: async () => ({
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: 't' },
          { type: 'text-delta', id: 't', delta: 'hello' },
          { type: 'text-end', id: 't' },
          { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
        ]),
      }),
    });
    const scorer = scorerReturning(step, result);
    const agent = new Agent({
      id: 'agent',
      name: 'agent',
      instructions: 'be brief',
      model,
      scorers: { len: { scorer, sampling: { type: 'ratio', rate: 1 } } },
    });
    const mastra = new Mastra({ agents: { agent }, scorers: { len: scorer }, storage: new InMemoryStore() });
    const errorSpy = vi.spyOn(mastra.getLogger(), 'error');
    return { mastra, errorSpy };
  }

  async function listLiveScores(mastra: Mastra) {
    const scores = await mastra.getStorage()!.getStore('scores');
    return (await scores!.listScoresByScorerId({ scorerId: 'len', pagination: { page: 0, perPage: 10 } })).scores;
  }

  it.each(nonObjectResults)('saves a %s result wrapped as { value }', async (_, value) => {
    for (const step of ['preprocess', 'analyze'] as const) {
      const { mastra, errorSpy } = createSetup(step, value);

      await mastra.getAgent('agent').generate('hi');

      await vi.waitFor(async () => expect(await listLiveScores(mastra)).toHaveLength(1));
      expect((await listLiveScores(mastra))[0]).toMatchObject({ score: 1, [`${step}StepResult`]: { value } });
      expect(errorSpy).not.toHaveBeenCalled();
    }
  });

  it('saves an object result unchanged', async () => {
    const { mastra, errorSpy } = createSetup('preprocess', { text: 'some text' });

    await mastra.getAgent('agent').generate('hi');

    await vi.waitFor(async () => expect(await listLiveScores(mastra)).toHaveLength(1));
    expect((await listLiveScores(mastra))[0]).toMatchObject({ score: 1, preprocessStepResult: { text: 'some text' } });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('logs an error naming the scorer when live scoring fails', async () => {
    const { mastra, errorSpy } = createSetup('preprocess', { text: 'some text' });
    const scores = await mastra.getStorage()!.getStore('scores');
    vi.spyOn(scores!, 'saveScore').mockRejectedValue(new Error('disk full'));

    await mastra.getAgent('agent').generate('hi');

    await vi.waitFor(() =>
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(`Scorer 'len' failed to score AGENT 'agent'`)),
    );
    expect(errorSpy.mock.calls[0]![0]).toContain('disk full');
  });
});
