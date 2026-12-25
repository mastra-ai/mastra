import { Agent } from '@mastra/core/agent';
import { agentThreadStreamRuntime } from '@mastra/core/agent/durable';
import { EventEmitterPubSub } from '@mastra/core/events';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { InMemoryStore } from '@mastra/core/storage';
import type { MastraCompositeStore } from '@mastra/core/storage';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import { createTool } from '@mastra/core/tools';
import { LibSQLStore } from '@mastra/libsql';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod/v4';

import { createIsolatedFactoryPostgresForTests } from '../storage/test-utils.js';
import { storeSessionRun } from './__tests__/stored-run.js';
import { storedSessionRuns } from './stored-session-runs.js';
import type { StoredSessionRun } from './stored-session-runs.js';

const PROJECT = 'fp1';
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

/** The stores a Factory host keeps its Mastra storage in; Postgres where the Factory tests have one. */
const STORES: Record<string, () => MastraCompositeStore | Promise<MastraCompositeStore>> = {
  'in-memory': () => new InMemoryStore(),
  libsql: () => new LibSQLStore({ id: 'stored-session-runs', url: ':memory:' }),
  ...(process.env.FACTORY_TEST_POSTGRES_URL
    ? {
        postgres: async () => {
          const factoryStorage = await createIsolatedFactoryPostgresForTests(process.env.FACTORY_TEST_POSTGRES_URL!);
          onTestFinished(() => factoryStorage.close());
          return factoryStorage.getMastraStorage();
        },
      }
    : {}),
};

afterEach(() => {
  agentThreadStreamRuntime.resetForTests();
});

const chat = (parked: boolean): StoredSessionRun => ({ threadId: 'chat', resourceId: PROJECT, parked });

/**
 * A Factory session on the evented engine, as Factory runs its coding agent: its run holds until `ask()` lets
 * it call a tool that needs a person's approval, then answers once the call is approved.
 */
async function sessionAsking(storage: MastraCompositeStore, { sessionId = 'chat' } = {}) {
  let ask!: () => void;
  const asked = new Promise<void>(resolve => (ask = resolve));
  let calls = 0;
  const model = new MastraLanguageModelV2Mock({
    doStream: async () => {
      const call = calls++;
      return {
        stream: new ReadableStream({
          async start(stream) {
            stream.enqueue({ type: 'stream-start', warnings: [] });
            if (call === 0) {
              await asked;
              stream.enqueue({ type: 'tool-call', toolCallId: 'call-1', toolName: 'deploy', input: '{}' });
              stream.enqueue({ type: 'finish', finishReason: 'tool-calls', usage });
            } else {
              stream.enqueue({ type: 'text-start', id: 't1' });
              stream.enqueue({ type: 'text-delta', id: 't1', delta: 'deployed' });
              stream.enqueue({ type: 'text-end', id: 't1' });
              stream.enqueue({ type: 'finish', finishReason: 'stop', usage });
            }
            stream.close();
          },
        }),
      };
    },
  });
  const deploy = createTool({
    id: 'deploy',
    description: 'deploy the app',
    inputSchema: z.object({}),
    requireApproval: true,
    execute: async () => ({ deployed: true }),
  });
  const mastra = new Mastra({
    logger: false,
    storage,
    pubsub: new EventEmitterPubSub(),
    agents: {
      code: new Agent({
        id: 'code',
        name: 'code',
        instructions: 'test',
        model,
        tools: { deploy },
        memory: new MockMemory({ storage }),
        durable: { executionEngine: 'evented' },
      }),
    },
  });
  onTestFinished(() => mastra.shutdown());
  const agent = mastra.getAgent('code');
  const start = () =>
    agent.stream('ship it', { memory: { thread: sessionId, resource: PROJECT } }).then(async output => {
      // Drained in the background, as a host follows a run it started.
      void output.consumeStream().catch(() => {});
      return output.runId;
    });
  return { agent, ask, start };
}

describe.each(Object.entries(STORES))('sessions read from %s storage', (_store, createStore) => {
  async function readyStore() {
    const storage = await createStore();
    await storage.init();
    return storage;
  }

  it('shows a session working while its run streams, waiting once it asks for approval, and idle once answered', async () => {
    const storage = await readyStore();
    const read = storedSessionRuns(storage);
    const { agent, ask, start } = await sessionAsking(storage);
    const asked = new Set(['chat', 'quiet']);

    const runId = await start();
    await vi.waitFor(async () => expect(await read(asked)).toEqual([chat(false)]));

    ask();
    await vi.waitFor(async () => expect(await read(asked)).toEqual([chat(true)]));

    const answer = await agent.approveToolCall({ runId, toolCallId: 'call-1' });
    await answer.consumeStream();
    await vi.waitFor(async () => expect(await read(asked)).toEqual([]));
  });

  it('stops showing a session working once the claim of the process that ran it lapses', async () => {
    // A process that dies mid-run leaves its run named on the thread and stored running.
    const storage = await readyStore();
    await storeSessionRun(storage, { sessionId: 'held', resourceId: PROJECT, status: 'running', claimed: true });
    await storeSessionRun(storage, { sessionId: 'orphaned', resourceId: PROJECT, status: 'running', claimed: false });
    await storeSessionRun(storage, { sessionId: 'ended', resourceId: PROJECT, status: 'failed', claimed: false });

    await expect(storedSessionRuns(storage)(new Set(['held', 'orphaned', 'ended']))).resolves.toEqual([
      { threadId: 'held', resourceId: PROJECT, parked: false },
    ]);
  });
});
