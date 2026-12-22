import { randomUUID } from 'node:crypto';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { MastraLanguageModelV2Mock, simulateReadableStream } from '@mastra/core/test-utils/llm-mock';
import { createTool } from '@mastra/core/tools';
import { afterAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { connectionString } from './test-utils';
import { PostgresStore } from './index';

// Not alphabetical, not the tool's schema order, and not the order jsonb gives.
const ARGUMENTS = '{"zip":"75001","options":{"units":"c","days":[{"to":2,"from":1}]},"city":"Paris"}';
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const schemaName = `args_${randomUUID().slice(0, 8)}`;
const stores: PostgresStore[] = [];

afterAll(async () => {
  for (const store of stores) await store.close?.();
});

/** A separate process: its own store, Mastra and agent over the same database. */
async function startProcess(chunks: any[]) {
  const storage = new PostgresStore({ id: `args-${randomUUID()}`, connectionString, schemaName });
  await storage.init();
  stores.push(storage);
  const replayed: string[][] = [];
  const model = new MastraLanguageModelV2Mock({
    doStream: async ({ prompt }: any) => {
      replayed.push(
        prompt
          .flatMap((m: any) => (Array.isArray(m.content) ? m.content : []))
          .filter((p: any) => p.type === 'tool-call')
          .map((p: any) => JSON.stringify(p.input)),
      );
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        stream: simulateReadableStream({ chunks: [{ type: 'stream-start', warnings: [] }, ...chunks] }),
      };
    },
  } as never);
  const agent = new Agent({
    id: 'weather-agent',
    name: 'weather-agent',
    instructions: 'test',
    model,
    memory: new MockMemory({ storage } as never),
    tools: {
      weather: createTool({
        id: 'weather',
        description: 'Get the weather.',
        inputSchema: z.object({
          city: z.string(),
          options: z.object({ days: z.array(z.object({ from: z.number(), to: z.number() })), units: z.string() }),
          zip: z.string(),
        }),
        requireApproval: true,
        execute: async () => ({ sky: 'clear' }),
      }),
    },
  });
  const mastra = new Mastra({ agents: { agent }, storage, logger: false });
  return { agent: mastra.getAgent('agent'), storage, replayed };
}

const reply = [
  { type: 'text-start', id: 't' },
  { type: 'text-delta', id: 't', delta: 'Sunny.' },
  { type: 'text-end', id: 't' },
  { type: 'finish', finishReason: 'stop', usage },
];

describe('tool argument key order (Postgres)', () => {
  it('replays the order the model wrote after a jsonb snapshot and after reloading the thread', async () => {
    const memory = { thread: randomUUID(), resource: 'user-1' };

    const first = await startProcess([
      { type: 'tool-call', toolCallId: 'call-1', toolName: 'weather', input: ARGUMENTS },
      { type: 'finish', finishReason: 'tool-calls', usage },
    ]);
    const parked = await first.agent.stream('Weather in Paris?', { memory });
    await parked.consumeStream();

    const rows = await first.storage.db.any(
      `SELECT snapshot::text AS snapshot FROM "${schemaName}".mastra_workflow_snapshot WHERE run_id = $1`,
      [parked.runId],
    );
    // jsonb really did reorder the arguments of the parked call.
    expect(rows.some(row => row.snapshot.includes('"zip": "75001", "city": "Paris", "options"'))).toBe(true);

    const second = await startProcess(reply);
    const resumed = await second.agent.approveToolCall({ runId: parked.runId, toolCallId: 'call-1' });
    await resumed.consumeStream();
    expect(second.replayed).toEqual([[ARGUMENTS]]);

    const third = await startProcess(reply);
    const next = await third.agent.stream('Thanks', { memory });
    await next.consumeStream();
    expect(third.replayed).toEqual([[ARGUMENTS]]);
  }, 60_000);
});
