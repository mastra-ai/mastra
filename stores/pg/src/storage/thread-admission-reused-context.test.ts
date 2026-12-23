import { randomUUID } from 'node:crypto';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { RequestContext } from '@mastra/core/request-context';
import { MastraLanguageModelV2Mock, simulateReadableStream } from '@mastra/core/test-utils/llm-mock';
import { afterEach, describe, expect, it } from 'vitest';
import { connectionString } from './test-utils';
import { PostgresStore } from './index';

/**
 * A durable agent on Postgres memory is admitted to its thread by the store. A caller may pass one RequestContext to
 * each of its turns; the context then carries the claim of a turn that already ended. The next turn is not inside
 * that turn's run, so it waits for the run to give the thread back like any other caller, instead of being refused as
 * nested.
 */

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

const servers: { mastra: Mastra; storage: PostgresStore }[] = [];
afterEach(async () => {
  for (const { mastra, storage } of servers.splice(0)) {
    await mastra.shutdown?.().catch(() => {});
    await storage.close?.();
  }
});

async function startServer(engine: 'default' | 'evented') {
  const storage = new PostgresStore({
    id: `reused-${randomUUID()}`,
    connectionString,
    schemaName: `rc_${randomUUID().slice(0, 8)}`,
  });
  await storage.init();
  const guardrail = { stops: false };
  const agent = new Agent({
    id: 'support',
    name: 'support',
    instructions: 'Help the customer.',
    model: new MastraLanguageModelV2Mock({
      doStream: async () => ({
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        stream: simulateReadableStream({
          chunks: [
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 't' },
            { type: 'text-delta', id: 't', delta: 'ok' },
            { type: 'text-end', id: 't' },
            { type: 'finish', finishReason: 'stop', usage },
          ],
        }),
      }),
    } as never),
    memory: new MockMemory({ storage, options: { lastMessages: 20 } }),
    // While `guardrail.stops`, stops each turn at its first text.
    outputProcessors: [
      {
        id: 'guardrail',
        processOutputStream: async ({ part, abort }: { part: any; abort: (reason: string) => never }) => {
          if (guardrail.stops && part.type === 'text-delta') abort('blocked');
          return part;
        },
      },
    ],
    durable: { executionEngine: engine },
  });
  const mastra = new Mastra({ logger: false, agents: { support: agent }, storage });
  servers.push({ mastra, storage });
  if (engine === 'evented') await mastra.startWorkers();
  const memoryStore = (await storage.getStore('memory'))!;
  return { agent: mastra.getAgent('support'), memoryStore, guardrail };
}

async function drain(output: { fullStream: AsyncIterable<any> }) {
  let text = '';
  for await (const chunk of output.fullStream) if (chunk.type === 'text-delta') text += chunk.payload.text;
  return text;
}

describe.each(['default', 'evented'] as const)('a caller reusing one request context (Postgres, %s)', engine => {
  // A turn the guardrail stopped ends its stream before its run gives the thread back in storage. The store holds
  // that call until the next turn has been refused once, so the next turn always starts in that window.
  it('a turn started right after a stopped turn ended waits for it, then is admitted', async () => {
    const memory = { thread: randomUUID(), resource: randomUUID() };
    const { agent, memoryStore, guardrail } = await startServer(engine);
    let refusedOnce!: () => void;
    const refused = new Promise<void>(resolve => (refusedOnce = resolve));
    const close = memoryStore.closeSignalRun.bind(memoryStore);
    memoryStore.closeSignalRun = async (...args: Parameters<typeof close>) => {
      await refused;
      return close(...args);
    };
    const admit = memoryStore.tryAdmitSignalRun.bind(memoryStore);
    const holders: Array<string | null> = [];
    memoryStore.tryAdmitSignalRun = async (...args: Parameters<typeof admit>) => {
      const result = await admit(...args);
      if (!result.acquired) {
        holders.push(result.holder);
        refusedOnce();
      }
      return result;
    };

    const requestContext = new RequestContext();
    guardrail.stops = true;
    const first = await agent.stream('first turn', { memory, requestContext });
    expect(await drain(first)).toBe('');
    guardrail.stops = false;
    const second = await agent.stream('second turn', { memory, requestContext });
    expect(await drain(second)).toBe('ok');
    expect(holders).toContain(first.runId);
  }, 60_000);
});
