import { APICallError } from '@internal/ai-sdk-v5';
import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { Agent } from '../../agent';
import type { MastraDBMessage } from '../../agent/message-list';
import { Classifier } from '../../classifier';
import { Mastra } from '../../mastra';
import { RequestContext } from '../../request-context';
import { ModelSelectionProcessor } from './model-selection';

function userMessage(text: string): MastraDBMessage {
  return {
    id: 'm1',
    role: 'user',
    createdAt: new Date(),
    threadId: 't1',
    resourceId: 'r1',
    content: { format: 2, parts: [{ type: 'text', text }] },
  } as unknown as MastraDBMessage;
}

function assistantMessage(text: string): MastraDBMessage {
  return {
    id: 'a1',
    role: 'assistant',
    createdAt: new Date(),
    threadId: 't1',
    resourceId: 'r1',
    content: { format: 2, parts: [{ type: 'text', text }] },
  } as unknown as MastraDBMessage;
}

const mockEvaluationModel = {
  specificationVersion: 'v1',
  provider: 'mock',
  modelId: 'mock-evaluation-model',
  supportedQuestionTypes: ['choice', 'score', 'boolean'],
} as any;

/** A configured classifier whose decide() is stubbed, so tests stay deterministic. */
function stubClassifier(answers: Record<string, unknown>, id = 'triage') {
  const classifier = new Classifier({
    id,
    model: mockEvaluationModel,
    questions: {
      complexity: {
        type: 'choice',
        criteria: {
          trivial: 'Answerable in one sentence',
          complex: 'Needs multi-step reasoning',
        },
      },
      sensitive: {
        type: 'boolean',
        criteria: { true: 'Sensitive', false: 'Routine' },
      },
    },
  });

  const evaluate = vi.fn().mockResolvedValue({
    answers,
    usage: { totalTokens: 10 },
    warnings: [],
    response: { modelId: 'stub', timestamp: new Date() },
  });
  (classifier as any).decide = evaluate;
  return { classifier, evaluate };
}

/**
 * A choices-form processor whose built classifier delegates to `classifier`, reading its
 * `complexity` answer as the routing decision. Choices are named after the criteria.
 */
function choicesFrom(classifier: Classifier<any>, extra: Record<string, unknown> = {}) {
  const processor = new ModelSelectionProcessor({
    model: mockEvaluationModel,
    choices: [
      { name: 'trivial', model: 'openai/gpt-4o-mini', criteria: 'Answerable in one sentence' },
      { name: 'complex', model: 'openai/gpt-4o', criteria: 'Needs multi-step reasoning' },
    ],
    ...extra,
  } as any);
  const built = (processor as any).classifierOrId as Classifier<any>;
  (built as any).decide = async (args: any) => {
    const result = await classifier.decide(args);
    return { ...result, answers: { model: (result.answers as any).complexity } };
  };
  return processor;
}

async function route(processor: ModelSelectionProcessor<any>, text: string, stepNumber = 0) {
  const state: Record<string, unknown> = {};
  await processor.processInput({
    messages: [userMessage(text)],
    systemMessages: [],
    state,
    durableState: {},
    abort: (() => {
      throw new Error('aborted');
    }) as never,
  } as any);
  return processor.processInputStep({ stepNumber, state, durableState: {} } as any);
}

