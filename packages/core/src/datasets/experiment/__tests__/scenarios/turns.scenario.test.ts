import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { createScorer } from '../../../../evals/base';
import { Mastra } from '../../../../mastra';
import { MASTRA_RESOURCE_ID_KEY, MASTRA_THREAD_ID_KEY } from '../../../../request-context';
import { InMemoryStore } from '../../../../storage';
import { createStep, createWorkflow } from '../../../../workflows';
import { EXPERIMENT_TURNS_INVALID, EXPERIMENT_TURNS_REQUIRE_MEMORY } from '../../index';
import {
  CONVERSATION_PATHS,
  conversationModel,
  conversationSeen,
  promptsSent,
  runConversationScenario,
  stopConversationScenarios,
} from './conversation-helpers';
import { recordingTool, scriptedModel } from './scenario-helpers';

/** A multi-turn dataset item: the user's side of a conversation, written in advance. */
const conversation = (...messages: string[]) => ({
  version: 1,
  turns: messages.map(input => ({ input })),
});

type TurnsOutput = {
  version: number;
  turns: {
    input: unknown;
    output: { text?: string; traceId?: string | null; toolResults?: unknown[]; error?: { message: string } | null };
  }[];
};
const turnsOf = (output: unknown) => (output as TurnsOutput).turns;

/**
 * BDD scenario: an experiment replays a scripted conversation against an agent.
 *
 * Given a dataset item `{ version: 1, turns: [{ input }, ...] }` and an agent with memory
 * When the experiment runs the item, whichever path runs it
 * Then the agent answers each turn in order on one conversation, and the result records
 * every turn with the reply the agent generated for it.
 */
