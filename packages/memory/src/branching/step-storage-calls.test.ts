import { createOpenAI } from '@ai-sdk/openai-v5';
import { LLMock } from '@copilotkit/aimock';
import { Agent } from '@mastra/core/agent';
import { createDurableAgent, createEventedAgent } from '@mastra/core/agent/durable';
import { EventEmitterPubSub } from '@mastra/core/events';
import { Mastra } from '@mastra/core/mastra';
import { getThreadOMMetadata, MASTRA_THREAD_BRANCH_STATE_METADATA_KEY } from '@mastra/core/memory';
import { InMemoryStore, MemoryStorage } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { Memory } from '../index';

let mock: LLMock;

beforeAll(async () => {
  mock = new LLMock({ port: 0 });
  await mock.start();
});

afterEach(() => {
  mock.clearFixtures();
  mock.clearRequests();
  mock.resetMatchCounts();
});

afterAll(async () => {
  await mock.stop();
});

const resourceId = 'step-calls-resource';
const TOOL_STEPS = 4;
type Engine = 'normal' | 'durable' | 'evented';
const ENGINES: Engine[] = ['normal', 'durable', 'evented'];

// Abstract members have no prototype entry to discover.
const ABSTRACT_METHODS = [
  'getThreadById',
  'saveThread',
  'updateThread',
  'deleteThread',
  'listThreads',
  'listMessages',
  'listMessagesById',
  'saveMessages',
  'updateMessages',
];

/**
 * `listThreads` as branching uses it: `listThreads` asks whether a thread has any branch (one row),
 * `listThreads(ready)` whether it has a ready one, and `[all]` lists every branch, as the branch path does
 * for its lock keys and branch points.
 */
function branchListingLabel(input: { filter?: { metadata?: Record<string, unknown> }; perPage?: number | false }) {
  const state = input?.filter?.metadata?.[MASTRA_THREAD_BRANCH_STATE_METADATA_KEY];
  return `listThreads${state ? `(${state})` : ''}${input?.perPage === false ? '[all]' : ''}`;
}

/** One storage call, and the batch it went out in: calls started while another is in flight share one. */
type StorageCall = { name: string; batch: number };

/** Wraps every public method of a real store with a pass-through that records the call and its batch. */
function recordStorageCalls(store: MemoryStorage, log: StorageCall[]) {
  let inFlight = 0;
  let batch = 0;
  const names = new Set([...Object.getOwnPropertyNames(MemoryStorage.prototype), ...ABSTRACT_METHODS]);
  for (const name of names) {
    // Protected helpers run inside other calls; the evented engine polls its signal queue between steps.
    if (name === 'constructor' || /^(parse|validate|sort)|Signal/.test(name)) continue;
    const method = (store as any)[name];
    if (typeof method !== 'function') continue;
    (store as any)[name] = (...args: any[]) => {
      if (inFlight === 0) batch += 1;
      log.push({ name: name === 'listThreads' ? branchListingLabel(args[0]) : name, batch });
      inFlight += 1;
      const result = method.apply(store, args);
      if (result && typeof result.then === 'function') {
        return result.finally(() => {
          inFlight -= 1;
        });
      }
      inFlight -= 1;
      return result;
    };
  }
}

/** How many times each method was called, how many went out one after another, and which went out together. */
function summarize(calls: StorageCall[]) {
  const counts: Record<string, number> = {};
  const batches = new Map<number, string[]>();
  for (const call of calls) {
    counts[call.name] = (counts[call.name] ?? 0) + 1;
    batches.set(call.batch, [...(batches.get(call.batch) ?? []), call.name]);
  }
  return {
    total: calls.length,
    counts,
    inSequence: batches.size,
    together: [...batches.values()].filter(batch => batch.length > 1).map(batch => batch.sort()),
  };
}

const STEP_BATCHES = [
  ['getThreadById', 'getThreadById', 'setPendingMessageTokens'], // thread creation check, hints and progress
  ['getThreadById', 'listMessagesById', 'listThreads'], // branch checks under the save lock
];

