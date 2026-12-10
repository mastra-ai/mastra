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
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import { LocalFilesystem, Workspace } from '../../../workspace';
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
function scriptedModel(calls: string[], label: string, gate: Gate, host: string, modelId?: string) {
  return new MockLanguageModelV2({
    ...(modelId ? { modelId } : {}),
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
 * @param modelList - The model function returns a one-entry list with a fixed id instead of a model
 * @param routedModelId - A model id for the routed model, so tool sources can tell it from the primary
 * @returns The model calls (`host:model`), the memory and workspace each tool call received
 * (`host:memory`, `host:workspace`), the route each workspace resolution saw (`host:route`), and the
 * hosts of the `tools` function's calls
 */
async function routedRun(
  gateAt: Gate['at'],
  { modelList = false, routedModelId = undefined as string | undefined } = {},
) {
  const calls: string[] = [];
  const toolsCalls: string[] = [];
  const toolMemory: string[] = [];
  const toolWorkspace: string[] = [];
  const workspaceResolutions: string[] = [];
  const basePath = await mkdtemp(join(tmpdir(), 'cold-route-'));
  cleanup.push(() => rm(basePath, { recursive: true, force: true }));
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
      routed: scriptedModel(calls, `${host}:routed`, gate, host, routedModelId),
    };
    const memories = { primary: new MockMemory({ storage }), routed: new MockMemory({ storage }) };
    const workspaces = {
      primary: new Workspace({
        id: 'primary',
        filesystem: new LocalFilesystem({ basePath: join(basePath, `${host}-primary`) }),
      }),
      routed: new Workspace({
        id: 'routed',
        filesystem: new LocalFilesystem({ basePath: join(basePath, `${host}-routed`) }),
      }),
    };
    const routed = (requestContext: { get: (key: string) => unknown }) => requestContext.get('route') === 'from-tools';
    const agent = new Agent({
      id: 'cold-route-agent',
      name: 'Cold Route Agent',
      instructions: 'Answer.',
      model: ({ requestContext }) => {
        const model = routed(requestContext) ? models.routed : models.primary;
        return modelList ? [{ id: 'main', model }] : model;
      },
      memory: ({ requestContext }) => (routed(requestContext) ? memories.routed : memories.primary),
      workspace: ({ requestContext }) => {
        const route = routed(requestContext) ? 'routed' : 'primary';
        workspaceResolutions.push(`${host}:${route}`);
        return workspaces[route];
      },
      tools: ({ requestContext }) => {
        toolsCalls.push(host);
        requestContext.set('route', 'from-tools');
        return {
          lookup: createTool({
            id: 'lookup',
            description: 'Look up the city.',
            inputSchema: z.object({}),
            execute: async (_input, context) => {
              toolMemory.push(`${host}:${context?.memory === memories.routed ? 'routed' : 'primary'}`);
              toolWorkspace.push(`${host}:${context?.workspace?.id}`);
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
  // Registering the agents resolves the workspace with an empty context; not part of the run.
  workspaceResolutions.length = 0;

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
  return { calls, toolMemory, toolWorkspace, workspaceResolutions, toolsCalls };
}

describe('a cold rebuild of an agent whose tools function writes the model, memory and workspace route', () => {
  // The reference: one instance runs every step. The model, memory and workspace are resolved before
  // the tools write the route; the tools resolve memory and the workspace again after it. A tool
  // executes with the step's workspace, resolved before the write.
  it('on one instance, runs every step on the primary model and gives the tool the routed memory', async () => {
    const { calls, toolMemory, toolWorkspace, workspaceResolutions } = await routedRun('none');
    expect(calls).toEqual(['A:primary', 'A:primary']);
    expect(toolMemory).toEqual(['A:routed']);
    expect(toolWorkspace).toEqual(['A:primary']);
    expect(workspaceResolutions).toContain('A:routed');
  }, 30_000);

  // The restored context lacks the route, as the run's snapshot did; the model is resolved before the
  // tools write it, as in preparation. A model list too: the step looks its entry up by id in the
  // list the rebuild resolved, so a list resolved after the tools would hold the routed model.
  it.each([{ modelList: false }, { modelList: true }])(
    'runs a cold answer step on the model the run started with (model list: $modelList)',
    async ({ modelList }) => {
      const { calls } = await routedRun('tool', { modelList });
      expect(calls).toEqual(['A:primary', 'B:primary']);
    },
    30_000,
  );

  // The rebuild resolves memory and the workspace before the tools; the tools function then writes the
  // route, so the tools resolve their own after it, as they did at run start, and the tool executes
  // with the step's workspace.
  it.each([{ modelList: false }, { modelList: true }])(
    'gives a cold tool step what the tools got at run start (model list: $modelList)',
    async ({ modelList }) => {
      const { calls, toolMemory, toolWorkspace, workspaceResolutions } = await routedRun('model', { modelList });
      expect(calls).toEqual(['A:primary', 'B:primary']);
      expect(toolMemory).toEqual(['B:routed']);
      expect(toolWorkspace).toEqual(['B:primary']);
      expect(workspaceResolutions).toContain('B:routed');
    },
    30_000,
  );

  // B's tool step builds the tools cold and its model step completes that build: it resolves the model
  // and model list from the run's snapshot, which no `tools` function has written. The tool step's build
  // resolved its model after the write, so it recorded the routed one. When tool sources cannot tell the
  // two apart, the model step completes; when they can, it refuses the tools and rebuilds in full. Either
  // way it runs on the primary model.
  it.each([
    { modelList: false, routedModelId: undefined, toolsCallsOnB: 1 },
    { modelList: true, routedModelId: undefined, toolsCallsOnB: 1 },
    { modelList: false, routedModelId: 'routed-model-id', toolsCallsOnB: 2 },
    { modelList: true, routedModelId: 'routed-model-id', toolsCallsOnB: 2 },
  ])(
    'runs a model step that follows a cold tool step on the model the run started with (model list: $modelList, routed model id: $routedModelId)',
    async ({ modelList, routedModelId, toolsCallsOnB }) => {
      const { calls, toolsCalls } = await routedRun('model', { modelList, routedModelId });
      expect(calls).toEqual(['A:primary', 'B:primary']);
      expect(toolsCalls.filter(host => host === 'B')).toHaveLength(toolsCallsOnB);
    },
    30_000,
  );
});
