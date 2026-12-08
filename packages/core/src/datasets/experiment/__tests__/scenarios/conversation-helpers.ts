import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { Agent } from '../../../../agent';
import type { MastraScorer } from '../../../../evals/base';
import { EventEmitterPubSub } from '../../../../events/event-emitter';
import { Mastra } from '../../../../mastra';
import { MockMemory } from '../../../../memory/mock';
import { InMemoryStore } from '../../../../storage';
import type { ExperimentResult } from '../../../../storage/types';
import type { createTool } from '../../../../tools';
import type { ItemToolMock } from '../../tool-mocks';
import type { ScorerResult } from '../../types';

/**
 * Every way an experiment item can run. A multi-turn item must behave the same on each:
 * - `runExperiment`: Mastra owns the loop, in process.
 * - `runExperimentItem`: the caller owns the loop and asks Mastra to run each item.
 * - `durable`: the item runs as a step of the evented experiment workflow.
 */
export const CONVERSATION_PATHS = ['runExperiment', 'runExperimentItem', 'durable'] as const;
export type ConversationPath = (typeof CONVERSATION_PATHS)[number];

type PromptMessage = { role: string; content: unknown };

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part): part is { type: 'text'; text: string } => part?.type === 'text')
    .map(part => part.text)
    .join('');
}

function lastUserText(prompt: PromptMessage[]): string {
  const lastUser = [...prompt].reverse().find(message => message.role === 'user');
  return lastUser ? textOf(lastUser.content) : '';
}

/**
 * The conversation a model call received, as `role: text` lines (user and assistant only),
 * so a scenario can assert what history the model saw on each turn.
 */
export function conversationSeen(prompt: PromptMessage[]): string[] {
  return prompt
    .filter(message => message.role === 'user' || message.role === 'assistant')
    .map(message => `${message.role}: ${textOf(message.content)}`)
    .filter(line => !line.endsWith(': '));
}

/** Every prompt a mock model received, in call order, whichever path the agent used. */
export function promptsSent(model: MockLanguageModelV2): PromptMessage[][] {
  return [...model.doGenerateCalls, ...model.doStreamCalls].map(call => call.prompt as PromptMessage[]);
}

export interface ConversationModelOptions {
  /** Fail the model call whose last user message is this text. */
  failOn?: string;
  /** How many times `failOn` fails before it answers (default: always). */
  failTimes?: number;
  /** Delay before each answer, to exercise timeouts. */
  delayMs?: number;
}

/**
 * A model that answers every call with `re: <last user message>`. Answers depend only
 * on what the model is sent, so scenarios stay deterministic whatever the item order.
 * This is the only fake: the agent, memory, storage and experiment runner are real.
 */
export function conversationModel(opts: ConversationModelOptions = {}): MockLanguageModelV2 {
  let failures = 0;
  const answer = async (prompt: PromptMessage[]) => {
    const last = lastUserText(prompt);
    if (opts.failOn !== undefined && last === opts.failOn && failures < (opts.failTimes ?? Infinity)) {
      failures += 1;
      throw new Error(`provider failed on "${last}"`);
    }
    if (opts.delayMs) await new Promise(resolve => setTimeout(resolve, opts.delayMs));
    return `re: ${last}`;
  };
  const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

  return new MockLanguageModelV2({
    doGenerate: async ({ prompt }) => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      finishReason: 'stop',
      usage,
      content: [{ type: 'text', text: await answer(prompt as PromptMessage[]) }],
      warnings: [],
    }),
    doStream: async ({ prompt }) => {
      const text = await answer(prompt as PromptMessage[]);
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'response-metadata', id: 'r', modelId: 'mock-model-id', timestamp: new Date(0) },
          { type: 'text-start', id: 't' },
          { type: 'text-delta', id: 't', delta: text },
          { type: 'text-end', id: 't' },
          { type: 'finish', finishReason: 'stop', usage },
        ]),
      };
    },
  });
}

export interface ConversationItem {
  input: unknown;
  groundTruth?: unknown;
  toolMocks?: ItemToolMock[];
  /** The item's stored request context, merged over the caller's when it runs. */
  requestContext?: Record<string, unknown>;
}

export interface ConversationScenarioOptions {
  path: ConversationPath;
  model: MockLanguageModelV2;
  /** Resolve the agent's model on each call instead, as a dynamic model does (default: `model`). */
  dynamicModel?: () => MockLanguageModelV2;
  items: ConversationItem[];
  /** Give the agent memory (default: true). Turns share history through the memory thread. */
  memory?: boolean;
  tools?: Record<string, ReturnType<typeof createTool>>;
  /** Scorers registered on Mastra and selected by id, so every path can use them. */
  scorers?: MastraScorer<any, any, any, any>[];
  maxRetries?: number;
  itemTimeout?: number;
}