describe.each(CONVERSATION_PATHS)('Experiment scenario: multi-turn conversation (%s)', path => {
  afterEach(stopConversationScenarios);

  it('answers every turn in order, seeing the earlier turns, and records each reply', async () => {
    const model = conversationModel();
    const groundTruth = { version: 1, turns: ['Asks for the order number', null], final: 'Order 4521 cancelled' };

    const { summary, results } = await runConversationScenario({
      path,
      model,
      items: [{ input: conversation('I want to cancel my order', 'It is 4521'), groundTruth }],
    });

    expect(summary).toMatchObject({ status: 'completed', succeededCount: 1, failedCount: 0 });
    const [row] = results;
    expect(row!.error).toBeNull();

    // The model was called once per turn, and turn 2 saw turn 1's question and answer.
    expect(promptsSent(model).map(conversationSeen)).toEqual([
      ['user: I want to cancel my order'],
      ['user: I want to cancel my order', 'assistant: re: I want to cancel my order', 'user: It is 4521'],
    ]);

    // The persisted row keeps what the item declared and records each turn's reply.
    expect(row!.input).toEqual(conversation('I want to cancel my order', 'It is 4521'));
    expect(row!.groundTruth).toEqual(groundTruth);
    expect(row!.output).toMatchObject({
      version: 1,
      turns: [
        { input: 'I want to cancel my order', output: { text: 're: I want to cancel my order' } },
        { input: 'It is 4521', output: { text: 're: It is 4521' } },
      ],
    });
  });

  it('keeps the conversations of two items apart', async () => {
    const model = conversationModel();

    const { summary } = await runConversationScenario({
      path,
      model,
      items: [{ input: conversation('Hello from Ada', 'Bye from Ada') }, { input: conversation('Hello from Bob') }],
    });

    expect(summary.succeededCount).toBe(2);
    const bobsTurn = promptsSent(model)
      .map(conversationSeen)
      .find(seen => seen.at(-1) === 'user: Hello from Bob');
    expect(bobsTurn).toEqual(['user: Hello from Bob']);
  });

  it('runs single-turn items of the same dataset as before', async () => {
    const { summary, results } = await runConversationScenario({
      path,
      model: conversationModel(),
      items: [{ input: conversation('Hello', 'Bye') }, { input: 'Just one question' }],
    });

    expect(summary.succeededCount).toBe(2);
    expect(results[1]!.output).toMatchObject({ text: 're: Just one question' });
    expect(results[1]!.output).not.toHaveProperty('turns');
  });

  // A message is not a conversation, whatever its other fields: it has a role.
  it('runs a message that happens to have a turns field as a single-turn item, and scores it', async () => {
    let scorerCalls = 0;
    const scorer = createScorer({ id: 'message-capture', description: 'Counts its runs' }).generateScore(() => {
      scorerCalls += 1;
      return 1;
    });

    const { results } = await runConversationScenario({
      path,
      model: conversationModel(),
      scorers: [scorer],
      items: [{ input: { role: 'user', content: 'Just one question', turns: 42 } }],
    });

    expect(results[0]!.error).toBeNull();
    expect(results[0]!.output).toMatchObject({ text: 're: Just one question' });
    expect(results[0]!.output).not.toHaveProperty('turns');
    expect(scorerCalls).toBe(1);
  });

  it('fails the item at the failing turn, keeps the turns that ran and stops the conversation', async () => {
    const model = conversationModel({ failOn: 'It is 4521' });

    const { summary, results } = await runConversationScenario({
      path,
      model,
      items: [{ input: conversation('I want to cancel my order', 'It is 4521', 'Thanks') }],
    });

    expect(summary).toMatchObject({ succeededCount: 0, failedCount: 1 });
    const [row] = results;
    expect(row!.error?.message).toMatch(/turn 2 of 3/i);
    expect(row!.error?.message).toContain('provider failed on "It is 4521"');
    // The reviewer still sees how the conversation went up to the failure, and the failed
    // turn keeps its error and its trace id, so its trace can be found.
    expect(turnsOf(row!.output)).toMatchObject([
      { input: 'I want to cancel my order', output: { text: 're: I want to cancel my order' } },
      {
        input: 'It is 4521',
        output: {
          traceId: expect.any(String),
          error: { message: expect.stringContaining('provider failed on "It is 4521"') },
        },
      },
    ]);
    expect(turnsOf(row!.output)[1]!.output).not.toHaveProperty('text');
    // Turn 3 never ran.
    expect(
      promptsSent(model)
        .map(conversationSeen)
        .some(seen => seen.at(-1) === 'user: Thanks'),
    ).toBe(false);
  });

  it('replays the whole conversation on a fresh thread when a failed turn is retried', async () => {
    const model = conversationModel({ failOn: 'It is 4521', failTimes: 1 });

    const { summary, results } = await runConversationScenario({
      path,
      model,
      maxRetries: 1,
      items: [{ input: conversation('I want to cancel my order', 'It is 4521') }],
    });

    expect(summary.succeededCount).toBe(1);
    expect(results[0]!.retryCount).toBe(1);
    expect(turnsOf(results[0]!.output)).toHaveLength(2);
    // The retry started over from turn 1; the failed attempt left no duplicate history behind.
    expect(conversationSeen(promptsSent(model).at(-1)!)).toEqual([
      'user: I want to cancel my order',
      'assistant: re: I want to cancel my order',
      'user: It is 4521',
    ]);
  });

  it('applies itemTimeout to the whole conversation, not to each turn', async () => {
    const model = conversationModel({ delayMs: 150 });

    const { summary, results } = await runConversationScenario({
      path,
      model,
      itemTimeout: 400,
      items: [{ input: conversation('one', 'two', 'three') }],
    });

    expect(summary.failedCount).toBe(1);
    expect(results[0]!.error?.message).toMatch(/timeout/i);
    // Each turn fits in the timeout on its own; only the conversation as a whole exceeds it.
    expect(promptsSent(model).length).toBeGreaterThanOrEqual(2);
    // The turns that finished keep their replies, and the turn the timeout interrupted is
    // last, with its trace id, so its trace is not lost.
    const turnsRun = turnsOf(results[0]!.output);
    expect(turnsRun.length).toBeGreaterThanOrEqual(2);
    for (const turn of turnsRun.slice(0, -1)) expect(turn.output.text).toBe(`re: ${turn.input}`);
    expect(turnsRun.at(-1)).toMatchObject({
      output: { traceId: expect.any(String), error: { message: expect.stringMatching(/did not finish/) } },
    });
  });

  it('keeps the turns that ran when the item times out while waiting to retry', async () => {
    // The first attempt fails fast at turn 2; the item times out during the backoff (1s at least).
    const { results } = await runConversationScenario({
      path,
      model: conversationModel({ failOn: 'Bye' }),
      maxRetries: 1,
      itemTimeout: 700,
      items: [{ input: conversation('Hello', 'Bye') }],
    });

    expect(results[0]!.error?.message).toMatch(/timeout/i);
    expect(results[0]!.retryCount).toBe(0);
    expect(results[0]!.output).toMatchObject({
      turns: [
        { input: 'Hello', output: { text: 're: Hello' } },
        { input: 'Bye', output: { traceId: expect.any(String), error: { message: expect.stringContaining('Bye') } } },
      ],
    });
  });

  it('deletes the trace of the turn that failed along with the experiment', async () => {
    const { mastra, storage, datasetId, experimentId, results } = await runConversationScenario({
      path,
      model: conversationModel({ failOn: 'Bye' }),
      items: [{ input: conversation('Hello', 'Bye') }],
    });
    const failedTurnTraceId = turnsOf(results[0]!.output)[1]?.output.traceId;
    expect(failedTurnTraceId).toEqual(expect.any(String));
    // Core has no tracer, so the trace the agent run would write under that id is seeded.
    const observability = (await storage.getStore('observability'))!;
    await observability.createSpan({ span: rootSpan(failedTurnTraceId!) });

    const dataset = await mastra.datasets.get({ id: datasetId });
    await dataset.deleteExperiment({ experimentId });

    expect(await observability.getTrace({ traceId: failedTurnTraceId! })).toBeNull();
  });

  it('accepts turns written as message objects, in the formats the agent reads', async () => {
    const model = conversationModel();

    const { results } = await runConversationScenario({
      path,
      model,
      items: [
        {
          input: {
            version: 1,
            turns: [
              { input: { role: 'user', content: 'Hello' } },
              { input: [{ id: 'm2', role: 'user', parts: [{ type: 'text', text: 'Bye' }] }] },
            ],
          },
        },
      ],
    });

    expect(results[0]!.error).toBeNull();
    expect(conversationSeen(promptsSent(model).at(-1)!)).toEqual(['user: Hello', 'assistant: re: Hello', 'user: Bye']);
  });

  it("consumes the item's tool mocks in order across the whole conversation", async () => {
    const liveLog: string[] = [];
    const model = scriptedModel([
      { toolCalls: [{ id: 'c1', toolName: 'findOrder', args: { customer: 'ada' } }] },
      { text: 'You have one open order.' },
      { toolCalls: [{ id: 'c2', toolName: 'findOrder', args: { customer: 'ada' } }] },
      { text: 'It is now cancelled.' },
    ]);

    const { results } = await runConversationScenario({
      path,
      model,
      tools: { findOrder: recordingTool('findOrder', liveLog) },
      items: [
        {
          input: conversation('What orders do I have?', 'Cancel it'),
          toolMocks: [
            { toolName: 'findOrder', args: { customer: 'ada' }, output: { status: 'open-order-marker' } },
            { toolName: 'findOrder', args: { customer: 'ada' }, output: { status: 'cancelled-order-marker' } },
          ],
        },
      ],
    });

    const [row] = results;
    expect(row!.error).toBeNull();
    expect(liveLog).toEqual([]);
    // Turn 2 got the second mock: the mocks are one queue for the conversation, not one per turn.
    expect(JSON.stringify(turnsOf(row!.output)[1]!.output.toolResults)).toContain('cancelled-order-marker');
    expect(row!.toolMockReport?.served).toHaveLength(2);
    expect(row!.toolMockReport?.unconsumed).toEqual([]);
  });

  // What a scorer receives for a conversation isn't settled yet, so scorers don't run on
  // multi-turn items rather than commit to a shape a later release would have to break.
  it("doesn't score multi-turn items yet, says so, and still records the run", async () => {
    let scorerCalls = 0;
    const scorer = createScorer({ id: 'conversation-capture', description: 'Counts its runs' }).generateScore(() => {
      scorerCalls += 1;
      return 1;
    });

    const { mastra, experimentId, summary, itemScores } = await runConversationScenario({
      path,
      model: conversationModel(),
      scorers: [scorer],
      items: [{ input: conversation('Hello', 'Bye') }, { input: 'Just one question' }],
    });

    expect(summary.succeededCount).toBe(2);
    // Only the single-turn item was scored, and only its score was persisted.
    expect(scorerCalls).toBe(1);
    const scoresStore = (await mastra.getStorage()!.getStore('scores'))!;
    const { scores } = await scoresStore.listScoresByRunId({
      runId: experimentId,
      pagination: { page: 0, perPage: 10 },
    });
    expect(scores).toHaveLength(1);
    // Paths that return scores tell the caller why the conversation has none.
    if (itemScores) {
      expect(itemScores[0]).toEqual([
        expect.objectContaining({
          scorerId: 'conversation-capture',
          score: null,
          error: expect.stringMatching(/multi-turn/),
        }),
      ]);
    }
  });

  /**
   * An invalid multi-turn item is a dataset authoring error: it fails on its own, the
   * agent is never called, and it is not retried (a retry would fail the same way).
   */
  it.each([
    ['has no version', { turns: [{ input: 'Hello' }] }, undefined],
    ['has a version this core does not support', { version: 2, turns: [{ input: 'Hello' }] }, undefined],
    ['has no turns', { version: 1, turns: [] }, undefined],
    ['has an empty turn', { version: 1, turns: [{ input: '' }] }, undefined],
    ['has a later turn that is not a message', { version: 1, turns: [{ input: 'Hello' }, { input: {} }] }, undefined],
    ['has a message without content', { version: 1, turns: [{ input: { role: 'user' } }] }, undefined],
    [
      "has a later message in a format the agent can't read",
      {
        version: 1,
        turns: [{ input: 'Hello' }, { input: { role: 'system', parts: [{ type: 'text', text: 'Be brief' }] } }],
      },
      undefined,
    ],
    ['has a list with a message without a role', { version: 1, turns: [{ input: [{ content: 'Hello' }] }] }, undefined],
    [
      'has a turn field the contract does not define',
      { version: 1, turns: [{ input: 'Hello', expected: 'Hi' }] },
      undefined,
    ],
    ['has a ground truth that is not a turns ground truth', conversation('Hello'), 'Says hi'],
    [
      'has a ground truth per turn that does not match the turns',
      conversation('Hello', 'Bye'),
      { version: 1, turns: ['Says hi'] },
    ],
  ])('rejects an item that %s without calling the agent', async (_case, input, groundTruth) => {
    const model = conversationModel();

    const { summary, results } = await runConversationScenario({
      path,
      model,
      maxRetries: 2,
      items: [{ input, groundTruth }],
    });

    expect(summary.failedCount).toBe(1);
    expect(results[0]!.error?.code).toBe(EXPERIMENT_TURNS_INVALID);
    expect(results[0]!.retryCount).toBe(0);
    expect(promptsSent(model)).toEqual([]);
  });

  it('names the supported version when an item uses another one', async () => {
    const { results } = await runConversationScenario({
      path,
      model: conversationModel(),
      items: [{ input: { version: 2, turns: [{ input: 'Hello' }] } }],
    });

    expect(results[0]!.error?.message).toMatch(/version 2/);
    expect(results[0]!.error?.message).toMatch(/supports version 1/);
  });

  it('requires the agent to have memory, which is how turns share the conversation', async () => {
    const model = conversationModel();

    const { results } = await runConversationScenario({
      path,
      model,
      memory: false,
      maxRetries: 2,
      items: [{ input: conversation('Hello', 'Bye') }],
    });

    expect(results[0]!.error?.code).toBe(EXPERIMENT_TURNS_REQUIRE_MEMORY);
    expect(results[0]!.retryCount).toBe(0);
    expect(promptsSent(model)).toEqual([]);
  });

  /**
   * An empty or null resource id in the request context opts the run out of the memory
   * thread the experiment would create. Without it each turn would run on its own, blind
   * to the turns before it, and the item would pass on replies to a conversation that
   * never happened.
   */
  it.each([
    ['an empty', ''],
    ['a null', null],
  ])(
    'refuses to replay a conversation when the request context opts out of memory with %s resource id',
    async (_case, resourceId) => {
      const model = conversationModel();

      const { results } = await runConversationScenario({
        path,
        model,
        maxRetries: 2,
        items: [{ input: conversation('Hello', 'Bye'), requestContext: { [MASTRA_RESOURCE_ID_KEY]: resourceId } }],
      });

      expect(results[0]!.error?.code).toBe(EXPERIMENT_TURNS_REQUIRE_MEMORY);
      expect(results[0]!.error?.message).toMatch(/resource id/i);
      expect(results[0]!.retryCount).toBe(0);
      expect(promptsSent(model)).toEqual([]);
    },
  );

  /**
   * A thread the request context names outlives the run: a retry, or the next item, would
   * replay its turns on a thread that already holds earlier ones, and see them.
   */
  it.each([
    ['with a resource id', 'user-1'],
    ['with an empty resource id', ''],
  ])('refuses to replay a conversation on a thread the request context names, %s', async (_case, resourceId) => {
    const model = conversationModel();

    const { results } = await runConversationScenario({
      path,
      model,
      maxRetries: 2,
      items: [
        {
          input: conversation('Hello', 'Bye'),
          requestContext: { [MASTRA_THREAD_ID_KEY]: 'shared-thread', [MASTRA_RESOURCE_ID_KEY]: resourceId },
        },
      ],
    });

    expect(results[0]!.error?.code).toBe(EXPERIMENT_TURNS_REQUIRE_MEMORY);
    expect(results[0]!.error?.message).toMatch(/thread/i);
    expect(results[0]!.retryCount).toBe(0);
    expect(promptsSent(model)).toEqual([]);
  });

  // The refusal depends only on the item and its request context, so it comes before anything
  // the agent resolves at run time: a failure there would be retried and hide the real cause.
  it('refuses a named thread before resolving the agent model', async () => {
    let modelResolutions = 0;

    const { results } = await runConversationScenario({
      path,
      model: conversationModel(),
      dynamicModel: () => {
        modelResolutions += 1;
        throw new Error('model registry unavailable');
      },
      maxRetries: 2,
      items: [
        {
          input: conversation('Hello', 'Bye'),
          requestContext: { [MASTRA_THREAD_ID_KEY]: 'shared-thread', [MASTRA_RESOURCE_ID_KEY]: 'user-1' },
        },
      ],
    });

    expect(results[0]!.error?.code).toBe(EXPERIMENT_TURNS_REQUIRE_MEMORY);
    expect(results[0]!.retryCount).toBe(0);
    expect(modelResolutions).toBe(0);
  });
});