type Fixtures = { lookups?: number; suspendFirst?: boolean; resultChars?: number };

function scriptModel({ lookups = TOOL_STEPS, suspendFirst = false }: Fixtures) {
  let calls = 0;
  if (suspendFirst) {
    mock.on(
      { endpoint: 'chat', model: 'actor', predicate: req => !JSON.stringify(req.messages).includes('call_ask') },
      { toolCalls: [{ id: 'call_ask', name: 'ask', arguments: JSON.stringify({ question: 'Go on?' }) }] },
    );
  }
  mock.on({ endpoint: 'chat', model: 'actor', predicate: () => calls < lookups }, () => {
    calls += 1;
    return { toolCalls: [{ id: `call_${calls}`, name: 'lookup', arguments: { n: calls } }] };
  });
  mock.on({ endpoint: 'chat', model: 'actor' }, { content: 'done' });
  // Each observation names its own current task, which activation copies onto the thread.
  let observations = 0;
  mock.on({ endpoint: 'chat', model: 'observer' }, () => {
    observations += 1;
    return {
      content: `<observations>\n* The user asked for lookups.\n</observations>\n<current-task>\nLookup task ${observations}\n</current-task>`,
    };
  });
}

/**
 * One process's agent: a real `Agent`, `Memory` and Observational Memory on the shared store, with thread
 * scope, buffering and observations already stored, as Mastra Code's Factory threads have. The model's
 * requests mark the step boundaries in `steps`.
 */
function createInstance(
  storage: InMemoryStore,
  engine: Engine,
  onModelRequest: () => void | Promise<void>,
  { messageTokens = 500_000, resultChars = 0 }: { messageTokens?: number; resultChars?: number } = {},
) {
  const markStep: typeof fetch = async (input, init) => {
    await onModelRequest();
    return fetch(input, init);
  };
  const memory = new Memory({
    storage,
    options: {
      generateTitle: false,
      observationalMemory: {
        enabled: true,
        scope: 'thread',
        retrieval: true,
        observation: {
          model: createOpenAI({ apiKey: 'test', baseURL: `${mock.url}/v1` }).chat('observer'),
          messageTokens,
          bufferTokens: 1 / 5,
        },
        reflection: { observationTokens: 600_000 },
      },
    },
  });
  const agent = new Agent({
    id: 'step-calls-agent',
    name: 'step-calls-agent',
    instructions: 'Look things up.',
    model: createOpenAI({ apiKey: 'test', baseURL: `${mock.url}/v1`, fetch: markStep }).chat('actor'),
    tools: {
      lookup: createTool({
        id: 'lookup',
        description: 'Look up a value.',
        inputSchema: z.object({ n: z.number() }),
        execute: async ({ n }) => ({ value: n, detail: 'x'.repeat(resultChars) }),
      }),
      ask: createTool({
        id: 'ask',
        description: 'Ask the user.',
        inputSchema: z.object({ question: z.string() }),
        suspendSchema: z.object({ question: z.string() }),
        resumeSchema: z.object({ answer: z.string() }),
        execute: async ({ question }, context) => context?.agent?.resumeData ?? context?.agent?.suspend({ question }),
      }),
    },
    memory,
  });
  const runningAgent =
    engine === 'normal'
      ? agent
      : engine === 'evented'
        ? createEventedAgent({ agent, pubsub: new EventEmitterPubSub() })
        : createDurableAgent({ agent });
  const mastra = new Mastra({ agents: { agent: runningAgent }, storage, logger: false });
  return { memory, runningAgent: runningAgent as Agent, mastra };
}

type ThreadKind = 'no branches' | 'a branch' | 'a parent of a branch';

