import { randomUUID } from 'node:crypto';
import { Agent } from '@mastra/core/agent';
import { createDurableAgent } from '@mastra/core/agent/durable';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { MastraLanguageModelV2Mock, simulateReadableStream } from '@mastra/core/test-utils/llm-mock';
import { createTool } from '@mastra/core/tools';
import { createPool } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { MySQLStore } from './index';

const CONFIG = {
  host: process.env.MYSQL_HOST || 'localhost',
  port: Number(process.env.MYSQL_PORT) || 3306,
  user: process.env.MYSQL_ROOT_USER || 'root',
  password: process.env.MYSQL_ROOT_PASSWORD || 'root',
  allowPublicKeyRetrieval: true,
};
// Its own database: the shared storage suite deletes every saved run in the default one.
const database = `agent_args_order_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;

// Not alphabetical, not the tool's schema order, and not the order MySQL's JSON type gives.
const ARGUMENTS = '{"zip":"75001","options":{"units":"c","days":[{"to":2,"from":1}]},"city":"Paris"}';
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const stores: MySQLStore[] = [];
const pool = createPool({ ...CONFIG, connectionLimit: 1 });

const ENGINES = ['default', 'durable'] as const;
type Engine = (typeof ENGINES)[number];

beforeAll(async () => {
  await pool.query(`CREATE DATABASE \`${database}\``);
});

afterAll(async () => {
  for (const store of stores) await store.close?.();
  await pool.query(`DROP DATABASE IF EXISTS \`${database}\``);
  await pool.end();
});

/** A separate process: its own store, Mastra and agent over the same database. */
async function startProcess(engine: Engine, chunks: any[]) {
  const storage = new MySQLStore({ ...CONFIG, database, id: `args-${randomUUID()}`, max: 3 });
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
  const registered = engine === 'default' ? agent : createDurableAgent({ agent: agent as any });
  const mastra = new Mastra({ agents: { agent: registered as any }, storage, logger: false });
  return { agent: mastra.getAgent('agent') as any, storage, replayed };
}

const reply = [
  { type: 'text-start', id: 't' },
  { type: 'text-delta', id: 't', delta: 'Sunny.' },
  { type: 'text-end', id: 't' },
  { type: 'finish', finishReason: 'stop', usage },
];

const call = (toolCallId: string) => ({ type: 'tool-call', toolCallId, toolName: 'weather', input: ARGUMENTS });
const memoryFor = () => ({ thread: randomUUID(), resource: 'user-1' });

async function drain(stream: any) {
  const output = stream.output ?? stream;
  await output.consumeStream();
  return output.runId ?? stream.runId;
}

/** The run's snapshot, as MySQL holds it. */
async function savedText(runId: string): Promise<string> {
  const [rows] = await pool.query<any[]>(
    `SELECT CAST(snapshot AS CHAR) AS saved FROM ${database}.mastra_workflow_snapshot WHERE run_id = ?`,
    [runId],
  );
  return rows.map(row => row.saved).join('\n');
}

describe.each(ENGINES)('tool argument key order in MySQL snapshots (%s)', engine => {
  it('replays the order the model wrote after each approval and after reloading the thread', async () => {
    const memory = memoryFor();
    const first = await startProcess(engine, [
      call('call-1'),
      call('call-2'),
      { type: 'finish', finishReason: 'tool-calls', usage },
    ]);
    const runId = await drain(await first.agent.stream('Weather in Paris?', { memory, closeOnSuspend: true }));
    // MySQL really did reorder the arguments of the parked calls.
    expect(await savedText(runId)).toContain('"zip": "75001", "city": "Paris", "options"');

    // The second approval resumes from a snapshot that was itself saved after a load.
    const second = await startProcess(engine, reply);
    await drain(await second.agent.approveToolCall({ runId, toolCallId: 'call-1', closeOnSuspend: true }));
    expect(second.replayed).toEqual([]);
    const third = await startProcess(engine, reply);
    await drain(await third.agent.approveToolCall({ runId, toolCallId: 'call-2' }));
    expect(third.replayed).toEqual([[ARGUMENTS, ARGUMENTS]]);

    const fourth = await startProcess(engine, reply);
    await drain(await fourth.agent.stream('Thanks', { memory }));
    expect(fourth.replayed).toEqual([[ARGUMENTS, ARGUMENTS]]);
  }, 60_000);
});
