/**
 * How much one turn of a native evented agent publishes on the workflow engine's shared topics.
 *
 * Each step of the agent loop is an event on `workflows`, and the run's end is one on
 * `workflows-finish`. A broker keeps what it is sent, so a value repeated on every event fills it:
 * at 0.8 MB per step event, a deployment's Redis reached its 6.7 GB limit in two hours and evicted
 * thread leases and tool checkpoints (COR-1716).
 *
 * Tracing is on because exported spans travel in the step values, and the model step's span holds
 * the whole prompt. The budgets are what a turn publishes today plus about 15%. Lower them when a
 * change makes the events smaller.
 */
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import { InMemoryServerCache } from '@mastra/core/cache';
import { EventEmitterPubSub } from '@mastra/core/events';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Observability } from './default';
import { TestExporter } from './exporters';

const MB = 1_000_000;
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const thread = { thread: 'budget-thread', resource: 'budget-user' };

type Published = { topic: string; type: string; runId?: string; workflowId?: string; bytes: number };

/** Sends each event as JSON, as a broker does, and records the size of the engine's events. */
class MeasuringPubSub extends EventEmitterPubSub {
  published: Published[] = [];

  async publish(topic: string, event: Parameters<EventEmitterPubSub['publish']>[1], options?: { localOnly?: boolean }) {
    const json = JSON.stringify(event);
    if (topic === 'workflows' || topic === 'workflows-finish') {
      this.published.push({
        topic,
        type: event.type,
        runId: event.runId,
        workflowId: event.data?.workflowId,
        bytes: json.length,
      });
    }
    return super.publish(topic, JSON.parse(json), options);
  }

  bytes(topic: string) {
    return this.published.filter(event => event.topic === topic).reduce((sum, event) => sum + event.bytes, 0);
  }

  /** MB per topic, event type and workflow, largest first: where to look when a budget is exceeded. */
  breakdown() {
    const groups = new Map<string, number>();
    for (const event of this.published) {
      const key = `${event.topic} ${event.type} ${event.workflowId}`;
      groups.set(key, (groups.get(key) ?? 0) + event.bytes);
    }
    return [...groups]
      .sort(([, a], [, b]) => b - a)
      .map(([key, bytes]) => `${(bytes / MB).toFixed(2)} MB ${key}`)
      .join('\n');
  }
}

/** Calls `lookup` `toolCallsPerStep` times on every model step but the last, which answers. */
function scriptedModel(modelSteps: number, toolCallsPerStep: number, recalled: number[]) {
  return new MockLanguageModelV2({
    doStream: async ({ prompt }: any) => {
      const historyText = prompt
        .flatMap((message: any) => (Array.isArray(message.content) ? message.content : []))
        .filter((part: any) => typeof part.text === 'string' && part.text.startsWith('history '));
      recalled.push(historyText.reduce((sum: number, part: any) => sum + part.text.length, 0));
      const lastUser = prompt.map((message: any) => message.role).lastIndexOf('user');
      const step = prompt.slice(lastUser).filter((message: any) => message.role === 'assistant').length;
      const parts =
        step < modelSteps - 1
          ? [
              ...Array.from({ length: toolCallsPerStep }, (_, i) => ({
                type: 'tool-call',
                toolCallId: `call-${step}-${i}`,
                toolName: 'lookup',
                input: JSON.stringify({ q: `${step}-${i}` }),
              })),
              { type: 'finish', finishReason: 'tool-calls', usage },
            ]
          : [
              { type: 'text-start', id: 't' },
              { type: 'text-delta', id: 't', delta: 'All done.' },
              { type: 'text-end', id: 't' },
              { type: 'finish', finishReason: 'stop', usage },
            ];
      return {
        stream: convertArrayToReadableStream([{ type: 'stream-start', warnings: [] }, ...parts] as any),
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
      };
    },
  });
}

/** A coding agent's shape: long instructions and a few hundred tools, one of which the model calls. */
function tools(toolResultBytes: number) {
  const all: Record<string, any> = {
    lookup: createTool({
      id: 'lookup',
      description: 'Look something up.',
      inputSchema: z.object({ q: z.string() }),
      execute: async ({ q }: { q: string }) => ({ value: `RESULT-${q}-`.padEnd(toolResultBytes, 'x') }),
    }),
  };
  for (let i = 1; i < 232; i++) {
    all[`tool_${i}`] = createTool({
      id: `tool_${i}`,
      description: `Tool number ${i}. `.padEnd(120, 'd'),
      inputSchema: z.object({ a: z.string(), b: z.number().optional() }),
      execute: async () => ({ ok: true }),
    });
  }
  return all;
}