/** A thread with one earlier message and stored observations; a branch of it, or a parent of one, on request. */
async function seedThread(memory: Memory, storage: InMemoryStore, engine: Engine, kind: ThreadKind) {
  const rootId = `root-${engine}-${kind.replaceAll(' ', '-')}`;
  await memory.createThread({ threadId: rootId, resourceId });
  await memory.saveMessages({
    messages: [
      {
        id: `${rootId}-earlier`,
        threadId: rootId,
        resourceId,
        role: 'user',
        type: 'text',
        createdAt: new Date(Date.now() - 60_000),
        content: { format: 2, parts: [{ type: 'text', text: 'earlier' }] },
      },
    ],
  });
  let threadId = rootId;
  if (kind !== 'no branches') {
    const branch = await memory.branchThread({ threadId: rootId, branchPointMessageId: `${rootId}-earlier` });
    if (kind === 'a branch') threadId = branch.thread.id;
  }
  const store = (await storage.getStore('memory'))!;
  const record = await store.initializeObservationalMemory({ threadId, resourceId, scope: 'thread', config: {} });
  Object.assign(record, {
    activeObservations: 'The user asks for lookups.',
    lastObservedAt: new Date(Date.now() - 30_000),
  });
  return { threadId, store };
}

async function drain(stream: { fullStream: AsyncIterable<{ type: string }> }, until?: string) {
  for await (const chunk of stream.fullStream) {
    if (chunk.type === until) break;
  }
}

/**
 * Runs a 4-step tool loop and returns the storage calls between consecutive model requests. The calls
 * before request N+1 are step N's preparation, the `memory: recall` span, including the save of step
 * N-1's output.
 */
async function warmSteps(engine: Engine, kind: ThreadKind) {
  scriptModel({});
  const storage = new InMemoryStore();
  const log: StorageCall[] = [];
  const steps: StorageCall[][] = [];
  const instance = createInstance(storage, engine, () => steps.push(log.splice(0)));
  const { threadId, store } = await seedThread(instance.memory, storage, engine, kind);
  recordStorageCalls(store, log);
  try {
    await drain(
      await instance.runningAgent.stream('Look up four values.', {
        memory: { thread: threadId, resource: resourceId },
        maxSteps: TOOL_STEPS + 2,
      }),
    );
  } finally {
    await instance.mastra.stopWorkers();
  }

  const { messages } = await store.listMessages({ threadId, perPage: false });
  const results = messages
    .flatMap(message => message.content.parts)
    .filter(part => part.type === 'tool-invocation' && part.toolInvocation.state === 'result');
  // steps[0] precedes the first request; steps[1] is step 1, whose save also carries the user message.
  return { steady: steps.slice(2, TOOL_STEPS + 1).map(summarize), savedToolResults: results.length };
}

/**
 * Suspends a run on one instance and resumes it on a second `Memory` and `Mastra` sharing the store, which
 * has never seen the run, as a worker that picks up a step or an approval does. Its first step begins a new
 * observational memory turn. Returns that step's turn start and preparation, from its first read of the
 * observational memory record to the next model request, and the step after it.
 */
async function stepsOnAnotherInstance(engine: Engine) {
  scriptModel({ lookups: 2, suspendFirst: true });
  const storage = new InMemoryStore();
  const log: StorageCall[] = [];
  const steps: StorageCall[][] = [];
  const onModelRequest = () => steps.push(log.splice(0));
  const first = createInstance(storage, engine, onModelRequest);
  const { threadId, store } = await seedThread(first.memory, storage, engine, 'no branches');
  const memoryOptions = { thread: threadId, resource: resourceId };
  let second: ReturnType<typeof createInstance> | undefined;
  try {
    const started = await first.runningAgent.stream('Ask, then look up two values.', {
      memory: memoryOptions,
      maxSteps: 6,
    });
    await drain(started, 'tool-call-suspended');
    const runId = await started.runId;
    await first.mastra.stopWorkers();

    second = createInstance(storage, engine, onModelRequest);
    recordStorageCalls(store, log);
    steps.length = 0;
    await drain(
      await second.runningAgent.resumeStream(
        { answer: 'yes' },
        { runId, toolCallId: 'call_ask', memory: memoryOptions, maxSteps: 6 },
      ),
    );
  } finally {
    await second?.mastra.stopWorkers();
    await first.mastra.stopWorkers();
  }
  const [resumed, next] = steps;
  const turnStart = resumed!.findIndex(call => call.name === 'getObservationalMemory');
  return { coldStep: summarize(resumed!.slice(turnStart)), nextStep: summarize(next!) };
}

