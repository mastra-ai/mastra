import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { Agent } from '../agent';
import { Mastra } from '../mastra';
import { InMemoryStore } from '../storage';
import { createScorer, ScorerRunError } from './base';
import { notScorable } from './not-scorable';

// Preprocess and analyze results are stored as records. A scalar result used to pass
// `scorer.run()` while live scores were dropped at save time with nothing printed.

const run = { input: 'hi', output: 'hello' };

function scorerReturning(step: 'preprocess' | 'analyze', value: unknown) {
  const base = createScorer({ id: 'len', description: 'len', type: 'agent' });
  const withStep = step === 'preprocess' ? base.preprocess(() => value as any) : base.analyze(() => value as any);
  return withStep.generateScore(() => 1);
}

describe('scorer preprocess/analyze results must be objects', () => {
  it.each([
    ['preprocess', 'some text', 'string'],
    ['preprocess', 42, 'number'],
    ['preprocess', ['a'], 'array'],
    ['preprocess', null, 'null'],
    ['analyze', 'some text', 'string'],
    ['analyze', [1, 2], 'array'],
  ] as const)('scorer.run() rejects a %s step that returns %j', async (step, value, typeName) => {
    const error = await scorerReturning(step, value)
      .run(run)
      .catch(e => e);

    expect(error).toBeInstanceOf(ScorerRunError);
    expect(error.failedStep).toBe(step);
    expect(error.message).toContain(`Scorer 'len' ${step} step must return an object, got ${typeName}.`);
  });

  it('rejects a non-object result from a prompt-object step', async () => {
    const scorer = createScorer({
      id: 'len',
      description: 'len',
      type: 'agent',
      judge: {
        model: new MockLanguageModelV2({
          doStream: async () => ({
            rawCall: { rawPrompt: null, rawSettings: {} },
            warnings: [],
            stream: convertArrayToReadableStream([
              { type: 'stream-start', warnings: [] },
              { type: 'text-start', id: 't' },
              { type: 'text-delta', id: 't', delta: '{"elements":["a","b"]}' },
              { type: 'text-end', id: 't' },
              { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
            ]),
          }),
        }),
        instructions: 'judge',
      },
    })
      // An array schema no longer type-checks; the cast models a caller without type checking.
      .preprocess({ description: 'p', outputSchema: z.array(z.string()) as any, createPrompt: () => 'p' })
      .generateScore(() => 1);

    const error = await scorer.run(run).catch(e => e);
    expect(error).toBeInstanceOf(ScorerRunError);
    expect(error.message).toContain(`Scorer 'len' preprocess step must return an object, got array.`);
  });

  it('still accepts objects, undefined, and notScorable()', async () => {
    await expect(scorerReturning('preprocess', { text: 'some text' }).run(run)).resolves.toMatchObject({
      score: 1,
      preprocessStepResult: { text: 'some text' },
    });
    await expect(scorerReturning('analyze', undefined).run(run)).resolves.toMatchObject({ score: 1 });
    await expect(scorerReturning('analyze', notScorable('nothing to do')).run(run)).resolves.toMatchObject({
      notScorable: { step: 'analyze', reason: 'nothing to do' },
    });
  });
});

describe('live agent scoring with a non-object step result', () => {
  function createSetup(preprocessResult: unknown) {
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
    const scorer = scorerReturning('preprocess', preprocessResult);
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

  it('logs an error naming the scorer when the step returns a string', async () => {
    const { mastra, errorSpy } = createSetup('some text');

    await mastra.getAgent('agent').generate('hi');

    await vi.waitFor(() =>
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(`Scorer 'len' preprocess step must return an object, got string.`),
      ),
    );
    expect(errorSpy.mock.calls[0]![0]).toContain(`Scorer 'len' failed to score AGENT 'agent'`);
    expect(await listLiveScores(mastra)).toHaveLength(0);
  });

  it('saves the live score when the step returns an object', async () => {
    const { mastra, errorSpy } = createSetup({ text: 'some text' });

    await mastra.getAgent('agent').generate('hi');

    await vi.waitFor(async () => expect(await listLiveScores(mastra)).toHaveLength(1));
    expect((await listLiveScores(mastra))[0]).toMatchObject({ score: 1, preprocessStepResult: { text: 'some text' } });
    expect(errorSpy).not.toHaveBeenCalled();
  });
});
