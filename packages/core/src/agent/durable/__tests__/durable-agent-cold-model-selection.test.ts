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
import { AgentController } from '../../../agent-controller/agent-controller';
import { InMemoryServerCache } from '../../../cache';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import type { Processor } from '../../../processors';
import { RequestContext } from '../../../request-context';
import { InMemoryStore } from '../../../storage/mock';
import { createTool, webSearchTool } from '../../../tools';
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

/**
 * The first call of the run asks for the tool; every later call answers. Each call records `label`, and
 * its prompt in `prompts` when given.
 */
function scriptedModel(
  calls: string[],
  label: string,
  gate: Gate,
  host: string,
  provider?: string,
  prompts?: string[],
) {
  return new MockLanguageModelV2({
    ...(provider ? { provider } : {}),
    doStream: async ({ prompt }) => {
      calls.push(label);
      prompts?.push(JSON.stringify(prompt));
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
 * @param webSearch - The tools include the web search tool, which tool assembly builds for the
 * model's provider: OpenAI's for the primary model, Anthropic's for the routed one
 * @param routedInstruction - The agent's input processors add an instruction to every prompt only when
 * the request context holds the route the tools function writes
 * @param callOutputProcessors - The call replaces the output processors, so cold tool steps rebuild no
 * processors and a model step after them resolves the input processors when it completes their build
 * @returns The model calls (`host:model`), the memory and workspace each tool call received
 * (`host:memory`, `host:workspace`), the route each workspace resolution saw (`host:route`), the
 * web search tool each tool assembly built (`host:tool id`), the hosts of the `tools` function's calls,
 * and each model call's prompt
 * @param routeIn - Who sets the route: the agent's `tools` function, or its `defaultOptions` function,
 * which runs before anything resolves and sets it to a function the run's saved context cannot carry
 * @param callContext - With the defaults routing, whether the call passes its own request context;
 * without one, run start evaluates the defaults on a context of their own
 */
async function routedRun(
  gateAt: Gate['at'],
  {
    modelList = false,
    webSearch = false,
    routedInstruction = false,
    callOutputProcessors = false,
    routeIn = 'tools',
    callContext = true,
  }: {
    modelList?: boolean;
    webSearch?: boolean;
    routedInstruction?: boolean;
    callOutputProcessors?: boolean;
    routeIn?: 'tools' | 'defaults';
    callContext?: boolean;
  } = {},
) {
  const defaultsEvaluated: string[] = [];
  const ROUTE = () => 'routed';
  const calls: string[] = [];
  const prompts: string[] = [];
  const webSearchBuilt: string[] = [];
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
      primary: scriptedModel(calls, `${host}:primary`, gate, host, webSearch ? 'openai' : undefined, prompts),
      routed: scriptedModel(calls, `${host}:routed`, gate, host, webSearch ? 'anthropic' : undefined, prompts),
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
    const routed = (requestContext: { get: (key: string) => unknown }) =>
      requestContext.get('route') === 'from-tools' || requestContext.get('route') === ROUTE;
    const instruction: Processor = {
      id: 'routed-instruction',
      processInputStep: async ({ systemMessages }) => ({
        systemMessages: [...systemMessages, { role: 'system', content: ROUTED_INSTRUCTION }],
      }),
    };
    const agent = new Agent({
      id: 'cold-route-agent',
      name: 'Cold Route Agent',
      instructions: 'Answer.',
      ...(routedInstruction
        ? { inputProcessors: ({ requestContext }) => (routed(requestContext) ? [instruction] : []) }
        : {}),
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
      ...(routeIn === 'defaults'
        ? {
            defaultOptions: ({
              requestContext,
            }: {
              requestContext: { set: (key: string, value: unknown) => void };
            }) => {
              defaultsEvaluated.push(host);
              requestContext.set('route', ROUTE);
              return {};
            },
          }
        : {}),
      tools: ({ requestContext }) => {
        toolsCalls.push(host);
        if (routeIn === 'tools') requestContext.set('route', 'from-tools');
        return {
          ...(webSearch ? { web_search: webSearchTool } : {}),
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
    // Preparation, the model step's rebuild and the tool step's rebuild each assemble the tools here.
    const assemble = agent.getToolsForExecution.bind(agent);
    agent.getToolsForExecution = (async (assembly: Parameters<typeof assemble>[0]) => {
      const tools = await assemble(assembly);
      if (webSearch) webSearchBuilt.push(`${host}:${(tools.web_search as { id?: string } | undefined)?.id}`);
      return tools;
    }) as typeof agent.getToolsForExecution;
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
    ...(callOutputProcessors
      ? { outputProcessors: [{ id: 'pass-through', processOutputResult: ({ messages }) => messages }] }
      : {}),
    // The call's own context: without one, the call evaluates the defaults on a context of their own.
    ...(routeIn === 'defaults' && callContext ? { requestContext: new RequestContext() } : {}),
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
  return {
    calls,
    toolMemory,
    toolWorkspace,
    workspaceResolutions,
    webSearchBuilt,
    toolsCalls,
    prompts,
    defaultsEvaluated,
  };
}

const ROUTED_INSTRUCTION = 'Answer in the routed mode.';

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

  // A `defaultOptions` function runs before anything resolves at run start, so everything is routed.
  // A worker new to the run evaluates the defaults before its lookups too.
  it('runs one instance on what a defaultOptions function routes to', async () => {
    const { calls, toolMemory, toolWorkspace } = await routedRun('none', { routeIn: 'defaults' });
    expect(calls).toEqual(['A:routed', 'A:routed']);
    expect(toolMemory).toEqual(['A:routed']);
    expect(toolWorkspace).toEqual(['A:routed']);
  }, 30_000);

  it.each(['tool', 'model'] as const)(
    'gives a worker new to the run what a defaultOptions function routes to (gate in the %s call)',
    async gateAt => {
      const { calls, toolMemory, toolWorkspace, defaultsEvaluated } = await routedRun(gateAt, {
        routeIn: 'defaults',
      });
      expect(calls).toEqual(['A:routed', 'B:routed']);
      const host = gateAt === 'tool' ? 'A' : 'B';
      expect(toolMemory).toEqual([`${host}:routed`]);
      expect(toolWorkspace).toEqual([`${host}:routed`]);
      // Once per cold rebuild on B: the answer step's, and with the gate in the model call the tool
      // step's too. Tool assembly takes them from the rebuild instead of evaluating them again.
      expect(defaultsEvaluated.filter(evaluated => evaluated === 'B')).toHaveLength(gateAt === 'tool' ? 1 : 2);
    },
    30_000,
  );

  // Without a context of its own, the call evaluates the defaults on a fresh one, so their route never
  // reaches the run. A worker new to the run evaluates them the same way.
  it.each(['none', 'tool', 'model'] as const)(
    'runs on the unrouted model, memory and workspace when the call passed no context (gate: %s)',
    async gateAt => {
      const { calls, toolMemory, toolWorkspace, defaultsEvaluated } = await routedRun(gateAt, {
        routeIn: 'defaults',
        callContext: false,
      });
      const second = gateAt === 'none' ? 'A' : 'B';
      expect(calls).toEqual(['A:primary', `${second}:primary`]);
      const host = gateAt === 'model' ? 'B' : 'A';
      expect(toolMemory).toEqual([`${host}:primary`]);
      expect(toolWorkspace).toEqual([`${host}:primary`]);
      // Once per cold rebuild on B: tool assembly takes them from the rebuild. Evaluated again there,
      // on the run's context, they would run twice and route the tools.
      const rebuilds = { none: 0, tool: 1, model: 2 }[gateAt];
      expect(defaultsEvaluated.filter(evaluated => evaluated === 'B')).toHaveLength(rebuilds);
    },
    30_000,
  );

  // Preparation builds the model's tools for the model it resolved before the tools function wrote
  // the route. A cold tool step resolves the model before the tools function too, so its web search
  // tool is the primary model's, as at run start. B's model step then resolves the same primary model
  // (and model list) from the run's snapshot, so the tools fit it: it completes the tool step's build
  // instead of building the tools again.
  it.each([{ modelList: false }, { modelList: true }])(
    "builds a cold tool step's web search tool for the model the run started with, and the model step keeps it (model list: $modelList)",
    async ({ modelList }) => {
      const { calls, webSearchBuilt, toolsCalls } = await routedRun('model', { modelList, webSearch: true });
      expect(calls).toEqual(['A:primary', 'B:primary']);
      // Preparation on A, then B's tool step; B's model step assembles nothing.
      expect(webSearchBuilt).toEqual(['A:openai.web_search', 'B:openai.web_search']);
      expect(toolsCalls).toEqual(['A', 'B']);
    },
    30_000,
  );

  // Preparation resolves the input processors before the tools function writes the route, so the run
  // starts without the instruction. With the call's own output processors a cold tool step rebuilds no
  // processors, and B's model step resolves the input processors when it completes that build. It must
  // resolve them on the run's saved context, as preparation did, not on the context the tools function
  // wrote to: the run keeps the input processors it started with.
  it.each([
    { where: 'on one instance', gateAt: 'none' as const },
    { where: 'when a model step completes a cold tool step’s build', gateAt: 'model' as const },
  ])(
    'resolves the input processors on the run’s saved context, not the one the tools function wrote ($where)',
    async ({ gateAt }) => {
      const { prompts, toolsCalls } = await routedRun(gateAt, { routedInstruction: true, callOutputProcessors: true });
      expect(prompts).toHaveLength(2);
      for (const prompt of prompts) expect(prompt).not.toContain(ROUTED_INSTRUCTION);
      // Completion, not a full rebuild: B ran the tools function once, for its tool step.
      expect(toolsCalls).toEqual(gateAt === 'model' ? ['A', 'B'] : ['A']);
    },
    30_000,
  );
});

/**
 * The same handoff for an agent run by an AgentController whose `tools` callback sets the route. The
 * controller builds its toolsets before the run's preparation, so at run start every resolver sees the
 * route. The route is a function, which the run's request-context snapshot cannot carry, so a worker
 * new to the run has it only once it rebuilds the controller's toolsets.
 * @returns What the model, memory and workspace functions resolved on each host, in call order
 * (`host:resource:route`), and the model each call ran on and the memory and workspace the tool got
 */
async function controllerRoutedRun(gateAt: 'model' | 'tool') {
  const calls: string[] = [];
  const toolGot: string[] = [];
  const resolutions: string[] = [];
  const basePath = await mkdtemp(join(tmpdir(), 'cold-controller-route-'));
  cleanup.push(() => rm(basePath, { recursive: true, force: true }));
  const storage = new InMemoryStore();
  const pubsub = new JsonEventEmitterPubSub();
  const cache = new InMemoryServerCache();
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => (entered = resolve));
  const gate: Gate = { at: gateAt, entered, released: new Promise<void>(resolve => (release = resolve)) };
  const ROUTE = () => 'routed';

  const instance = (host: string) => {
    const models = {
      primary: scriptedModel(calls, `${host}:primary`, gate, host),
      routed: scriptedModel(calls, `${host}:routed`, gate, host),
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
    const route = (resource: string, requestContext: { get: (key: string) => unknown }) => {
      const value = requestContext.get('route') === ROUTE ? 'routed' : 'primary';
      resolutions.push(`${host}:${resource}:${value}`);
      return value;
    };
    const agent = new Agent({
      id: 'cold-controller-agent',
      name: 'Cold Controller Agent',
      instructions: 'Answer.',
      model: ({ requestContext }) => models[route('model', requestContext)],
      memory: ({ requestContext }) => memories[route('memory', requestContext)],
      workspace: ({ requestContext }) => workspaces[route('workspace', requestContext)],
      durable: { executionEngine: 'evented' },
    });
    const controller = new AgentController({
      id: 'cold-controller',
      // Auto-approve, so the tool runs without pausing the run for an approval.
      initialState: { yolo: true },
      modes: [{ id: 'build', name: 'Build', default: true, agent, defaultModelId: 'mock/primary' }],
      tools: ({ requestContext }) => {
        requestContext.set('route', ROUTE);
        return {
          lookup: createTool({
            id: 'lookup',
            description: 'Look up the city.',
            inputSchema: z.object({}),
            execute: async (_input, context) => {
              toolGot.push(
                `${host}:${context?.memory === memories.routed ? 'routed' : 'primary'}:${context?.workspace?.id}`,
              );
              if (gate.at === 'tool' && host === 'A') {
                gate.entered();
                await gate.released;
              }
              return { city: 'Paris' };
            },
          }),
        };
      },
    });
    const mastra = new Mastra({
      agents: { 'cold-controller-agent': agent },
      agentControllers: { controller },
      storage,
      pubsub,
      cache,
      logger: false,
    });
    cleanup.push(() => mastra.shutdown());
    return { mastra, controller };
  };
  const a = instance('A');
  const b = instance('B');
  await a.controller.init();
  await b.controller.init();
  await a.mastra.startWorkers();
  await b.mastra.startWorkers();
  const session = await a.controller.createSession({ id: 'session', ownerId: 'owner', resourceId: 'resource' });
  await session.thread.create();
  resolutions.length = 0;

  const sent = session.sendMessage({ content: 'Where?' });
  await started;
  const unsubscribe = vi.spyOn(pubsub, 'unsubscribe');
  const stopped = a.mastra.stopWorkers({ drainTimeout: 10_000 });
  await vi.waitFor(() => expect(unsubscribe.mock.calls.some(([topic]) => topic === 'workflows')).toBe(true));
  release();
  await stopped;
  await sent;
  return { calls, toolGot, resolutions };
}

describe('a cold rebuild of a controller run whose controller tools callback sets the route', () => {
  // The run starts on the routed model, memory and workspace. A worker new to the run restores the
  // controller's toolsets, which sets the route again, before it resolves any of them.
  it.each(['tool', 'model'] as const)(
    'resolves the routed model, memory and workspace on a worker new to the run (gate in the %s call)',
    async gateAt => {
      const { calls, toolGot, resolutions } = await controllerRoutedRun(gateAt);
      expect(calls).toEqual(['A:routed', 'B:routed']);
      expect(toolGot).toEqual([gateAt === 'tool' ? 'A:routed:routed' : 'B:routed:routed']);
      // What the run state holds is the last resolution on each host. (Restoring the controller's
      // session on B reads the thread through memory before any toolsets exist; that read is not the
      // run's memory.)
      const last = (host: string, resource: string) =>
        resolutions.filter(resolution => resolution.startsWith(`${host}:${resource}:`)).at(-1);
      for (const host of ['A', 'B']) {
        for (const resource of ['model', 'memory', 'workspace']) {
          expect(last(host, resource)).toBe(`${host}:${resource}:routed`);
        }
      }
      // The callback wrote before the rebuild's lookups, so tool assembly keeps what they resolved: one
      // memory and one workspace resolution on B. With the gate in the tool call it is the answer step's
      // full rebuild; with the gate in the model call it is the tool step's, and the answer step completes
      // that build with its memory and workspace.
      for (const resource of ['memory', 'workspace']) {
        expect(resolutions.filter(resolution => resolution === `B:${resource}:routed`)).toHaveLength(1);
      }
    },
    30_000,
  );
});