async function runTurn(turn: {
  modelSteps: number;
  toolCallsPerStep: number;
  toolResultBytes: number;
  historyBytes: number;
}) {
  const storage = new InMemoryStore();
  const pubsub = new MeasuringPubSub();
  // MockMemory recalls the last 10 messages unless told otherwise.
  const memory = new MockMemory({ storage, options: { lastMessages: 100 } });
  const recalled: number[] = [];
  await memory.saveThread({
    thread: {
      id: thread.thread,
      resourceId: thread.resource,
      title: '',
      createdAt: new Date(0),
      updatedAt: new Date(0),
    },
  });
  if (turn.historyBytes > 0) {
    await memory.saveMessages({
      messages: Array.from({ length: turn.historyBytes / 10_000 }, (_, i) => ({
        id: `history-${i}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        threadId: thread.thread,
        resourceId: thread.resource,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)),
        content: { format: 2, parts: [{ type: 'text', text: `history ${i} `.padEnd(10_000, 'h') }] },
      })) as any,
    });
  }

  const mastra = new Mastra({
    logger: false,
    storage,
    pubsub,
    cache: new InMemoryServerCache(),
    agents: {
      budget: new Agent({
        id: 'budget-agent',
        name: 'Budget Agent',
        instructions: 'You are a coding agent. '.padEnd(21_000, 'i'),
        model: scriptedModel(turn.modelSteps, turn.toolCallsPerStep, recalled) as any,
        memory,
        tools: tools(turn.toolResultBytes),
        durable: { executionEngine: 'evented', storageVersion: 2 },
      }),
    },
    observability: new Observability({
      configs: { budget: { serviceName: 'published-bytes', exporters: [new TestExporter()] } },
    }),
  });
  await mastra.startWorkers();

  try {
    const output: any = await mastra.getAgent('budget').stream('Go', { memory: thread, maxSteps: turn.modelSteps + 2 });
    expect(await output.text).toBe('All done.');
    const runId = output.runId as string;
    // The run's end is published after the answer has streamed.
    await vi.waitFor(() =>
      expect(
        pubsub.published.some(
          event => event.topic === 'workflows-finish' && event.type === 'workflow.end' && event.runId === runId,
        ),
      ).toBe(true),
    );
    // The whole thread reached the model on every step, so the events were measured with it in the prompt.
    expect(recalled).toEqual(Array(turn.modelSteps).fill(turn.historyBytes));
    return { pubsub, runId };
  } finally {
    await mastra.shutdown();
  }
}

describe('bytes an evented agent turn publishes to the workflow topics', () => {
  it('stays within budget for six model steps with 20 KB tool results on a 300 KB thread', async () => {
    const { pubsub, runId } = await runTurn({
      modelSteps: 6,
      toolCallsPerStep: 1,
      toolResultBytes: 20_000,
      historyBytes: 300_000,
    });

    expect(pubsub.bytes('workflows') / MB, pubsub.breakdown()).toBeLessThan(30);
    expect(pubsub.bytes('workflows-finish') / MB, pubsub.breakdown()).toBeLessThan(5.4);
    // Each model step is a nested run that nothing waits for: only the agent's own run announces its end.
    const announced = new Set(pubsub.published.filter(event => event.topic === 'workflows-finish').map(e => e.runId));
    expect([...announced]).toEqual([runId]);
  }, 60_000);

  // A foreach sends every item on each item's event, so a value on every tool call is published once per pair.
  it('does not publish the prompt once per pair of parallel tool calls', async () => {
    const { pubsub } = await runTurn({
      modelSteps: 2,
      toolCallsPerStep: 20,
      toolResultBytes: 2_000,
      historyBytes: 0,
    });

    expect(pubsub.bytes('workflows') / MB, pubsub.breakdown()).toBeLessThan(6.5);
    expect(pubsub.bytes('workflows-finish') / MB, pubsub.breakdown()).toBeLessThan(1.6);
  }, 60_000);
});