describe('ModelSelectionProcessor', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    warn.mockRestore();
  });

  describe('choice mapping', () => {
    it('applies the mapped model when the classifier is confident', async () => {
      const { classifier } = stubClassifier({ complexity: { choice: 'trivial', probability: 0.9 } });
      const processor = choicesFrom(classifier, {});

      expect(await route(processor, 'what is 2+2')).toEqual({ model: 'openai/gpt-4o-mini' });
    });

    it('routes on the choice alone when no threshold is configured', async () => {
      // Not every evaluation model returns probabilities for choice questions.
      const { classifier } = stubClassifier({ complexity: { choice: 'trivial' } });
      const processor = choicesFrom(classifier, {});

      expect(await route(processor, 'what is 2+2')).toEqual({ model: 'openai/gpt-4o-mini' });
    });

    it('abstains when a threshold is set but the model returned no distribution', async () => {
      // Fail closed: an unevaluatable threshold must not silently pass.
      const { classifier } = stubClassifier({ complexity: { choice: 'trivial' } });
      const processor = choicesFrom(classifier, {
        minProbability: 0.6,
      });

      expect(await route(processor, 'what is 2+2')).toEqual({});
    });

    it('abstains below the probability threshold, leaving the configured model', async () => {
      const { classifier } = stubClassifier({
        complexity: { choice: 'trivial', probabilities: { trivial: 0.4, complex: 0.6 } },
      });
      const processor = choicesFrom(classifier, {
        minProbability: 0.6,
      });

      expect(await route(processor, 'ambiguous request')).toEqual({});
    });

    it('honours a custom threshold', async () => {
      const { classifier } = stubClassifier({
        complexity: { choice: 'trivial', probabilities: { trivial: 0.4, complex: 0.6 } },
      });
      const processor = choicesFrom(classifier, {
        minProbability: 0.3,
      });

      expect(await route(processor, 'ambiguous request')).toEqual({ model: 'openai/gpt-4o-mini' });
    });
  });

  describe('select form', () => {
    it('lets the caller combine multiple questions', async () => {
      const { classifier } = stubClassifier({
        complexity: { choice: 'trivial', probability: 0.95 },
        sensitive: { probability: 0.8 },
      });
      const processor = new ModelSelectionProcessor({
        classifier,
        select: ({ complexity, sensitive }) => {
          // Sensitive requests stay on the configured model even when trivial.
          if (sensitive.probability >= 0.3) return undefined;
          return complexity.choice === 'trivial' ? 'openai/gpt-4o-mini' : undefined;
        },
      });

      expect(await route(processor, 'reset my password and refund me')).toEqual({});
    });

    it('applies the selected model when policy allows', async () => {
      const { classifier } = stubClassifier({
        complexity: { choice: 'trivial', probability: 0.95 },
        sensitive: { probability: 0.05 },
      });
      const processor = new ModelSelectionProcessor({
        classifier,
        select: ({ complexity, sensitive }) => {
          if (sensitive.probability >= 0.3) return undefined;
          return complexity.choice === 'trivial' ? 'openai/gpt-4o-mini' : undefined;
        },
      });

      expect(await route(processor, 'what time is it')).toEqual({ model: 'openai/gpt-4o-mini' });
    });
  });

  describe('choices form', () => {
    function choicesRouter(overrides: Record<string, unknown> = {}) {
      return new ModelSelectionProcessor({
        model: mockEvaluationModel,
        choices: [
          { model: 'openai/gpt-4o-mini', criteria: 'Greetings and simple lookups' },
          { model: 'openai/gpt-4o', criteria: 'Multi-step reasoning' },
        ],
        ...overrides,
      } as any);
    }

    /** Swap in a stubbed decide() on the classifier the processor built for itself. */
    function stubBuiltClassifier(processor: ModelSelectionProcessor<any>, answers: Record<string, unknown>) {
      const built = (processor as any).classifierOrId as Classifier<any>;
      const evaluate = vi.fn().mockResolvedValue({
        answers,
        usage: { totalTokens: 10 },
        warnings: [],
        response: { modelId: 'stub', timestamp: new Date() },
      });
      (built as any).decide = evaluate;
      return evaluate;
    }

    it('builds a classifier from co-located choices and routes on it', async () => {
      const processor = choicesRouter();
      stubBuiltClassifier(processor, {
        model: { choice: 'openai/gpt-4o-mini', probabilities: { 'openai/gpt-4o-mini': 0.9 } },
      });

      expect(await route(processor, 'hi')).toEqual({ model: 'openai/gpt-4o-mini' });
    });

    it('names choices after their model, and derives criteria from each choice', () => {
      const processor = choicesRouter();
      const built = (processor as any).classifierOrId as Classifier<any>;
      const question = (built.questions as any).model;

      expect(question.type).toBe('choice');
      expect(Object.keys(question.criteria)).toEqual(['openai/gpt-4o-mini', 'openai/gpt-4o']);
      expect(question.criteria['openai/gpt-4o']).toBe('Multi-step reasoning');
    });

    it('gives the classifier a default objective to prefer the cheaper model', () => {
      const built = (choicesRouter() as any).classifierOrId as Classifier<any>;
      expect((built.questions as any).model.instructions).toMatch(/least capable model/i);
    });

    it('accepts an explicit objective', () => {
      const built = (choicesRouter({ instructions: 'Always prefer accuracy over cost.' }) as any)
        .classifierOrId as Classifier<any>;
      expect((built.questions as any).model.instructions).toBe('Always prefer accuracy over cost.');
    });

    it('rejects fewer than two choices', () => {
      expect(
        () =>
          new ModelSelectionProcessor({
            model: mockEvaluationModel,
            choices: [{ model: 'openai/gpt-4o', criteria: 'everything' }],
          } as any),
      ).toThrow(/at least two choices/i);
    });

    it('rejects two choices that would share a name', () => {
      expect(
        () =>
          new ModelSelectionProcessor({
            model: mockEvaluationModel,
            choices: [
              { model: 'openai/gpt-4o', criteria: 'hard things' },
              { model: 'openai/gpt-4o', criteria: 'other hard things' },
            ],
          } as any),
      ).toThrow(/two choices named/i);
    });

    it('rejects a choice with empty criteria', () => {
      expect(
        () =>
          new ModelSelectionProcessor({
            model: mockEvaluationModel,
            choices: [
              { model: 'openai/gpt-4o-mini', criteria: '   ' },
              { model: 'openai/gpt-4o', criteria: 'hard things' },
            ],
          } as any),
      ).toThrow(/no criteria/i);
    });
  });

  describe('onDecision', () => {
    it('reports the selected model, choice and confidence', async () => {
      const seen: any[] = [];
      const { classifier } = stubClassifier({
        complexity: { choice: 'trivial', probabilities: { trivial: 0.91, complex: 0.09 } },
      });
      const processor = choicesFrom(classifier, {
        onDecision: d => void seen.push(d),
      });

      await route(processor, 'hi');
      expect(seen).toEqual([{ model: 'openai/gpt-4o-mini', choice: 'trivial', probability: 0.91 }]);
    });

    it('reports abstention below the threshold, with the confidence that failed it', async () => {
      const seen: any[] = [];
      const { classifier } = stubClassifier({
        complexity: { choice: 'trivial', probabilities: { trivial: 0.4, complex: 0.6 } },
      });
      const processor = choicesFrom(classifier, {
        minProbability: 0.8,
        onDecision: d => void seen.push(d),
      });

      expect(await route(processor, 'hi')).toEqual({});
      expect(seen).toEqual([{ choice: 'trivial', probability: 0.4, abstained: 'below-threshold' }]);
    });

    it('reports abstention when the classifier fails', async () => {
      const seen: any[] = [];
      const { classifier } = stubClassifier({});
      (classifier as any).decide = vi.fn().mockRejectedValue(new Error('judge down'));
      const processor = choicesFrom(classifier, {
        onDecision: d => void seen.push(d),
      });

      expect(await route(processor, 'hi')).toEqual({});
      expect(seen).toEqual([{ abstained: 'error' }]);
    });

    it('reports abstention when the classifier refuses the routing question', async () => {
      const seen: any[] = [];
      const { classifier } = stubClassifier({ complexity: { type: 'refusal' } });
      const processor = choicesFrom(classifier, {
        onDecision: d => void seen.push(d),
      });

      expect(await route(processor, 'hi')).toEqual({});
      expect(seen).toEqual([{ abstained: 'refused' }]);
    });

    it('does not let a throwing callback fail the request', async () => {
      const { classifier } = stubClassifier({
        complexity: { choice: 'trivial', probabilities: { trivial: 1 } },
      });
      const processor = choicesFrom(classifier, {
        onDecision: () => {
          throw new Error('logging blew up');
        },
      });

      expect(await route(processor, 'hi')).toEqual({ model: 'openai/gpt-4o-mini' });
    });
  });

  it('reads confidence from the choice distribution, not a probability field', async () => {
    // A ChoiceAnswer carries `probabilities`, never a scalar `probability`. Reading the
    // wrong field made minProbability abstain on every request.
    const { classifier } = stubClassifier({
      complexity: { choice: 'trivial', probabilities: { trivial: 0.95, complex: 0.05 } },
    });
    const processor = choicesFrom(classifier, {
      minProbability: 0.9,
    });

    expect(await route(processor, 'hi')).toEqual({ model: 'openai/gpt-4o-mini' });
  });

  it('classifies the latest user message, not the whole history', async () => {
    const { classifier, evaluate } = stubClassifier({ complexity: { choice: 'trivial' } });
    const processor = choicesFrom(classifier, {});

    const state: Record<string, unknown> = {};
    await processor.processInput({
      messages: [
        userMessage('reconcile these two conflicting refund policies for me'),
        assistantMessage('Here is the reconciliation...'),
        userMessage('thanks, what is your support email?'),
      ],
      systemMessages: [],
      state,
      durableState: {},
      abort: (() => {
        throw new Error('aborted');
      }) as never,
    } as any);

    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(evaluate.mock.calls[0]![0].state).toEqual({ request: 'thanks, what is your support email?' });
  });

  it('routes every step by default, because later steps carry most of the tokens', async () => {
    const { classifier } = stubClassifier({ complexity: { choice: 'trivial' } });
    const processor = choicesFrom(classifier, {});

    const state: Record<string, unknown> = {};
    const configured = { modelId: 'configured' };
    await processor.processInput({
      messages: [userMessage('what is 2+2')],
      systemMessages: [],
      state,
      durableState: {},
    } as any);
    expect(processor.processInputStep({ stepNumber: 0, state, durableState: {}, model: configured } as any)).toEqual({
      model: 'openai/gpt-4o-mini',
    });
    expect(processor.processInputStep({ stepNumber: 3, state, durableState: {}, model: configured } as any)).toEqual({
      model: 'openai/gpt-4o-mini',
    });
  });

  it("only swaps the opening call under scope 'first-step'", async () => {
    const { classifier } = stubClassifier({ complexity: { choice: 'trivial' } });
    const processor = choicesFrom(classifier, {
      scope: 'first-step',
    });

    expect(await route(processor, 'what is 2+2', 0)).toEqual({ model: 'openai/gpt-4o-mini' });
    expect(await route(processor, 'what is 2+2', 1)).toEqual({});
  });

  it('classifies once per request, not once per step', async () => {
    const { classifier, evaluate } = stubClassifier({ complexity: { choice: 'trivial', probability: 0.9 } });
    const processor = choicesFrom(classifier, {});

    const state: Record<string, unknown> = {};
    const args = {
      messages: [userMessage('hi')],
      systemMessages: [],
      state,
      durableState: {},
      abort: (() => {}) as never,
    };
    await processor.processInput(args as any);
    await processor.processInput(args as any);

    expect(evaluate).toHaveBeenCalledTimes(1);
  });

  it('fails open when the classifier throws', async () => {
    const { classifier, evaluate } = stubClassifier({});
    evaluate.mockRejectedValue(new Error('provider down'));
    const processor = choicesFrom(classifier, {});

    expect(await route(processor, 'anything')).toEqual({});
    expect(warn).toHaveBeenCalled();
  });

  it('skips classification when there is no user text', async () => {
    const { classifier, evaluate } = stubClassifier({ complexity: { choice: 'trivial', probability: 0.9 } });
    const processor = choicesFrom(classifier, {});

    const state: Record<string, unknown> = {};
    await processor.processInput({
      messages: [],
      systemMessages: [],
      state,
      durableState: {},
      abort: (() => {}) as never,
    } as any);

    expect(evaluate).not.toHaveBeenCalled();
    expect(processor.processInputStep({ stepNumber: 0, state, durableState: {} } as any)).toEqual({});
  });

  describe('on a process that did not run processInput', () => {
    // A durable run saves each processor's durableState; the process running a later step restores it.
    const decideOn = async (
      processor: ModelSelectionProcessor<any>,
      text: string,
      durableState: Record<string, unknown>,
      requestContext = new RequestContext(),
    ) => {
      await processor.processInput({
        messages: [userMessage(text)],
        systemMessages: [],
        state: {},
        durableState,
        requestContext,
        abort: (() => {
          throw new Error('aborted');
        }) as never,
      } as any);
    };
    const laterStep = (
      processor: ModelSelectionProcessor<any>,
      durableState: Record<string, unknown>,
      requestContext = new RequestContext(),
    ) =>
      processor.processInputStep({
        stepNumber: 1,
        state: {},
        durableState: JSON.parse(JSON.stringify(durableState)),
        requestContext,
      } as any);

    it('applies the choice made where the run started, without classifying again', async () => {
      const { classifier, evaluate } = stubClassifier({ complexity: { choice: 'trivial' } });
      const durableState = {};
      await decideOn(choicesFrom(classifier), 'what is 2+2', durableState);

      expect(await laterStep(choicesFrom(classifier), durableState)).toEqual({ model: 'openai/gpt-4o-mini' });
      expect(evaluate).toHaveBeenCalledTimes(1);
    });

    it('applies a model id a select function returned, but cannot carry a model instance', async () => {
      const { classifier } = stubClassifier({ complexity: { choice: 'complex' } });
      const byId = {};
      await decideOn(new ModelSelectionProcessor({ classifier, select: () => 'openai/gpt-4o' }), 'hard', byId);
      const byInstance = {};
      const instance = { specificationVersion: 'v2', provider: 'mock', modelId: 'big' } as any;
      await decideOn(new ModelSelectionProcessor({ classifier, select: () => instance }), 'hard', byInstance);

      const select = () => undefined;
      expect(await laterStep(new ModelSelectionProcessor({ classifier, select }), byId)).toEqual({
        model: 'openai/gpt-4o',
      });
      expect(await laterStep(new ModelSelectionProcessor({ classifier, select }), byInstance)).toEqual({});
    });

    it("ignores a decision this router couldn't have made", async () => {
      const { classifier } = stubClassifier({ complexity: { choice: 'trivial' } });
      const carrying = (decision: unknown) => ({ __modelSelectionDecision: decision });

      for (const decision of [{ model: 'openai/gpt-4o' }, { choice: 'unlisted' }, { choice: 'constructor' }]) {
        expect(await laterStep(choicesFrom(classifier), carrying(decision))).toEqual({});
      }
      const select = () => undefined;
      expect(
        await laterStep(new ModelSelectionProcessor({ classifier, select }), carrying({ choice: 'trivial' })),
      ).toEqual({});
    });

    it("keeps two runs' decisions apart when they share a request context", async () => {
      const trivial = stubClassifier({ complexity: { choice: 'trivial' } }).classifier;
      const complex = stubClassifier({ complexity: { choice: 'complex' } }).classifier;
      const requestContext = new RequestContext();
      const first = {};
      const second = {};
      await decideOn(choicesFrom(trivial), 'what is 2+2', first, requestContext);
      await decideOn(choicesFrom(complex), 'prove the four colour theorem', second, requestContext);

      expect(await laterStep(choicesFrom(trivial), first, requestContext)).toEqual({ model: 'openai/gpt-4o-mini' });
      expect(await laterStep(choicesFrom(trivial), second, requestContext)).toEqual({ model: 'openai/gpt-4o' });
    });
  });

  describe('validation', () => {
    it('rejects a classifier with no configured questions', () => {
      const bare = new Classifier({ id: 'bare', model: mockEvaluationModel });
      expect(() => new ModelSelectionProcessor({ classifier: bare, select: () => undefined })).toThrow(
        /questions configured in its constructor/,
      );
    });
  });

  describe('registered classifier', () => {
    it('resolves a classifier id at run time', async () => {
      const { classifier } = stubClassifier({ complexity: { choice: 'complex', probability: 0.9 } }, 'triage');
      const processor = new ModelSelectionProcessor({
        classifier: 'triage',
        select: ({ complexity }: any) => (complexity.choice === 'complex' ? 'openai/gpt-4o' : undefined),
      });

      const mastra = new Mastra({ classifiers: { triage: classifier } });
      processor.__registerMastra(mastra);

      expect(await route(processor, 'design a migration plan')).toEqual({ model: 'openai/gpt-4o' });
    });

    it('fails open with a warning when the id is not registered', async () => {
      const processor = new ModelSelectionProcessor({
        classifier: 'missing',
        select: () => 'a',
      });
      processor.__registerMastra(new Mastra({}));

      expect(await route(processor, 'hello')).toEqual({});
      expect(warn).toHaveBeenCalled();
    });
  });
});