describe('storage calls of one model step after the first', () => {
  for (const engine of ENGINES) {
    describe(engine, () => {
      // Before, the save also re-read the thread and the stored rows under its lock and listed the thread's
      // ready branches there, and the step read the thread row twice: 11 calls, all in sequence. Now the
      // thread, its branches and the stored rows are read together under the save's lock. This is a step
      // with no observational memory work (no buffering, activation or observation): the floor, not a
      // typical Mastra Code step.
      it('a thread with no branches reads the thread, its branches and the stored rows once, together', async () => {
        const { steady, savedToolResults } = await warmSteps(engine, 'no branches');

        expect(steady).toHaveLength(TOOL_STEPS - 1);
        for (const step of steady) {
          expect(step).toEqual({
            total: 7,
            counts: {
              getThreadById: 3, // create-if-missing check, the save's check, the context hints and cursor
              listThreads: 1, // the thread's branches
              listMessagesById: 1,
              saveMessages: 1,
              setPendingMessageTokens: 1,
            },
            inSequence: 3,
            together: STEP_BATCHES,
          });
        }
        expect(savedToolResults).toBe(TOOL_STEPS);
      });

      // Before: 14 calls, all in sequence.
      it('a branch still resolves its lineage and checks its branch points before saving', async () => {
        const { steady, savedToolResults } = await warmSteps(engine, 'a branch');

        expect(steady).toHaveLength(TOOL_STEPS - 1);
        for (const step of steady) {
          expect(step).toEqual({
            total: 14,
            counts: {
              getThreadById: 6,
              listThreads: 1, // its own branches, in the first batch
              'listThreads[all]': 2, // the branches of each thread in the lineage, for the lock keys
              'listThreads(ready)[all]': 1, // its branch points, under the lineage locks
              listMessagesById: 2, // in the first batch and again under the lineage locks
              saveMessages: 1,
              setPendingMessageTokens: 1,
            },
            inSequence: 10,
            together: STEP_BATCHES,
          });
        }
        expect(savedToolResults).toBe(TOOL_STEPS);
      });

      // Before: 13 calls, all in sequence.
      it('a parent of a branch still checks the branch points it must not rewrite before saving', async () => {
        const { steady, savedToolResults } = await warmSteps(engine, 'a parent of a branch');

        expect(steady).toHaveLength(TOOL_STEPS - 1);
        for (const step of steady) {
          expect(step).toEqual({
            total: 12,
            counts: {
              getThreadById: 5,
              listThreads: 1,
              'listThreads[all]': 1,
              'listThreads(ready)[all]': 1,
              listMessagesById: 2,
              saveMessages: 1,
              setPendingMessageTokens: 1,
            },
            inSequence: 8,
            together: STEP_BATCHES,
          });
        }
        expect(savedToolResults).toBe(TOOL_STEPS);
      });
    });
  }
});

// A step on a worker that has not run the earlier steps, and every resume of a suspended or approval-gated
// tool, begins a new observational memory turn: the turn start reads the record once, loads unobserved
// history and looks up the thread's branch participation (`getThreadById` and `listThreads` of its ready
// branches) before the step's own save. The history load reuses the record the turn start read. Before: the
// record was read again to load the context and again to load the history (15 calls on durable and evented,
// 14 on the default engine), and earlier still 4 calls more. The turn start's branch lookup is unchanged: it
// decides how a parent of a branch loads its history.
describe('storage calls of a step on an instance that has never seen the run', () => {
  for (const engine of ENGINES) {
    const recordReads = 1;
    it(`${engine}: the turn start and the step make ${recordReads + 12} calls, and the step after it 7`, async () => {
      const { coldStep, nextStep } = await stepsOnAnotherInstance(engine);

      expect(coldStep).toEqual({
        total: recordReads + 12,
        counts: {
          getObservationalMemory: recordReads,
          getThreadById: 5, // context hints, branch participation, then the step's three
          'listThreads(ready)': 1, // branch participation at the turn start
          listMessages: 2, // unobserved history, then the resumed messages as stored
          listThreads: 1,
          listMessagesById: 1,
          saveMessages: 1,
          setPendingMessageTokens: 1,
        },
        inSequence: recordReads + 8,
        together: STEP_BATCHES,
      });
      expect(nextStep).toMatchObject({ total: 7, inSequence: 3, together: STEP_BATCHES });
    });
  }
});