describe('Experiment scenario: turns on a workflow target', () => {
  it('passes an input that happens to have turns to a workflow untouched', async () => {
    const received: unknown[] = [];
    const echo = createStep({
      id: 'echo',
      inputSchema: z.any(),
      outputSchema: z.any(),
      execute: async ({ inputData }) => {
        received.push(inputData);
        return inputData;
      },
    });
    const workflow = createWorkflow({ id: 'echo-workflow', inputSchema: z.any(), outputSchema: z.any() })
      .then(echo)
      .commit();
    const mastra = new Mastra({
      workflows: { 'echo-workflow': workflow },
      storage: new InMemoryStore(),
      logger: false,
    });
    const dataset = await mastra.datasets.create({ name: 'workflow inputs' });
    // Not a valid conversation (unknown `extra` key): only agent targets read the turns contract.
    const input = { version: 1, turns: [{ input: 'not a conversation' }], extra: true };
    await dataset.addItem({ input });

    const summary = await dataset.startExperiment({ targetType: 'workflow', targetId: 'echo-workflow', scorers: [] });

    expect(summary.succeededCount).toBe(1);
    expect(received).toEqual([input]);
  });
});

describe('Experiment scenario: deleting a multi-turn experiment', () => {
  // Each turn is its own agent run, so its own trace. The row's traceId is only the first
  // turn's; the other turns' trace ids live on the output. The result is ingested through the
  // public API so the test needs no tracer: what matters is what deletion reads back.
  it('deletes the trace of every turn, not only the first', async () => {
    const storage = new InMemoryStore();
    const mastra = new Mastra({ storage, logger: false });
    const dataset = await mastra.datasets.create({ name: 'conversations' });
    const item = await dataset.addItem({ input: conversation('Hello', 'Bye') });
    const { experimentId } = await dataset.createExperiment();
    await dataset.submitExperimentResult({
      experimentId,
      itemId: item.id,
      traceId: 'trace-turn-1',
      output: {
        version: 1,
        turns: [
          { input: 'Hello', output: { text: 're: Hello', traceId: 'trace-turn-1' } },
          { input: 'Bye', output: { text: 're: Bye', traceId: 'trace-turn-2' } },
        ],
      },
    });
    const observability = (await storage.getStore('observability'))!;
    for (const traceId of ['trace-turn-1', 'trace-turn-2']) await observability.createSpan({ span: rootSpan(traceId) });

    await dataset.deleteExperiment({ experimentId });

    expect(await observability.getTrace({ traceId: 'trace-turn-1' })).toBeNull();
    expect(await observability.getTrace({ traceId: 'trace-turn-2' })).toBeNull();
  });

  // A workflow's output is whatever its author returns, so a conversation-shaped output must
  // not let it name traces for deletion: only the runner writes an agent conversation.
  it("leaves alone the traces a workflow's conversation-shaped output names", async () => {
    const lookalike = createStep({
      id: 'lookalike',
      inputSchema: z.any(),
      outputSchema: z.any(),
      execute: async () => ({ version: 1, turns: [{ input: 'Hi', output: { traceId: 'unrelated-trace' } }] }),
    });
    const workflow = createWorkflow({ id: 'lookalike-workflow', inputSchema: z.any(), outputSchema: z.any() })
      .then(lookalike)
      .commit();
    const storage = new InMemoryStore();
    const mastra = new Mastra({ workflows: { 'lookalike-workflow': workflow }, storage, logger: false });
    const dataset = await mastra.datasets.create({ name: 'workflow outputs' });
    await dataset.addItem({ input: 'Hi' });
    const { experimentId, succeededCount } = await dataset.startExperiment({
      targetType: 'workflow',
      targetId: 'lookalike-workflow',
      scorers: [],
    });
    expect(succeededCount).toBe(1);
    const observability = (await storage.getStore('observability'))!;
    await observability.createSpan({ span: rootSpan('unrelated-trace') });

    await dataset.deleteExperiment({ experimentId });

    expect(await observability.getTrace({ traceId: 'unrelated-trace' })).not.toBeNull();
  });
});

function rootSpan(traceId: string) {
  return {
    traceId,
    spanId: `${traceId}-root`,
    parentSpanId: null,
    name: 'agent run',
    spanType: 'agent_run',
    isEvent: false,
    attributes: {},
    metadata: {},
    input: null,
    output: null,
    error: null,
    startedAt: new Date(),
    endedAt: new Date(),
  } as any;
}
