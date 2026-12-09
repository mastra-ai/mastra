import { createOpenAI } from '@ai-sdk/openai-v5';
import { LLMock } from '@copilotkit/aimock';
import { Agent } from '@mastra/core/agent';
import { createDurableAgent, createEventedAgent } from '@mastra/core/agent/durable';
import { EventEmitterPubSub } from '@mastra/core/events';
import { Mastra } from '@mastra/core/mastra';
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

/** Wraps every public method of a real store with a pass-through that logs its name. */
function logStorageCalls(store: MemoryStorage, log: string[]) {
  const names = new Set([...Object.getOwnPropertyNames(MemoryStorage.prototype), ...ABSTRACT_METHODS]);
  for (const name of names) {
    // Protected helpers run inside other calls; the evented engine polls its signal queue between steps.
    if (name === 'constructor' || /^(parse|validate|sort)|Signal/.test(name)) continue;
    const method = (store as any)[name];
    if (typeof method !== 'function') continue;
    (store as any)[name] = (...args: unknown[]) => {
      log.push(name);
      return method.apply(store, args);
    };
  }
}

type ThreadKind = 'no branches' | 'a branch' | 'a parent of a branch';

/**
 * Runs a tool loop the way Mastra Code configures memory (thread-scoped Observational Memory with
 * buffering and stored observations) and returns the storage calls made between consecutive model
 * requests. The calls before request N+1 are step N's preparation, the `memory: recall` span,
 * including the save of step N-1's output.
 */
async function storageCallsPerStep(engine: 'normal' | 'durable' | 'evented', kind: ThreadKind) {
  let toolCalls = 0;
  mock.on({ endpoint: 'chat', predicate: () => toolCalls < TOOL_STEPS }, () => {
    toolCalls += 1;
    return { toolCalls: [{ id: `call_${toolCalls}`, name: 'lookup', arguments: { n: toolCalls } }] };
  });
  mock.on({ endpoint: 'chat' }, { content: 'done' });

  const log: string[] = [];
  const steps: string[][] = [];
  const markStep: typeof fetch = async (input, init) => {
    steps.push(log.splice(0));
    return fetch(input, init);
  };
  const storage = new InMemoryStore();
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
          messageTokens: 500_000,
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
        execute: async ({ n }) => ({ value: n }),
      }),
    },
    memory,
  });
  const pubsub = new EventEmitterPubSub();
  const runningAgent =
    engine === 'normal'
      ? agent
      : engine === 'evented'
        ? createEventedAgent({ agent, pubsub })
        : createDurableAgent({ agent });
  const mastra = new Mastra({
    agents: { agent: runningAgent },
    storage,
    logger: false,
    ...(engine === 'evented' ? { pubsub } : {}),
  });

  const store = (await storage.getStore('memory'))!;
  const rootId = `root-${engine}`;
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
  const record = await store.initializeObservationalMemory({ threadId, resourceId, scope: 'thread', config: {} });
  // Stored observations, as in a Mastra Code thread past its first observation.
  Object.assign(record, {
    activeObservations: 'The user asks for lookups.',
    lastObservedAt: new Date(Date.now() - 30_000),
  });

  logStorageCalls(store, log);
  try {
    const stream = await runningAgent.stream('Look up four values.', {
      memory: { thread: threadId, resource: resourceId },
      maxSteps: TOOL_STEPS + 2,
    });
    for await (const _chunk of stream.fullStream) {
      // drain
    }
  } finally {
    await mastra.stopWorkers();
  }

  const { messages } = await store.listMessages({ threadId, perPage: false });
  const results = messages
    .flatMap(message => message.content.parts)
    .filter(part => part.type === 'tool-invocation' && part.toolInvocation.state === 'result');
  // steps[0] precedes the first request; steps[1] is step 1, whose save also carries the user message.
  return { steady: steps.slice(2, TOOL_STEPS + 1), savedToolResults: results.length };
}

describe('storage calls of one model step after the first', () => {
  for (const engine of ['normal', 'durable', 'evented'] as const) {
    describe(engine, () => {
      // Before, the save also re-read the thread and the stored rows under its lock and listed the thread's
      // ready branches there, and the step read the thread row twice: 11 calls, all in sequence. Now the
      // thread, its branches and the stored rows are read together under the save's lock.
      it('a thread with no branches reads the thread, its branches and the stored rows once', async () => {
        const { steady, savedToolResults } = await storageCallsPerStep(engine, 'no branches');

        expect(steady).toHaveLength(TOOL_STEPS - 1);
        for (const calls of steady) {
          expect(calls).toEqual([
            'getThreadById', // whether the save must create the thread
            'getThreadById', // under the save's lock, sent together with the next two
            'listThreads', //   the thread's branches
            'listMessagesById', // the stored rows being replaced
            'saveMessages',
            'getThreadById', // continuation hints and the observation cursor
            'setPendingMessageTokens',
          ]);
        }
        expect(savedToolResults).toBe(TOOL_STEPS);
      });

      // Before: 14 calls. A branch thread now also gets its own branches listed in the first read, and its
      // thread row is read once less for the context.
      it('a branch still resolves its lineage and branch point before saving', async () => {
        const { steady, savedToolResults } = await storageCallsPerStep(engine, 'a branch');

        expect(steady).toHaveLength(TOOL_STEPS - 1);
        for (const calls of steady) {
          expect(calls).toEqual([
            'getThreadById',
            'getThreadById',
            'listThreads',
            'listMessagesById',
            // lock keys over the lineage: the branch, its parent, and the branches of each
            'getThreadById',
            'getThreadById',
            'listThreads',
            'listThreads',
            // under the lineage's locks
            'getThreadById',
            'listThreads',
            'listMessagesById',
            'saveMessages',
            'getThreadById',
            'setPendingMessageTokens',
          ]);
        }
        expect(savedToolResults).toBe(TOOL_STEPS);
      });

      // Before: 13 calls.
      it('a parent of a branch still checks the branch points it must not rewrite before saving', async () => {
        const { steady, savedToolResults } = await storageCallsPerStep(engine, 'a parent of a branch');

        expect(steady).toHaveLength(TOOL_STEPS - 1);
        for (const calls of steady) {
          expect(calls).toEqual([
            'getThreadById',
            'getThreadById',
            'listThreads',
            'listMessagesById',
            'getThreadById',
            'listThreads',
            'getThreadById',
            'listThreads', // ready branches and their branch points
            'listMessagesById',
            'saveMessages',
            'getThreadById',
            'setPendingMessageTokens',
          ]);
        }
        expect(savedToolResults).toBe(TOOL_STEPS);
      });
    });
  }
});