/**
 * A run whose steps buffer observations in the background and activate them, with each observation naming
 * its own current task. Records the storage calls, and the current task the thread holds as each model
 * request goes out.
 */
async function runWithBuffering() {
  scriptModel({});
  const storage = new InMemoryStore();
  const log: StorageCall[] = [];
  let readThread: MemoryStorage['getThreadById'] | undefined;
  let threadId = '';
  const tasksAtRequest: (string | undefined)[] = [];
  const instance = createInstance(
    storage,
    'normal',
    async () => {
      const thread = await readThread?.({ threadId });
      tasksAtRequest.push(getThreadOMMetadata(thread?.metadata)?.currentTask);
    },
    { messageTokens: 2_000, resultChars: 3_000 },
  );
  const seeded = await seedThread(instance.memory, storage, 'normal', 'no branches');
  threadId = seeded.threadId;
  const store = seeded.store;
  readThread = store.getThreadById.bind(store);
  recordStorageCalls(store, log);
  try {
    await drain(
      await instance.runningAgent.stream('Look up four values.', {
        memory: { thread: threadId, resource: resourceId },
        maxSteps: TOOL_STEPS + 2,
      }),
    );
    await instance.memory.settled();
  } finally {
    await instance.mastra.stopWorkers();
  }
  const requestsTo = (model: string) =>
    mock.getRequests().filter(entry => (entry.body as { model?: string })?.model === model);
  return {
    counts: summarize(log).counts,
    observerRequests: requestsTo('observer').length,
    actorRequests: requestsTo('actor').map(entry => entry.body as { messages: { role: string }[] }),
    tasksAtRequest,
  };
}

describe('a run that buffers and activates observations during its steps', () => {
  let run: ReturnType<typeof runWithBuffering> | undefined;
  const buffered = () => (run ??= runWithBuffering());

  // Buffering writes save messages too (sealed buffered messages, observation markers). Every save still
  // checks the thread once, together with the stored rows, and none takes the branch path's reads.
  it('makes one branch check per save and none of the branch path reads', async () => {
    const { counts, observerRequests } = await buffered();

    expect(observerRequests).toBeGreaterThan(0);
    expect(counts['saveMessages']).toBeGreaterThan(TOOL_STEPS);
    expect(counts['listThreads']).toBe(counts['saveMessages']);
    expect(Object.keys(counts).filter(name => name.endsWith('[all]'))).toEqual([]);
  });

  // A step that activates buffered observations writes their current task onto the thread. The step reads the
  // thread once for the continuation hints and the fallback cursor, so that read must come after its save and
  // activation: the model gets the task the thread holds when the step's request goes out.
  it('sends the model the current task its own step activated', async () => {
    const { actorRequests, tasksAtRequest } = await buffered();

    expect(actorRequests).toHaveLength(tasksAtRequest.length);
    const activatingStep = tasksAtRequest.findIndex((task, index) => task && task !== tasksAtRequest[index - 1]);
    expect(activatingStep).toBeGreaterThan(0);
    for (const [index, task] of tasksAtRequest.entries()) {
      if (!task) continue;
      const system = JSON.stringify(actorRequests[index]!.messages.filter(message => message.role === 'system'));
      expect(system, `request ${index}`).toContain(task);
    }
  });
});