export interface ConversationScenarioResult {
  mastra: Mastra;
  storage: InMemoryStore;
  datasetId: string;
  experimentId: string;
  summary: { status: string; succeededCount: number; failedCount: number };
  /** The persisted result rows, in the order the items were given. */
  results: ExperimentResult[];
  /** Each item's scorer results, in item order, on the paths that return them (not `durable`). */
  itemScores?: ScorerResult[][];
}

const running: Mastra[] = [];

/** Stop the workers of durable scenarios. Call from `afterEach`. */
export async function stopConversationScenarios() {
  const mastras = running.splice(0);
  await Promise.all(mastras.map(mastra => mastra.stopWorkers()));
  for (const mastra of mastras) mastra.__unregisterHooks();
}

let counter = 0;

/**
 * Run dataset items through a REAL experiment path against a REAL agent (with real
 * memory over real in-memory storage) whose only fake is the model. Items are persisted
 * first, so every path reads them back from storage the way Studio runs do.
 */
export async function runConversationScenario(opts: ConversationScenarioOptions): Promise<ConversationScenarioResult> {
  const agentId = `conversation-agent-${++counter}`;
  const storage = new InMemoryStore();
  const agent = new Agent({
    id: agentId,
    name: 'Conversation Agent',
    instructions: 'You are a support agent driven by a scripted model.',
    model: opts.dynamicModel ?? opts.model,
    tools: opts.tools ?? {},
    ...(opts.memory === false ? {} : { memory: new MockMemory({ storage }) }),
  });
  const scorers = opts.scorers ?? [];
  const mastra = new Mastra({
    agents: { [agentId]: agent },
    scorers: Object.fromEntries(scorers.map(scorer => [scorer.id, scorer])),
    storage,
    logger: false,
    ...(opts.path === 'durable' ? { pubsub: new EventEmitterPubSub() } : {}),
  });
  if (opts.path === 'durable') {
    await mastra.startWorkers();
    running.push(mastra);
  }

  const dataset = await mastra.datasets.create({ name: `conversations-${counter}` });
  const added = [];
  for (const item of opts.items) added.push(await dataset.addItem(item));

  const scorerIds = scorers.map(scorer => scorer.id);
  const runOptions = { maxRetries: opts.maxRetries ?? 0, itemTimeout: opts.itemTimeout };
  let experimentId: string;
  let itemScores: ScorerResult[][] | undefined;

  if (opts.path === 'runExperiment') {
    const summary = await dataset.startExperiment({
      targetType: 'agent',
      targetId: agentId,
      scorers: scorerIds,
      maxConcurrency: 1,
      ...runOptions,
    });
    experimentId = summary.experimentId;
    const scoresByItem = new Map(summary.results.map(result => [result.itemId, result.scores]));
    itemScores = added.map(item => scoresByItem.get(item.id) ?? []);
  } else if (opts.path === 'runExperimentItem') {
    ({ experimentId } = await dataset.createExperiment({ targetType: 'agent', targetId: agentId, scorers: scorerIds }));
    itemScores = [];
    for (const item of added) {
      const { scores } = await dataset.runExperimentItem({ experimentId, itemId: item.id, ...runOptions });
      itemScores.push(scores);
    }
    await dataset.finalizeExperiment({ experimentId });
  } else {
    ({ experimentId } = await dataset.startExperimentAsync({
      targetType: 'agent',
      targetId: agentId,
      scorers: scorerIds,
      maxConcurrency: 1,
      durable: true,
      ...runOptions,
    }));
    await waitForExperiment(storage, experimentId);
  }

  const experiments = (await storage.getStore('experiments'))!;
  const experiment = (await experiments.getExperimentById({ id: experimentId }))!;
  const { results } = await experiments.listExperimentResults({ experimentId, pagination: { page: 0, perPage: 100 } });
  const byItem = new Map(results.map(result => [result.itemId, result]));

  return {
    mastra,
    storage,
    datasetId: dataset.id,
    experimentId,
    summary: {
      status: experiment.status,
      succeededCount: experiment.succeededCount,
      failedCount: experiment.failedCount,
    },
    results: added.map(item => byItem.get(item.id)!),
    itemScores,
  };
}

async function waitForExperiment(storage: InMemoryStore, experimentId: string, timeoutMs = 10_000) {
  const experiments = (await storage.getStore('experiments'))!;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const experiment = await experiments.getExperimentById({ id: experimentId });
    if (experiment?.status === 'completed' || experiment?.status === 'failed') return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`experiment ${experimentId} did not finish within ${timeoutMs}ms`);
}
