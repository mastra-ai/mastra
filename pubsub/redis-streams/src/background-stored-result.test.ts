import { randomUUID } from 'node:crypto';
import { Agent } from '@mastra/core/agent';
import { createEventedAgent } from '@mastra/core/agent/durable';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { RedisStreamsPubSub } from './index';

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6381';

function chunks(parts: unknown[], finishReason: string) {
  return {
    stream: new ReadableStream({
      start(controller) {
        for (const part of [
          { type: 'stream-start', warnings: [] },
          { type: 'response-metadata', id: 'id-0', modelId: 'mock', timestamp: new Date(0) },
          ...parts,
          { type: 'finish', finishReason, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
        ]) {
          controller.enqueue(part);
        }
        controller.close();
      },
    }),
    rawCall: { rawPrompt: null, rawSettings: {} },
  };
}

/** Calls `research` once, answers "dispatched", then "finished" on the completion follow-up. */
function scriptedModel() {
  let calls = 0;
  return {
    specificationVersion: 'v2' as const,
    provider: 'mock',
    modelId: 'mock',
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error('not used');
    },
    doStream: async () => {
      calls++;
      if (calls === 1) {
        return chunks([{ type: 'tool-call', toolCallId: 'call-1', toolName: 'research', input: '{}' }], 'tool-calls');
      }
      const text = calls === 2 ? 'research dispatched' : 'research finished';
      return chunks(
        [
          { type: 'text-start', id: 't' },
          { type: 'text-delta', id: 't', delta: text },
          { type: 'text-end', id: 't' },
        ],
        'stop',
      );
    },
  };
}

/**
 * COR-1649: an evented agent's background tool finished, but the stored thread kept the
 * "Background task started" placeholder and the completion follow-up never ran. Only reproduces
 * when events cross a real Redis Streams broker and the tool runs past the dispatch turn.
 */
describe('evented background tool over Redis Streams', () => {
  const pubsubs: RedisStreamsPubSub[] = [];
  const instances: Mastra[] = [];

  afterEach(async () => {
    await Promise.allSettled(instances.splice(0).map(m => m.shutdown()));
    await Promise.allSettled(pubsubs.splice(0).map(p => p.close()));
  });

  it('stores the real result and runs the follow-up turn', { timeout: 30_000 }, async () => {
    const storage = new InMemoryStore();
    const memory = new MockMemory({ storage });
    const pubsub = new RedisStreamsPubSub({ url: REDIS_URL, keyPrefix: `cor1649-${randomUUID().slice(0, 8)}` });
    pubsubs.push(pubsub);

    // The bug needs the tool to finish after the initiating turn, so hold it until that turn drains.
    let releaseTool!: () => void;
    const toolGate = new Promise<void>(resolve => {
      releaseTool = resolve;
    });

    const agent = new Agent({
      id: 'bg',
      name: 'bg',
      instructions: 'Call the research tool once, then reply.',
      model: scriptedModel(),
      memory,
      tools: {
        research: createTool({
          id: 'research',
          description: 'Research in the background.',
          inputSchema: z.object({}),
          background: { enabled: true },
          execute: async () => {
            await toolGate;
            return { findings: 'done' };
          },
        }),
      },
      backgroundTasks: { tools: { research: true } },
    });
    const mastra = new Mastra({
      agents: { bg: createEventedAgent({ agent }) },
      storage,
      pubsub,
      logger: false,
      backgroundTasks: { enabled: true },
    });
    instances.push(mastra);
    await mastra.startWorkers();

    const thread = `t-${randomUUID()}`;
    try {
      const output = await mastra.getAgentById('bg').stream('Research.', {
        memory: { thread, resource: 'r' },
        closeOnSuspend: true,
      });
      for await (const _ of output.fullStream) {
        // drain
      }
    } finally {
      releaseTool();
    }

    const storedParts = async () => {
      const { messages } = await memory.recall({ threadId: thread, resourceId: 'r' });
      return messages.flatMap(m =>
        ((m.content as { parts?: any[] }).parts ?? []).map(part => ({ ...part, role: m.role })),
      );
    };
    const answers = (parts: any[]) => parts.filter(p => p.role === 'assistant' && p.type === 'text').map(p => p.text);

    let parts = await storedParts();
    const deadline = Date.now() + 20_000;
    while (!answers(parts).includes('research finished') && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 100));
      parts = await storedParts();
    }

    const results = parts.filter(p => p.type === 'tool-invocation').map(p => p.toolInvocation.result);
    expect(results).toEqual([{ findings: 'done' }]);
    expect(answers(parts)).toEqual(['research dispatched', 'research finished']);
  });
});