describe('agent fallbacks', () => {
  function textModel(text: string) {
    return new MockLanguageModelV2({
      doStream: async () => ({
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'response-metadata', id: 'id-0', modelId: text, timestamp: new Date(0) },
          { type: 'text-start', id: 'text-1' },
          { type: 'text-delta', id: 'text-1', delta: text },
          { type: 'text-end', id: 'text-1' },
          { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
        ]),
      }),
    });
  }

  function failingModel() {
    const error = new APICallError({
      message: 'unavailable',
      url: 'https://api.example.com',
      requestBodyValues: {},
      statusCode: 503,
      isRetryable: false,
    });
    const doStream = vi.fn(async () => {
      throw error;
    });
    return { model: new MockLanguageModelV2({ doStream }), doStream };
  }

  it('lets the configured fallback serve the request when the selected model fails', async () => {
    const { classifier } = stubClassifier({ complexity: { choice: 'complex' } });
    const selected = failingModel();
    const agent = new Agent({
      id: 'selection-fallback',
      name: 'selection-fallback',
      instructions: 'test',
      model: [
        { model: textModel('primary'), maxRetries: 0 },
        { model: textModel('fallback'), maxRetries: 0 },
      ],
      inputProcessors: [new ModelSelectionProcessor({ classifier, select: () => selected.model })],
    });

    const result = await agent.stream('Explain distributed consensus');

    expect(await result.text).toBe('fallback');
    expect(selected.doStream).toHaveBeenCalledTimes(1);
  });

  it('surfaces the selected model failure when the agent has a single model', async () => {
    const { classifier } = stubClassifier({ complexity: { choice: 'complex' } });
    const selected = failingModel();
    const agent = new Agent({
      id: 'selection-single',
      name: 'selection-single',
      instructions: 'test',
      model: textModel('primary'),
      maxRetries: 0,
      inputProcessors: [new ModelSelectionProcessor({ classifier, select: () => selected.model })],
    });

    const result = await agent.stream('Explain distributed consensus');
    await result.consumeStream();

    expect(selected.doStream).toHaveBeenCalledTimes(1);
    expect(result.error).toMatchObject({ message: 'unavailable' });
  });
});
