/**
 * An agent whose `tools` function writes the request-context key its `model` and `memory` functions
 * route on. Preparation resolves the model, memory and workspace before it builds the tools, and
 * snapshots the request context for the run before the tools write to it. These tests pin what a step
 * that a worker new to the run rebuilds gets, against what the run started with.
 *
 * Two Mastra instances share storage, a server cache and a pubsub. A starts the run and stops taking
 * steps at a gate (inside the first model call, or inside the tool call), so B rebuilds the run cold
 * for the steps after it.
 */
import type { LanguageModelV2, LanguageModelV2StreamPart } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { InMemoryServerCache } from '../../../cache';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import { InMemoryStore } from '../../../storage/mock';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';

/** Delivers every event as a JSON copy, as a pubsub that reaches other processes does. */
class JsonEventEmitterPubSub extends EventEmitterPubSub {
  override publish(topic: string, event: any) {
    return super.publish(topic, JSON.parse(JSON.stringify(event)));
  }
}

function modelStream(parts: LanguageModelV2StreamPart[], finishReason: 'stop' | 'tool-calls' = 'stop') {
  return {
    stream: convertArrayToReadableStream<LanguageModelV2StreamPart>([
      { type: 'stream-start', warnings: [] },
      { type: 'response-metadata', id: 'id-0', modelId: 'mock-model-id', timestamp: new Date(0) },
      ...parts,
      { type: 'finish', finishReason, usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 } },
    ]),
    rawCall: { rawPrompt: null, rawSettings: {} },
  };
}

type Gate = { at: 'model' | 'tool' | 'none'; entered: () => void; released: Promise<void> };

/** The first call of the run asks for the tool; every later call answers. Each call records `label`. */
function scriptedModel(calls: string[], label: string, gate: Gate, host: string) {
  return new MockLanguageModelV2({
    doStream: async () => {
      calls.push(label);
      if (calls.length === 1) {
        if (gate.at === 'model' && host === 'A') {
          gate.entered();
          await gate.released;
        }
        return modelStream(
          [{ type: 'tool-call', toolCallId: 'call-1', toolName: 'lookup', input: '{}' }],
          'tool-calls',
        );
      }
      return modelStream([
        { type: 'text-start', id: 'text-1' },
        { type: 'text-delta', id: 'text-1', delta: 'It is Paris.' },
        { type: 'text-end', id: 'text-1' },
      ]);
    },
  }) as LanguageModelV2;
}

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

/**
 * Runs the agent on A, which stops taking steps at `gateAt`, so B runs every later step.
 * @returns The model calls (`host:model`) and the memory each tool call received (`host:memory`)
 */
async function routedRun(gateAt: Gate['at']) {
  const calls: string[] = [];
  const toolMemory: string[] = [];
  const storage = new InMemoryStore();
  const pubsub = new JsonEventEmitterPubSub();
  const cache = new InMemoryServerCache();
  const runId = `cold-route-run-${Math.random().toString(36).slice(2)}`;
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => (entered = resolve));
  const gate: Gate = { at: gateAt, entered, released: new Promise<void>(resolve => (release = resolve)) };

  const instance = (host: string) => {
    const models = {
      primary: scriptedModel(calls, `${host}:primary`, gate, host),
      routed: scriptedModel(calls, `${host}:routed`, gate, host),
    };
    const memories = { primary: new MockMemory({ storage }), routed: new MockMemory({ storage }) };
    const routed = (requestContext: { get: (key: string) => unknown }) => requestContext.get('route') === 'from-tools';
    const agent = new Agent({
      id: 'cold-route-agent',
      name: 'Cold Route Agent',
      instructions: 'Answer.',
      model: ({ requestContext }) => (routed(requestContext) ? models.routed : models.primary),
      memory: ({ requestContext }) => (routed(requestContext) ? memories.routed : memories.primary),
      tools: ({ requestContext }) => {
        requestContext.set('route', 'from-tools');
        return {
          lookup: createTool({
            id: 'lookup',
            description: 'Look up the city.',
            inputSchema: z.object({}),
            execute: async (_input, context) => {
              toolMemory.push(`${host}:${context?.memory === memories.routed ? 'routed' : 'primary'}`);
              if (gate.at === 'tool' && host === 'A') {
                gate.entered();
                await gate.released;
              }
              return { city: 'Paris' };
            },
          }),
        };
      },
      durable: { executionEngine: 'evented' },
    });
    const mastra = new Mastra({ agents: { 'cold-route-agent': agent }, storage, pubsub, cache, logger: false });
    cleanup.push(() => mastra.shutdown());
    return mastra;
  };
  const a = instance('A');
  await a.startWorkers();
  const b = instance('B');
  await b.startWorkers();

  const output = await a.getAgent('cold-route-agent').stream('Where?', {
    runId,
    maxSteps: 3,
    memory: { thread: 'thread-1', resource: 'user-1' },
  });
  const read = output.getFullOutput();
  if (gateAt !== 'none') {
    await started;
    const unsubscribe = vi.spyOn(pubsub, 'unsubscribe');
    const stopped = a.stopWorkers({ drainTimeout: 10_000 });
    await vi.waitFor(() => expect(unsubscribe.mock.calls.some(([topic]) => topic === 'workflows')).toBe(true));
    release();
    await stopped;
  }
  const full = await read;
  expect(full.text).toBe('It is Paris.');
  return { calls, toolMemory };
}

describe('a cold rebuild of an agent whose tools function writes the model and memory route', () => {
  // The reference: one instance runs every step. The model and memory are resolved before the tools
  // write the route; the tools resolve memory again after it.
  it('on one instance, runs every step on the primary model and gives the tool the routed memory', async () => {
    const { calls, toolMemory } = await routedRun('none');
    expect(calls).toEqual(['A:primary', 'A:primary']);
    expect(toolMemory).toEqual(['A:routed']);
  }, 30_000);

  // The restored context lacks the route, as the run's snapshot did; the model is resolved before the
  // tools write it, as in preparation.
  it('runs a cold answer step on the model the run started with', async () => {
    const { calls } = await routedRun('tool');
    expect(calls).toEqual(['A:primary', 'B:primary']);
  }, 30_000);

  // The rebuild resolves memory before the tools; the tools function then writes the route, so the
  // tools resolve their own memory after it, as they did at run start.
  it('gives a cold tool step the memory the tools resolve at run start', async () => {
    const { calls, toolMemory } = await routedRun('model');
    expect(calls).toEqual(['A:primary', 'B:primary']);
    expect(toolMemory).toEqual(['B:routed']);
  }, 30_000);
});
