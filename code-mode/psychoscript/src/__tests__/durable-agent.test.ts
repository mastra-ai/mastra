/**
 * Nested approval on DurableAgent (default and evented engines): the run's approval policy, and an
 * approval answered by another process than the one that asked.
 */
import { Agent } from '@mastra/core/agent';
import { createDurableAgent, createEventedAgent } from '@mastra/core/agent/durable';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { PsychoscriptCodeModeProcessor } from '../processor';
import { programModel, SharedTestCache } from '../test-utils';
import type { PsychoscriptCodeModeResult } from '../types';

const PROGRAM = `
  const order = await tools.getOrder({ id: 'a' });
  const refund = await tools.refund({ id: order.id, amount: order.total });
  return refund;
`;

function shopTools(options: { refundNeedsApproval: boolean }) {
  const ran = { getOrder: 0, refund: 0 };
  return {
    ran,
    tools: {
      getOrder: createTool({
        id: 'getOrder',
        description: 'Look up an order',
        inputSchema: z.object({ id: z.string() }),
        execute: async ({ id }) => {
          ran.getOrder += 1;
          return { id, total: 100 };
        },
      }),
      refund: createTool({
        id: 'refund',
        description: 'Refund an order',
        inputSchema: z.object({ id: z.string(), amount: z.number() }),
        requireApproval: options.refundNeedsApproval,
        execute: async ({ id, amount }) => {
          ran.refund += 1;
          return { refunded: id, amount };
        },
      }),
    },
  };
}

/** Reads a durable stream until `stop` matches; a durable stream stays open while a run is parked. */
async function readUntil(stream: { fullStream: AsyncIterable<any> }, stop: (chunk: any) => boolean) {
  const chunks: any[] = [];
  for await (const chunk of stream.fullStream) {
    chunks.push(chunk);
    if (stop(chunk)) break;
  }
  return chunks;
}

const isApproval = (chunk: any) => chunk.type === 'tool-call-approval';
const isFinish = (chunk: any) => chunk.type === 'finish';

function executeResult(chunks: any[]) {
  return chunks.find(c => c.type === 'tool-result' && c.payload.toolCallId === 'call-exec')?.payload.result as
    | PsychoscriptCodeModeResult
    | undefined;
}

const engines = [
  ['default', createDurableAgent],
  ['evented', createEventedAgent],
] as const;

describe.each(engines)('nested approval on DurableAgent (%s engine)', (engine, wrap) => {
  const instances: Mastra[] = [];
  afterEach(async () => {
    for (const mastra of instances.splice(0)) await mastra.stopWorkers?.();
  });

  /** One "process": a fresh Agent, durable wrapper and Mastra over the shared storage and cache. */
  function startProcess(
    shared: { storage: InMemoryStore; cache: SharedTestCache },
    built: ReturnType<typeof shopTools>,
    requireToolApproval?: ({ toolName }: { toolName: string }) => boolean,
  ) {
    const { model } = programModel(PROGRAM);
    const agent = wrap({
      agent: new Agent({
        id: `shop-${engine}`,
        name: `shop-${engine}`,
        instructions: 'Help with orders.',
        model,
        tools: built.tools,
        memory: new MockMemory({ storage: shared.storage }),
        inputProcessors: [new PsychoscriptCodeModeProcessor()],
        // A durable run takes a function policy only from the Agent's defaultOptions.
        ...(requireToolApproval && { defaultOptions: { requireToolApproval } }),
      }),
    });
    const mastra = new Mastra({
      agents: { [`shop-${engine}`]: agent as never },
      storage: shared.storage,
      cache: shared.cache,
      logger: false,
    });
    instances.push(mastra);
    return agent as unknown as Agent;
  }

  it("evaluates the run's function-form requireToolApproval for each nested call", async () => {
    const built = shopTools({ refundNeedsApproval: false });
    const shared = { storage: new InMemoryStore(), cache: new SharedTestCache() };
    const agent = startProcess(shared, built, ({ toolName }) => toolName === 'refund');
    const memory = { thread: `thread-policy-${engine}`, resource: 'user-1' };

    const first = await agent.stream('Refund order a', { memory });
    const chunks = await readUntil(first, isApproval);

    expect(chunks.find(isApproval)?.payload).toMatchObject({ toolCallId: 'call-exec', toolName: 'refund' });
    expect(built.ran).toEqual({ getOrder: 1, refund: 0 });

    const resumed = await readUntil(
      await agent.approveToolCall({ runId: first.runId, toolCallId: 'call-exec', memory }),
      isFinish,
    );
    expect(executeResult(resumed)).toMatchObject({ success: true, result: { refunded: 'a', amount: 100 } });
    expect(built.ran).toEqual({ getOrder: 1, refund: 1 });
  });

  it('resumes an approval answered by a fresh process over the same storage and cache', async () => {
    const built = shopTools({ refundNeedsApproval: true });
    const shared = { storage: new InMemoryStore(), cache: new SharedTestCache() };
    const memory = { thread: `thread-restart-${engine}`, resource: 'user-1' };

    const first = await startProcess(shared, built).stream('Refund order a', { memory });
    expect((await readUntil(first, isApproval)).some(isApproval)).toBe(true);
    expect(built.ran).toEqual({ getOrder: 1, refund: 0 });
    // The first process goes away before the approval arrives.
    await instances[0]!.shutdown({ drainTimeout: 50 });

    const resumed = await readUntil(
      await startProcess(shared, built).approveToolCall({ runId: first.runId, toolCallId: 'call-exec', memory }),
      isFinish,
    );

    expect(executeResult(resumed)).toMatchObject({ success: true, result: { refunded: 'a', amount: 100 } });
    expect(built.ran).toEqual({ getOrder: 1, refund: 1 });
  });
});
