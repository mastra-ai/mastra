import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { LanguageModelV2 } from '@ai-sdk/provider-v5';
import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import type { MastraBrowser } from '../../browser';
import { BrowserContextProcessor } from '../../browser/processor';
import type { BrowserContext } from '../../browser/processor';
import { EventEmitterPubSub } from '../../events/event-emitter';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { SpanType } from '../../observability';
import type { Processor } from '../../processors';
import { RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage';
import { createTool } from '../../tools';
import { LocalFilesystem, Workspace } from '../../workspace';
import { Agent } from '../agent';
import { createDurableAgent } from './create-durable-agent';
import { prepareForDurableExecution } from './preparation';

function createTextModel() {
  return new MockLanguageModelV2({
    doGenerate: async () => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      finishReason: 'stop',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      content: [{ type: 'text', text: 'ok' }],
      warnings: [],
    }),
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: 'stream-start', warnings: [] },
        { type: 'response-metadata', id: 'id-0', modelId: 'mock-model-id', timestamp: new Date(0) },
        { type: 'text-start', id: 'text-1' },
        { type: 'text-delta', id: 'text-1', delta: 'ok' },
        { type: 'text-end', id: 'text-1' },
        { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
      ]),
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
    }),
  });
}

// Marks the request a resolver call belongs to, so calls Mastra makes while registering the agent
// (with a fresh context) are not counted.
const PROBE_KEY = 'preparation-probe';

// Workspace factory calls of two overlapping preparations with the memo off: 6 per preparation.
// Before preparation scopes it was 7; tool assembly has since resolved the workspace once
// instead of once per source that uses it.
const OVERLAPPING_FACTORY_CALLS_ON_MAIN = 12;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => (resolve = done));
  return { promise, resolve };
}

/** Lets every pending promise chain settle, so a rejection raised before it has reached its awaiter. */
const drainPendingPromises = () => new Promise<void>(resolve => setImmediate(resolve));

/**
 * Holds each named caller until every name has arrived, then lets them all through. When not all
 * of them arrived once the pending promises after the first arrival drained, it lets them through
 * anyway, so resolvers that run one after another fail the test's check of `startedBeforeRelease`
 * instead of waiting for each other forever.
 */
function createLatch(names: string[]) {
  const arrived = new Set<string>();
  const open = deferred();
  let startedBeforeRelease: Set<string> | undefined;
  const release = () => {
    startedBeforeRelease ??= new Set(arrived);
    open.resolve();
  };
  return {
    get startedBeforeRelease() {
      return startedBeforeRelease;
    },
    arrive: async (name: string) => {
      if (arrived.size === 0) void drainPendingPromises().then(release);
      arrived.add(name);
      if (names.every(expected => arrived.has(expected))) release();
      await open.promise;
    },
  };
}

/** Runs `run` and returns every rejection that went unhandled while it ran. */
async function collectUnhandledRejections(run: () => Promise<void>) {
  const unhandled: unknown[] = [];
  const listener = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', listener);
  try {
    await run();
    await drainPendingPromises();
  } finally {
    process.off('unhandledRejection', listener);
  }
  return unhandled;
}

describe('durable preparation', () => {
  let basePath: string;

  beforeEach(async () => {
    basePath = await mkdtemp(join(tmpdir(), 'durable-preparation-'));
  });

  afterEach(async () => {
    await rm(basePath, { recursive: true, force: true });
  });

  /**
   * An agent whose workspace, memory and input processors are all functions of the request,
   * registered with Mastra so the workspace and memory side effects run as in an application.
   */
  function createDynamicAgent({
    durable = false,
    withMemory = true,
    processorWritesContext = false,
  }: { durable?: boolean; withMemory?: boolean; processorWritesContext?: boolean } = {}) {
    const calls = { workspace: 0, memory: 0, inputProcessors: 0 };
    // Set by a test whose preparation builds its own request context, so no probe can be placed on it.
    const window = { countEveryContext: false };
    const counted = (requestContext: RequestContext) =>
      window.countEveryContext || requestContext.get(PROBE_KEY) !== undefined;
    const workspace = new Workspace({ id: 'dynamic-workspace', filesystem: new LocalFilesystem({ basePath }) });
    const memory = new MockMemory();
    const marker: Processor = {
      id: 'marker',
      processInput: async ({ messages, requestContext }) => {
        if (processorWritesContext) requestContext?.set('marker-ran', true);
        return messages;
      },
    };

    const agent = new Agent({
      id: 'dynamic-agent',
      name: 'Dynamic Agent',
      instructions: 'You are a helpful assistant.',
      model: createTextModel() as LanguageModelV2,
      workspace: ({ requestContext }) => {
        if (counted(requestContext)) calls.workspace++;
        return workspace;
      },
      ...(withMemory
        ? {
            memory: ({ requestContext }: { requestContext: RequestContext }) => {
              if (counted(requestContext)) calls.memory++;
              return memory;
            },
          }
        : {}),
      inputProcessors: ({ requestContext }) => {
        if (counted(requestContext)) calls.inputProcessors++;
        return [marker];
      },
    });
    const durableAgent = durable ? createDurableAgent({ agent, pubsub: new EventEmitterPubSub() }) : undefined;
    const mastra = new Mastra({
      logger: false,
      agents: { agent: (durableAgent ?? agent) as Agent },
      storage: new InMemoryStore(),
    });

    return { agent, durableAgent, mastra, memory, calls, window };
  }

  function probeContext() {
    const requestContext = new RequestContext();
    requestContext.set(PROBE_KEY, true);
    return requestContext;
  }

  const memoryOptions = { thread: 'thread-1', resource: 'resource-1' };
  // Identity scopes in place of `memory`, as the Inngest agent passes them. Preparation resolves
  // them itself and continues on a derived copy of the request context.
  const scopedOptions = { scopes: ['resource:resource-1', 'thread:thread-1'] };

  const callers: Array<{
    caller: string;
    durable?: boolean;
    prepare: (setup: ReturnType<typeof createDynamicAgent>) => Promise<unknown>;
  }> = [
    {
      caller: 'an Agent passed to prepareForDurableExecution',
      prepare: ({ agent, mastra }) =>
        prepareForDurableExecution({
          agent,
          mastra,
          messages: 'Hello',
          requestContext: probeContext(),
          options: { memory: memoryOptions },
        }),
    },
    {
      caller: 'DurableAgent.prepare()',
      durable: true,
      prepare: ({ durableAgent }) =>
        durableAgent!.prepare('Hello', { requestContext: probeContext(), memory: memoryOptions }),
    },
    {
      // Preparation calls the getters on what it is given, so the DurableAgent must hand the
      // scope to the agent its getters forward to.
      caller: 'a DurableAgent passed to prepareForDurableExecution',
      durable: true,
      prepare: ({ durableAgent, mastra }) =>
        prepareForDurableExecution({
          agent: durableAgent as unknown as Agent,
          mastra,
          messages: 'Hello',
          requestContext: probeContext(),
          options: { memory: memoryOptions },
        }),
    },
    {
      caller: 'a caller that leaves scopes to preparation',
      prepare: ({ agent, mastra }) =>
        prepareForDurableExecution({
          agent,
          mastra,
          messages: 'Hello',
          requestContext: probeContext(),
          options: scopedOptions,
          optionsAreResolved: true,
        }),
    },
    {
      caller: 'a caller that passes no request context',
      prepare: async ({ agent, mastra, window }) => {
        window.countEveryContext = true;
        try {
          return await prepareForDurableExecution({
            agent,
            mastra,
            messages: 'Hello',
            options: scopedOptions,
            optionsAreResolved: true,
          });
        } finally {
          window.countEveryContext = false;
        }
      },
    },
  ];

  it.each(callers)(
    'runs each dynamic resolver again only after the request context changed or input processors ran, for $caller',
    async ({ durable, prepare }) => {
      const setup = createDynamicAgent({ durable });

      await prepare(setup);

      // Before preparation scopes: workspace 7, memory 10, inputProcessors 3. The workspace and
      // memory resolve before preparation sets `MastraMemory`, after it, and after input
      // processors; the input-processor callback first runs after `MastraMemory` is set, and
      // once more after input processors.
      expect(setup.calls).toEqual({ workspace: 3, memory: 3, inputProcessors: 2 });
    },
  );

  it.each([
    // No memory: preparation never writes the context, so one resolution serves everything before
    // input processors and one everything after them.
    {
      agentShape: 'without memory',
      options: { withMemory: false },
      expected: { workspace: 2, memory: 0, inputProcessors: 2 },
    },
    // Tool assembly resolves each function again after input processors, whether or not they wrote.
    {
      agentShape: 'with an input processor that writes the context',
      options: { processorWritesContext: true },
      expected: { workspace: 3, memory: 3, inputProcessors: 2 },
    },
  ])('counts the resolver calls of one preparation for an agent $agentShape', async ({ options, expected }) => {
    const setup = createDynamicAgent(options);

    await prepareForDurableExecution({
      agent: setup.agent,
      mastra: setup.mastra,
      messages: 'Hello',
      requestContext: probeContext(),
      options: { memory: memoryOptions },
    });

    expect(setup.calls).toEqual(expected);
  });

  it('prepares a run whose request context is behind a Proxy', async () => {
    const setup = createDynamicAgent();
    // Forwards everything, so every method runs with the proxy as `this`.
    const requestContext = new Proxy(probeContext(), { get: (target, prop) => Reflect.get(target, prop) });

    const { registryEntry } = await prepareForDurableExecution({
      agent: setup.agent,
      mastra: setup.mastra,
      messages: 'Hello',
      requestContext,
      options: { memory: memoryOptions },
    });

    expect(registryEntry.memory).toBe(setup.memory);
    expect(setup.calls).toEqual({ workspace: 3, memory: 3, inputProcessors: 2 });
  });

  it('gives the input and the LLM-request lanes the same instances of the configured processors', async () => {
    // A processor that keeps state per instance must see processInput and processLLMRequest on one object.
    const instancesThatRanInput: Processor[] = [];
    class RecordingProcessor implements Processor {
      readonly id = 'recording';
      async processInput({ messages }: { messages: any }) {
        instancesThatRanInput.push(this);
        return messages;
      }
    }
    const agent = new Agent({
      id: 'recording-agent',
      name: 'Recording Agent',
      instructions: 'You are a helpful assistant.',
      model: createTextModel() as LanguageModelV2,
      inputProcessors: () => [new RecordingProcessor()],
    });

    const { registryEntry } = await prepareForDurableExecution({ agent, messages: 'Hello' });

    expect(instancesThatRanInput).toHaveLength(1);
    const llmRequestLane = registryEntry.llmRequestInputProcessors!.filter(processor => processor.id === 'recording');
    expect(llmRequestLane).toHaveLength(1);
    expect(llmRequestLane[0]).toBe(instancesThatRanInput[0]);
  });

  it('resolves processor lookups afresh while input processors run, as before', async () => {
    const lookups: Array<{ foundItself: boolean; ids: string[] }> = [];
    class LookupProcessor implements Processor {
      readonly id = 'lookup';
      async processInput({ messages, requestContext }: { messages: any; requestContext?: RequestContext }) {
        const found = await agent.resolveProcessorById('lookup', requestContext);
        const { inputProcessorIds } = await agent.getConfiguredProcessorIds(requestContext);
        lookups.push({ foundItself: found === this, ids: inputProcessorIds });
        return messages;
      }
    }
    const agent: Agent = new Agent({
      id: 'lookup-agent',
      name: 'Lookup Agent',
      instructions: 'You are a helpful assistant.',
      model: createTextModel() as LanguageModelV2,
      inputProcessors: () => [new LookupProcessor()],
    });

    await prepareForDurableExecution({ agent, messages: 'Hello' });

    // The memo is off while input processors run, and the callback builds new instances on every
    // call, so the lookup gets a fresh instance, as on main.
    expect(lookups).toEqual([{ foundItself: false, ids: ['lookup'] }]);
  });

  it('shares the configured processors with processor lookups made during tool assembly', async () => {
    let callbackCalls = 0;
    const lookups: string[] = [];
    const agent: Agent = new Agent({
      id: 'tool-lookup-agent',
      name: 'Tool Lookup Agent',
      instructions: 'You are a helpful assistant.',
      model: createTextModel() as LanguageModelV2,
      inputProcessors: () => {
        callbackCalls++;
        return [{ id: 'lookup', processInput: async ({ messages }) => messages }];
      },
      // Tool assembly runs after input processors; with the context unchanged, its lookups share
      // the callback result the processor lists were built from.
      tools: async ({ requestContext }) => {
        const found = await agent.resolveProcessorById('lookup', requestContext);
        const { inputProcessorIds } = await agent.getConfiguredProcessorIds(requestContext);
        lookups.push(found?.id ?? 'none', ...inputProcessorIds);
        return {};
      },
    });

    await prepareForDurableExecution({ agent, messages: 'Hello' });

    expect(lookups).toEqual(['lookup', 'lookup']);
    // Once for the processor lists, once after input processors, which the tools function's
    // lookups and the rest of tool assembly share.
    expect(callbackCalls).toBe(2);
  });

  // A function can fail by throwing or, as most application resolvers do, by returning a promise
  // that rejects. Only a rejected promise reaches the memo, so both shapes are covered.
  const flakyResolverCases = (['workspace', 'memory', 'inputProcessors'] as const).flatMap(resolver =>
    (['throws', 'rejects'] as const).map(failure => ({ resolver, failure })),
  );

  it.each(flakyResolverCases)('runs the $resolver function again after it $failure', async ({ resolver, failure }) => {
    const workspace = new Workspace({ id: 'flaky-workspace', filesystem: new LocalFilesystem({ basePath }) });
    const memory = new MockMemory();
    const processors: Processor[] = [{ id: 'marker', processInput: async ({ messages }) => messages }];
    const value = { workspace, memory, inputProcessors: processors }[resolver];
    let attempts = 0;
    // Fails on the first call of each round, then returns the value.
    const flaky = () => {
      attempts++;
      const fail = attempts === 1;
      if (failure === 'throws') {
        if (fail) throw new Error(`${resolver} unavailable`);
        return value;
      }
      return fail ? Promise.reject(new Error(`${resolver} unavailable`)) : Promise.resolve(value);
    };
    const agent = new Agent({
      id: 'flaky-agent',
      name: 'Flaky Agent',
      instructions: 'You are a helpful assistant.',
      model: createTextModel() as LanguageModelV2,
      [resolver]: flaky,
    } as ConstructorParameters<typeof Agent>[0]);
    const resolve = (requestContext: RequestContext): Promise<unknown> =>
      resolver === 'workspace'
        ? agent.getWorkspace({ requestContext })
        : resolver === 'memory'
          ? agent.getMemory({ requestContext })
          : agent.listConfiguredInputProcessors(requestContext);
    const requestContext = new RequestContext();

    // The first site to resolve it fails the preparation, as it did before scopes.
    await expect(prepareForDurableExecution({ agent, messages: 'Hello', requestContext })).rejects.toThrow(
      `${resolver} unavailable`,
    );
    await expect(prepareForDurableExecution({ agent, messages: 'Hello', requestContext })).resolves.toBeDefined();

    // Inside one scope, the next site after a rejection runs the function again.
    attempts = 0;
    const closeScope = agent.__openPreparationScope(requestContext);
    try {
      await expect(resolve(requestContext)).rejects.toThrow(`${resolver} unavailable`);
      await expect(resolve(requestContext)).resolves.toBe(value);
      await expect(resolve(requestContext)).resolves.toBe(value);
    } finally {
      closeScope();
    }
    expect(attempts).toBe(2);
  });

  it('resolves again for each preparation on a request context reused and changed between them', async () => {
    const tenants = ['a', 'b'] as const;
    const workspaces = Object.fromEntries(
      tenants.map(tenant => [
        tenant,
        new Workspace({ id: `workspace-${tenant}`, filesystem: new LocalFilesystem({ basePath }) }),
      ]),
    );
    const memories = Object.fromEntries(tenants.map(tenant => [tenant, new MockMemory()]));
    const tenantOf = (requestContext: RequestContext) => requestContext.get('tenant') as (typeof tenants)[number];
    const agent = new Agent({
      id: 'tenant-agent',
      name: 'Tenant Agent',
      instructions: 'You are a helpful assistant.',
      model: createTextModel() as LanguageModelV2,
      workspace: ({ requestContext }) => workspaces[tenantOf(requestContext)],
      memory: ({ requestContext }) => memories[tenantOf(requestContext)]!,
      inputProcessors: ({ requestContext }) => [
        { id: `tenant-${tenantOf(requestContext)}`, processInput: async ({ messages }) => messages },
      ],
    });
    const requestContext = new RequestContext();

    requestContext.set('tenant', 'a');
    const first = await prepareForDurableExecution({ agent, messages: 'Hello', requestContext });
    requestContext.set('tenant', 'b');
    const second = await prepareForDurableExecution({ agent, messages: 'Hello', requestContext });

    const tenantProcessorIds = (entry: typeof first.registryEntry) =>
      entry.llmRequestInputProcessors!.map(processor => processor.id).filter(id => id.startsWith('tenant-'));
    expect(first.registryEntry.workspace).toBe(workspaces.a);
    expect(first.registryEntry.memory).toBe(memories.a);
    expect(tenantProcessorIds(first.registryEntry)).toEqual(['tenant-a']);
    expect(second.registryEntry.workspace).toBe(workspaces.b);
    expect(second.registryEntry.memory).toBe(memories.b);
    expect(tenantProcessorIds(second.registryEntry)).toEqual(['tenant-b']);
  });

  /**
   * Runs two preparations on one request context so that they overlap for certain: the first one's
   * workspace factory waits until the second one has resolved its instructions, and the second one's
   * input processor waits until the first one has finished.
   */
  async function prepareTwiceOverlapping() {
    const secondPreparationStarted = deferred();
    const firstPreparationDone = deferred();
    let factoryCalls = 0;
    let instructionCalls = 0;
    const selfLookups: boolean[] = [];
    class HoldSecond implements Processor {
      readonly id = 'hold-second';
      // Holds the second preparation until the first one has finished and closed its scope, then
      // looks itself up, which is when one preparation's state could leak into the other's.
      async processInput({ messages, requestContext }: { messages: any; requestContext?: RequestContext }) {
        if (JSON.stringify(messages).includes('second turn')) {
          await firstPreparationDone.promise;
          selfLookups.push((await agent.resolveProcessorById('hold-second', requestContext)) === this);
        }
        return messages;
      }
    }
    const agent: Agent = new Agent({
      id: 'concurrent-agent',
      name: 'Concurrent Agent',
      // Each preparation reads its instructions once, after its scope is open and before it resolves the workspace.
      instructions: () => {
        instructionCalls++;
        if (instructionCalls === 2) secondPreparationStarted.resolve();
        return 'You are a helpful assistant.';
      },
      model: createTextModel() as LanguageModelV2,
      // The first resolution waits until the second preparation has opened its scope.
      workspace: async () => {
        factoryCalls++;
        if (factoryCalls === 1) await secondPreparationStarted.promise;
        return new Workspace({ id: `workspace-${factoryCalls}`, filesystem: new LocalFilesystem({ basePath }) });
      },
      inputProcessors: () => [new HoldSecond()],
    });
    const requestContext = new RequestContext();

    await Promise.all([
      prepareForDurableExecution({ agent, messages: 'first turn', requestContext }).finally(() =>
        firstPreparationDone.resolve(),
      ),
      prepareForDurableExecution({ agent, messages: 'second turn', requestContext }),
    ]);

    return {
      agent,
      requestContext,
      selfLookups,
      factoryCalls: () => factoryCalls,
      resetFactoryCalls: () => (factoryCalls = 0),
    };
  }

  it('resolves at every site, as before, while two preparations overlap on one request context', async () => {
    const overlap = await prepareTwiceOverlapping();

    // Nothing is cached while they overlap: the factory runs at every site, and a processor
    // looking itself up after the other preparation finished gets a new instance, as on main.
    expect(overlap.factoryCalls()).toBe(OVERLAPPING_FACTORY_CALLS_ON_MAIN);
    expect(overlap.selfLookups).toEqual([false]);
  });

  it('memoizes again once overlapping preparations on a request context have closed', async () => {
    const overlap = await prepareTwiceOverlapping();
    overlap.resetFactoryCalls();

    await prepareForDurableExecution({
      agent: overlap.agent,
      messages: 'third turn',
      requestContext: overlap.requestContext,
    });

    // This agent has no memory, so preparation never writes the context: once before input
    // processors, once after them.
    expect(overlap.factoryCalls()).toBe(2);
  });

  it('closes the scope of a preparation that fails after resolving', async () => {
    const tenants = ['a', 'b'] as const;
    const workspaces = Object.fromEntries(
      tenants.map(tenant => [
        tenant,
        new Workspace({ id: `workspace-${tenant}`, filesystem: new LocalFilesystem({ basePath }) }),
      ]),
    );
    const memories = Object.fromEntries(tenants.map(tenant => [tenant, new MockMemory()]));
    const tenantOf = (requestContext: RequestContext) => requestContext.get('tenant') as (typeof tenants)[number];
    const calls = { workspace: 0, memory: 0 };
    const agent = new Agent({
      id: 'failing-agent',
      name: 'Failing Agent',
      instructions: 'You are a helpful assistant.',
      model: createTextModel() as LanguageModelV2,
      workspace: ({ requestContext }) => {
        calls.workspace++;
        return workspaces[tenantOf(requestContext)];
      },
      memory: ({ requestContext }) => {
        calls.memory++;
        return memories[tenantOf(requestContext)]!;
      },
      // Fails tenant a's preparation after its workspace and memory were resolved.
      inputProcessors: [
        {
          id: 'reject-tenant-a',
          processInput: async ({ messages, requestContext }) => {
            if (requestContext && tenantOf(requestContext) === 'a') throw new Error('rejected for tenant a');
            return messages;
          },
        },
      ],
    });
    const requestContext = new RequestContext();

    requestContext.set('tenant', 'a');
    await expect(
      prepareForDurableExecution({ agent, messages: 'Hello', requestContext, options: { memory: memoryOptions } }),
    ).rejects.toThrow('Input processor error');

    // With the context left as the failed preparation left it, a memo that outlived the
    // preparation would answer these calls. Each one runs the function, so the scope is closed.
    calls.workspace = 0;
    calls.memory = 0;
    await agent.getWorkspace({ requestContext });
    await agent.getWorkspace({ requestContext });
    await agent.getMemory({ requestContext });
    await agent.getMemory({ requestContext });
    expect(calls).toEqual({ workspace: 2, memory: 2 });

    requestContext.set('tenant', 'b');
    const { registryEntry } = await prepareForDurableExecution({
      agent,
      messages: 'Hello',
      requestContext,
      options: { memory: memoryOptions },
    });

    expect(registryEntry.workspace).toBe(workspaces.b);
    expect(registryEntry.memory).toBe(memories.b);
  });

  // An input processor can route the request, for example to another tenant, by writing the
  // context key that the workspace or memory function reads. The instructions and processors
  // resolved before it keep the first choice; the tools assembled after it follow the new one.
  const routeToTenantB: Processor = {
    id: 'route-to-tenant-b',
    processInput: async ({ messages, requestContext }) => {
      requestContext?.set('tenant', 'b');
      return messages;
    },
  };

  it('assembles workspace tools from the workspace a factory picks once preparation set MastraMemory', async () => {
    const workspaces: Record<string, Workspace> = {
      // Read-only, so it offers no write tool.
      before: new Workspace({ id: 'before-memory', filesystem: new LocalFilesystem({ basePath, readOnly: true }) }),
      after: new Workspace({ id: 'after-memory', filesystem: new LocalFilesystem({ basePath }) }),
    };
    const agent = new Agent({
      id: 'memory-aware-workspace-agent',
      name: 'Memory-aware Workspace Agent',
      instructions: 'You are a helpful assistant.',
      model: createTextModel() as LanguageModelV2,
      memory: new MockMemory(),
      workspace: ({ requestContext }) => (requestContext.get('MastraMemory') ? workspaces.after : workspaces.before),
    });

    const { registryEntry } = await prepareForDurableExecution({
      agent,
      messages: 'Hello',
      requestContext: new RequestContext(),
      options: { memory: memoryOptions },
    });

    // The workspace instructions come from the resolution made before `MastraMemory` was set.
    expect(registryEntry.workspace).toBe(workspaces.before);
    expect(Object.keys(registryEntry.tools)).toContain('mastra_workspace_write_file');
  });

  it('resolves memory again after a route that changed while the last lookup was pending is restored', async () => {
    const memories: Record<string, MockMemory> = { a: new MockMemory(), b: new MockMemory() };
    const seen: unknown[] = [];
    const agent: Agent = new Agent({
      id: 'restored-route-agent',
      name: 'Restored Route Agent',
      instructions: 'You are a helpful assistant.',
      model: createTextModel() as LanguageModelV2,
      // Reads the route only after an await, so a write made meanwhile decides the result.
      memory: async ({ requestContext }) => {
        await Promise.resolve();
        return memories[requestContext.get('route') as string]!;
      },
      // Two successive lookups during tool assembly. The route switches to b while the first one
      // is pending, so it returns memory b; once it settled, the route goes back to a.
      tools: async ({ requestContext }) => {
        requestContext.set('lookup', 'first');
        const first = agent.getMemory({ requestContext });
        requestContext.set('route', 'b');
        seen.push(await first);
        requestContext.set('route', 'a');
        seen.push(await agent.getMemory({ requestContext }));
        return {};
      },
    });
    const requestContext = new RequestContext();
    requestContext.set('route', 'a');

    await prepareForDurableExecution({ agent, messages: 'Hello', requestContext, options: { memory: memoryOptions } });

    expect(seen[0]).toBe(memories.b);
    expect(seen[1]).toBe(memories.a);
  });

  it('assembles memory tools from the memory a tools function routed to', async () => {
    const memories: Record<string, MockMemory> = {
      a: new MockMemory(),
      // Only tenant b's memory has working memory, so only it offers the working-memory tool.
      b: new MockMemory({ enableWorkingMemory: true }),
    };
    const agent = new Agent({
      id: 'tools-route-agent',
      name: 'Tools Route Agent',
      instructions: 'You are a helpful assistant.',
      model: createTextModel() as LanguageModelV2,
      memory: ({ requestContext }) => memories[requestContext.get('tenant') as string]!,
      // Runs at the start of tool assembly, before the memory tools are listed.
      tools: ({ requestContext }) => {
        requestContext.set('tenant', 'b');
        return {};
      },
    });
    const requestContext = new RequestContext();
    requestContext.set('tenant', 'a');

    const { registryEntry } = await prepareForDurableExecution({
      agent,
      messages: 'Hello',
      requestContext,
      options: { memory: memoryOptions },
    });

    expect(registryEntry.memory).toBe(memories.a);
    expect(Object.keys(registryEntry.tools)).toContain('updateWorkingMemory');
  });

  it('assembles workspace tools from the workspace an outputProcessors function routed to', async () => {
    const workspaces: Record<string, Workspace> = {
      a: new Workspace({ id: 'workspace-a', filesystem: new LocalFilesystem({ basePath, readOnly: true }) }),
      b: new Workspace({ id: 'workspace-b', filesystem: new LocalFilesystem({ basePath }) }),
    };
    const agent = new Agent({
      id: 'output-route-agent',
      name: 'Output Route Agent',
      instructions: 'You are a helpful assistant.',
      model: createTextModel() as LanguageModelV2,
      workspace: ({ requestContext }) => workspaces[requestContext.get('tenant') as string],
      outputProcessors: ({ requestContext }) => {
        requestContext.set('tenant', 'b');
        return [];
      },
    });
    const requestContext = new RequestContext();
    requestContext.set('tenant', 'a');

    const { registryEntry } = await prepareForDurableExecution({ agent, messages: 'Hello', requestContext });

    expect(registryEntry.workspace).toBe(workspaces.a);
    expect(Object.keys(registryEntry.tools)).toContain('mastra_workspace_write_file');
  });

  describe('the memo of an open scope', () => {
    /** An agent whose workspace factory counts its calls, and an open scope on a context for tenant a. */
    function openScope() {
      let calls = 0;
      const workspace = new Workspace({ id: 'counted-workspace', filesystem: new LocalFilesystem({ basePath }) });
      const agent = new Agent({
        id: 'scoped-agent',
        name: 'Scoped Agent',
        instructions: 'You are a helpful assistant.',
        model: createTextModel() as LanguageModelV2,
        workspace: () => {
          calls++;
          return workspace;
        },
      });
      const requestContext = new RequestContext();
      requestContext.set('tenant', 'a');
      requestContext.set('route', { tenant: 'a' });
      const close = agent.__openPreparationScope(requestContext);
      return { agent, requestContext, close, calls: () => calls };
    }

    it.each([
      { change: 'a key is deleted', write: (requestContext: RequestContext) => requestContext.delete('tenant') },
      { change: 'the context is cleared', write: (requestContext: RequestContext) => requestContext.clear() },
      { change: 'a key is added', write: (requestContext: RequestContext) => requestContext.set('region', 'eu') },
      // Nothing else changes: only the value of one key does.
      {
        change: 'a key gets another value',
        write: (requestContext: RequestContext) => requestContext.set('tenant', 'b'),
      },
      // Values are compared by identity, so an equal value in a new object counts as a write.
      {
        change: 'a key gets an equal but new object',
        write: (requestContext: RequestContext) => requestContext.set('route', { tenant: 'a' }),
      },
    ])('resolves again after $change', async ({ write }) => {
      const { agent, requestContext, close, calls } = openScope();
      try {
        await agent.getWorkspace({ requestContext });
        write(requestContext);
        await agent.getWorkspace({ requestContext });
        await agent.getWorkspace({ requestContext });
      } finally {
        close();
      }
      // Once before the write, once after it; the call after that reuses the second.
      expect(calls()).toBe(2);
    });

    it('keeps its resolution when a key is set to the value it already holds', async () => {
      const { agent, requestContext, close, calls } = openScope();
      try {
        await agent.getWorkspace({ requestContext });
        requestContext.set('tenant', 'a');
        await agent.getWorkspace({ requestContext });
      } finally {
        close();
      }
      expect(calls()).toBe(1);
    });

    // A resolver that records something in the context, as Factory's workspace resolver records the
    // GitHub refresh target, makes the memo hit only if it skips the write when the value is there.
    it.each([
      { writer: 'writes only when the value changed', writesOnlyOnChange: true, expected: 2 },
      { writer: 'writes on every resolution', writesOnlyOnChange: false, expected: 3 },
    ])('reuses a resolution of a resolver that $writer: $expected calls', async ({ writesOnlyOnChange, expected }) => {
      let calls = 0;
      const workspace = new Workspace({ id: 'recording-workspace', filesystem: new LocalFilesystem({ basePath }) });
      const target = { repository: 'repo-1' };
      const agent = new Agent({
        id: 'recording-agent',
        name: 'Recording Agent',
        instructions: 'You are a helpful assistant.',
        model: createTextModel() as LanguageModelV2,
        workspace: ({ requestContext }) => {
          calls++;
          if (!writesOnlyOnChange || requestContext.get('refresh-target') !== target) {
            requestContext.set('refresh-target', target);
          }
          return workspace;
        },
      });
      const requestContext = new RequestContext();
      const close = agent.__openPreparationScope(requestContext);
      try {
        // The first resolution writes, so it is not kept; the second finds the value in place.
        await agent.getWorkspace({ requestContext });
        await agent.getWorkspace({ requestContext });
        await agent.getWorkspace({ requestContext });
      } finally {
        close();
      }
      expect(calls).toBe(expected);
    });

    // Known limit, outside input processors (where the memo is paused): entries are compared by
    // identity, so an object changed in place, for example by an `outputProcessors` function, is
    // not seen.
    it('does not see a value changed in place outside input processors', async () => {
      const { agent, requestContext, close, calls } = openScope();
      const route = { tenant: 'a' };
      requestContext.set('route', route);
      try {
        await agent.getWorkspace({ requestContext });
        route.tenant = 'b';
        await agent.getWorkspace({ requestContext });
      } finally {
        close();
      }
      expect(calls()).toBe(1);
    });

    // A value changed and put back while a resolution is pending leaves the entries as they were,
    // but the resolver may have read the passing value, so its result is not kept.
    it.each(['workspace', 'memory'] as const)(
      'resolves the %s again after a value changed and restored while a resolution is pending',
      async resolver => {
        const read = deferred();
        const picked = deferred();
        const settle = deferred();
        const values = {
          workspace: {
            a: new Workspace({ id: 'workspace-a', filesystem: new LocalFilesystem({ basePath }) }),
            b: new Workspace({ id: 'workspace-b', filesystem: new LocalFilesystem({ basePath }) }),
          },
          memory: { a: new MockMemory(), b: new MockMemory() },
        }[resolver] as Record<string, unknown>;
        // Reads the tenant once released, then settles only when told to.
        const slowResolver = async ({ requestContext }: { requestContext: RequestContext }) => {
          await read.promise;
          const value = values[requestContext.get('tenant') as string];
          picked.resolve();
          await settle.promise;
          return value;
        };
        const agent = new Agent({
          id: 'restored-while-pending-agent',
          name: 'Restored While Pending Agent',
          instructions: 'You are a helpful assistant.',
          model: createTextModel() as LanguageModelV2,
          [resolver]: slowResolver,
        } as ConstructorParameters<typeof Agent>[0]);
        const lookUp = (requestContext: RequestContext): Promise<unknown> =>
          resolver === 'workspace' ? agent.getWorkspace({ requestContext }) : agent.getMemory({ requestContext });
        const requestContext = new RequestContext();
        requestContext.set('tenant', 'a');
        const close = agent.__openPreparationScope(requestContext);
        let first: unknown;
        let second: unknown;
        try {
          const pending = lookUp(requestContext);
          // The resolver reads the passing value, then the original one comes back before it settles.
          requestContext.set('tenant', 'b');
          read.resolve();
          await picked.promise;
          requestContext.set('tenant', 'a');
          settle.resolve();
          first = await pending;
          second = await lookUp(requestContext);
        } finally {
          close();
        }
        expect(first).toBe(values.b);
        expect(second).toBe(values.a);
      },
    );

    // A lookup that starts after a value was changed and put back, while an earlier lookup is still
    // pending, must not join it: that resolver may have read the passing value.
    it.each(['workspace', 'memory'] as const)(
      'does not join a pending %s resolution after a value was changed and restored',
      async resolver => {
        const read = deferred();
        const picked = deferred();
        const settle = deferred();
        const values = {
          workspace: {
            a: new Workspace({ id: 'workspace-a', filesystem: new LocalFilesystem({ basePath }) }),
            b: new Workspace({ id: 'workspace-b', filesystem: new LocalFilesystem({ basePath }) }),
          },
          memory: { a: new MockMemory(), b: new MockMemory() },
        }[resolver] as Record<string, unknown>;
        let calls = 0;
        // The first call reads the tenant once released and settles only when told to; later calls
        // answer at once.
        const slowFirstResolver = async ({ requestContext }: { requestContext: RequestContext }) => {
          calls++;
          if (calls > 1) return values[requestContext.get('tenant') as string];
          await read.promise;
          const value = values[requestContext.get('tenant') as string];
          picked.resolve();
          await settle.promise;
          return value;
        };
        const agent = new Agent({
          id: 'overlapping-lookups-agent',
          name: 'Overlapping Lookups Agent',
          instructions: 'You are a helpful assistant.',
          model: createTextModel() as LanguageModelV2,
          [resolver]: slowFirstResolver,
        } as ConstructorParameters<typeof Agent>[0]);
        const lookUp = (requestContext: RequestContext): Promise<unknown> =>
          resolver === 'workspace' ? agent.getWorkspace({ requestContext }) : agent.getMemory({ requestContext });
        const requestContext = new RequestContext();
        requestContext.set('tenant', 'a');
        const close = agent.__openPreparationScope(requestContext);
        const seen: unknown[] = [];
        try {
          const pending = lookUp(requestContext);
          requestContext.set('tenant', 'b');
          read.resolve();
          await picked.promise;
          requestContext.set('tenant', 'a');
          // Starts before the first lookup settles.
          const second = lookUp(requestContext);
          settle.resolve();
          seen.push(await second, await pending);
          seen.push(await lookUp(requestContext));
        } finally {
          close();
        }
        expect(seen).toEqual([values.a, values.b, values.a]);
        // Compared by identity too: the two memories are equal in value.
        expect(seen[0]).toBe(values.a);
        expect(seen[1]).toBe(values.b);
        expect(seen[2]).toBe(values.a);
      },
    );

    // The entries a resolution is checked against are copied when it starts, so a write made
    // while it runs, by the resolver itself or by anyone else, counts as a change.
    it('resolves again after a factory that writes the context', async () => {
      let calls = 0;
      const workspace = new Workspace({ id: 'writing-workspace', filesystem: new LocalFilesystem({ basePath }) });
      const agent = new Agent({
        id: 'writing-factory-agent',
        name: 'Writing Factory Agent',
        instructions: 'You are a helpful assistant.',
        model: createTextModel() as LanguageModelV2,
        workspace: ({ requestContext }) => {
          calls++;
          requestContext.set('workspace-resolved', true);
          return workspace;
        },
      });
      const requestContext = new RequestContext();
      const close = agent.__openPreparationScope(requestContext);
      try {
        await agent.getWorkspace({ requestContext });
        await agent.getWorkspace({ requestContext });
        await agent.getWorkspace({ requestContext });
      } finally {
        close();
      }
      // Each resolution wrote the context while it ran, so none is kept: every call resolves.
      expect(calls).toBe(3);
    });

    it('resolves again after a write that lands while a resolution is pending', async () => {
      const release = deferred();
      let calls = 0;
      const workspace = new Workspace({ id: 'slow-workspace', filesystem: new LocalFilesystem({ basePath }) });
      const agent = new Agent({
        id: 'slow-factory-agent',
        name: 'Slow Factory Agent',
        instructions: 'You are a helpful assistant.',
        model: createTextModel() as LanguageModelV2,
        workspace: async () => {
          calls++;
          if (calls === 1) await release.promise;
          return workspace;
        },
      });
      const requestContext = new RequestContext();
      requestContext.set('tenant', 'a');
      const close = agent.__openPreparationScope(requestContext);
      try {
        const first = agent.getWorkspace({ requestContext });
        requestContext.set('tenant', 'b');
        release.resolve();
        await first;
        await agent.getWorkspace({ requestContext });
      } finally {
        close();
      }
      expect(calls).toBe(2);
    });
  });

  // Routing by changing an object stored in the context, in place. The entries comparison cannot
  // see it, so the memo is off while input processors run and empty after them.
  function createInPlaceRoutingAgent(inputProcessors: Processor[]) {
    const workspaces: Record<string, Workspace> = {
      // Read-only, so it offers no write tool; tenant b's workspace does.
      a: new Workspace({ id: 'workspace-a', filesystem: new LocalFilesystem({ basePath, readOnly: true }) }),
      b: new Workspace({ id: 'workspace-b', filesystem: new LocalFilesystem({ basePath }) }),
    };
    const memories: Record<string, MockMemory> = {
      a: new MockMemory(),
      // Only tenant b's memory has working memory, so only it offers the working-memory tool.
      b: new MockMemory({ enableWorkingMemory: true }),
    };
    const tenantOf = (requestContext: RequestContext) => (requestContext.get('route') as { tenant: string }).tenant;
    const agent: Agent = new Agent({
      id: 'in-place-route-agent',
      name: 'In-place Route Agent',
      instructions: 'You are a helpful assistant.',
      model: createTextModel() as LanguageModelV2,
      workspace: ({ requestContext }) => workspaces[tenantOf(requestContext)],
      memory: ({ requestContext }) => memories[tenantOf(requestContext)]!,
      inputProcessors,
    });
    const requestContext = new RequestContext();
    requestContext.set('route', { tenant: 'a' });
    return { agent, workspaces, memories, requestContext };
  }

  const routeInPlaceToTenantB: Processor = {
    id: 'route-in-place-to-tenant-b',
    processInput: async ({ messages, requestContext }) => {
      (requestContext?.get('route') as { tenant: string }).tenant = 'b';
      return messages;
    },
  };

  it('assembles tools from the workspace and memory an input processor routed to in place', async () => {
    const { agent, workspaces, memories, requestContext } = createInPlaceRoutingAgent([routeInPlaceToTenantB]);

    const { registryEntry } = await prepareForDurableExecution({
      agent,
      messages: 'Hello',
      requestContext,
      options: { memory: memoryOptions },
    });

    expect(registryEntry.workspace).toBe(workspaces.a);
    expect(registryEntry.memory).toBe(memories.a);
    expect(Object.keys(registryEntry.tools)).toContain('mastra_workspace_write_file');
    expect(Object.keys(registryEntry.tools)).toContain('updateWorkingMemory');
  });

  it('gives a later input processor the workspace and memory an earlier one routed to in place', async () => {
    const seen: Array<{ workspace: unknown; memory: unknown }> = [];
    const lookUp = (id: string): Processor => ({
      id,
      processInput: async ({ messages, requestContext }) => {
        seen.push({
          workspace: await agent.getWorkspace({ requestContext }),
          memory: await agent.getMemory({ requestContext }),
        });
        return messages;
      },
    });
    const { agent, workspaces, memories, requestContext } = createInPlaceRoutingAgent([
      lookUp('look-up-before'),
      routeInPlaceToTenantB,
      lookUp('look-up-after'),
    ]);

    await prepareForDurableExecution({ agent, messages: 'Hello', requestContext, options: { memory: memoryOptions } });

    expect(seen.map(({ workspace }) => workspace)).toEqual([workspaces.a, workspaces.b]);
    // Compared by identity, since memories are not told apart by value.
    expect(seen[0]!.memory).toBe(memories.a);
    expect(seen[1]!.memory).toBe(memories.b);
  });

  it('gives a later input processor the workspace and memory an earlier one routed to', async () => {
    const workspaces: Record<string, Workspace> = {
      a: new Workspace({ id: 'workspace-a', filesystem: new LocalFilesystem({ basePath }) }),
      b: new Workspace({ id: 'workspace-b', filesystem: new LocalFilesystem({ basePath }) }),
    };
    const memories: Record<string, MockMemory> = { a: new MockMemory(), b: new MockMemory() };
    const seen: Array<{ workspace: unknown; memory: unknown }> = [];
    // Looks the route up once before the routing processor runs and once after it.
    const lookUp = (id: string): Processor => ({
      id,
      processInput: async ({ messages, requestContext }) => {
        seen.push({
          workspace: await agent.getWorkspace({ requestContext }),
          memory: await agent.getMemory({ requestContext }),
        });
        return messages;
      },
    });
    const agent: Agent = new Agent({
      id: 'in-chain-route-agent',
      name: 'In-chain Route Agent',
      instructions: 'You are a helpful assistant.',
      model: createTextModel() as LanguageModelV2,
      workspace: ({ requestContext }) => workspaces[requestContext.get('tenant') as string],
      memory: ({ requestContext }) => memories[requestContext.get('tenant') as string]!,
      inputProcessors: [lookUp('look-up-before'), routeToTenantB, lookUp('look-up-after')],
    });
    const requestContext = new RequestContext();
    requestContext.set('tenant', 'a');

    await prepareForDurableExecution({ agent, messages: 'Hello', requestContext, options: { memory: memoryOptions } });

    // Compared by identity: the two memories are equal in value.
    const tenantOf = ({ workspace, memory }: (typeof seen)[number]) => [
      Object.keys(workspaces).find(key => workspaces[key] === workspace),
      Object.keys(memories).find(key => memories[key] === memory),
    ];
    expect(seen.map(tenantOf)).toEqual([
      ['a', 'a'],
      ['b', 'b'],
    ]);
  });

  it('assembles workspace tools from the workspace an input processor routed to', async () => {
    const workspaces: Record<string, Workspace> = {
      // Read-only, so it offers no write tool; tenant b's workspace does.
      a: new Workspace({ id: 'workspace-a', filesystem: new LocalFilesystem({ basePath, readOnly: true }) }),
      b: new Workspace({ id: 'workspace-b', filesystem: new LocalFilesystem({ basePath }) }),
    };
    const agent = new Agent({
      id: 'routed-workspace-agent',
      name: 'Routed Workspace Agent',
      instructions: 'You are a helpful assistant.',
      model: createTextModel() as LanguageModelV2,
      workspace: ({ requestContext }) => workspaces[requestContext.get('tenant') as string],
      inputProcessors: [routeToTenantB],
    });
    const requestContext = new RequestContext();
    requestContext.set('tenant', 'a');

    const { registryEntry } = await prepareForDurableExecution({ agent, messages: 'Hello', requestContext });

    expect(registryEntry.workspace).toBe(workspaces.a);
    expect(Object.keys(registryEntry.tools)).toContain('mastra_workspace_write_file');
  });

  it('assembles memory tools from the memory an input processor routed to', async () => {
    const memories: Record<string, MockMemory> = {
      a: new MockMemory(),
      // Only tenant b's memory has working memory, so only it offers the working-memory tool.
      b: new MockMemory({ enableWorkingMemory: true }),
    };
    const agent = new Agent({
      id: 'routed-memory-agent',
      name: 'Routed Memory Agent',
      instructions: 'You are a helpful assistant.',
      model: createTextModel() as LanguageModelV2,
      memory: ({ requestContext }) => memories[requestContext.get('tenant') as string]!,
      inputProcessors: [routeToTenantB],
    });
    const requestContext = new RequestContext();
    requestContext.set('tenant', 'a');

    const { registryEntry } = await prepareForDurableExecution({
      agent,
      messages: 'Hello',
      requestContext,
      options: { memory: memoryOptions },
    });

    expect(registryEntry.memory).toBe(memories.a);
    expect(Object.keys(registryEntry.tools)).toContain('updateWorkingMemory');
  });

  it("keeps a durable run's browser tools and processors on its own workspace while another request resolves another one", async () => {
    const createBrowser = (tenant: string) =>
      ({
        id: `browser-${tenant}`,
        providerType: 'cli',
        provider: 'mock',
        headless: true,
        getTools: () => ({
          [`browser_${tenant}_navigate`]: createTool({
            id: `browser_${tenant}_navigate`,
            description: 'Navigate',
            inputSchema: z.object({}),
            execute: async () => ({ ok: true }),
          }),
        }),
        getInputProcessors: () => [
          { id: `browser-context-${tenant}`, processInput: async ({ messages }: { messages: any }) => messages },
        ],
        isBrowserRunning: () => false,
        getSessionId: () => undefined,
        getLastBrowserState: () => undefined,
      }) as unknown as MastraBrowser;
    const workspaces: Record<string, Workspace> = {
      a: new Workspace({
        id: 'workspace-a',
        filesystem: new LocalFilesystem({ basePath }),
        browser: createBrowser('a'),
      }),
      b: new Workspace({
        id: 'workspace-b',
        filesystem: new LocalFilesystem({ basePath }),
        browser: createBrowser('b'),
      }),
    };
    const otherRequest = new RequestContext();
    otherRequest.set('tenant', 'b');
    let resolveOtherRequest = async () => {};

    const baseAgent = new Agent({
      id: 'browser-agent',
      name: 'Browser Agent',
      instructions: 'You are a helpful assistant.',
      model: createTextModel() as LanguageModelV2,
      workspace: ({ requestContext }) => workspaces[requestContext.get('tenant') as string],
      // Runs inside preparation, after its first workspace resolution: another request on the
      // same agent resolves its own workspace and moves the agent's browser to it.
      inputProcessors: async () => {
        await resolveOtherRequest();
        return [];
      },
    });
    resolveOtherRequest = async () => {
      await baseAgent.getWorkspace({ requestContext: otherRequest });
    };
    const durableAgent = createDurableAgent({ agent: baseAgent, pubsub: new EventEmitterPubSub() });
    const requestContext = new RequestContext();
    requestContext.set('tenant', 'a');

    const { registryEntry } = await durableAgent.prepare('Hello', { requestContext });

    expect(Object.keys(registryEntry.tools)).toContain('browser_a_navigate');
    expect(Object.keys(registryEntry.tools)).not.toContain('browser_b_navigate');
    const processorIds = registryEntry.llmRequestInputProcessors!.map(processor => processor.id);
    expect(processorIds).toContain('browser-context-a');
    expect(processorIds).not.toContain('browser-context-b');
  });

  it("tells the model about its own workspace's browser while another request resolves another one", async () => {
    const createBrowser = (tenant: string) =>
      ({
        id: `browser-${tenant}`,
        providerType: 'cli',
        provider: `browser-${tenant}`,
        headless: true,
        getTools: () => ({}),
        getInputProcessors: () => [new BrowserContextProcessor()],
        isBrowserRunning: () => true,
        hasThreadSession: () => true,
        getSessionId: () => `session-${tenant}`,
        getCdpUrl: () => `ws://127.0.0.1:9222/devtools/browser/${tenant}`,
        getBrowserState: async () => ({ tabs: [], activeTabIndex: 0 }),
        getCurrentUrl: async () => undefined,
      }) as unknown as MastraBrowser;
    const workspaces: Record<string, Workspace> = {
      a: new Workspace({
        id: 'workspace-a',
        filesystem: new LocalFilesystem({ basePath }),
        browser: createBrowser('a'),
      }),
      b: new Workspace({
        id: 'workspace-b',
        filesystem: new LocalFilesystem({ basePath }),
        browser: createBrowser('b'),
      }),
    };
    const otherRequest = new RequestContext();
    otherRequest.set('tenant', 'b');
    let ownWorkspaceResolving!: () => void;
    const ownWorkspaceResolved = new Promise<void>(resolve => (ownWorkspaceResolving = resolve));
    const memory = new MockMemory();

    const agent: Agent = new Agent({
      id: 'browser-context-agent',
      name: 'Browser Context Agent',
      instructions: 'You are a helpful assistant.',
      model: createTextModel() as LanguageModelV2,
      workspace: ({ requestContext }) => {
        if (requestContext.get('tenant') === 'a') ownWorkspaceResolving();
        return workspaces[requestContext.get('tenant') as string];
      },
      // Resolves next to the workspace: once this run's workspace is in, another request on the
      // same agent resolves its own and moves the agent's browser to it.
      memory: async () => {
        await ownWorkspaceResolved;
        await new Promise(resolve => setTimeout(resolve, 0));
        await agent.getWorkspace({ requestContext: otherRequest });
        return memory;
      },
    });
    const requestContext = new RequestContext();
    requestContext.set('tenant', 'a');

    const { workflowInput } = await prepareForDurableExecution({
      agent,
      messages: 'Hello',
      requestContext,
      options: { memory: memoryOptions },
    });

    const system = JSON.stringify(workflowInput.messageListState.systemMessages);
    expect(system).toContain('You have access to a browser (browser-a).');
    expect(system).not.toContain('browser-b');
    // Each model request gets the CDP URL from the run's request context; the saved run input never holds it.
    expect((requestContext.get('browser') as BrowserContext).cdpUrl).toBe('ws://127.0.0.1:9222/devtools/browser/a');
    expect(JSON.stringify(workflowInput)).not.toContain('ws://127.0.0.1:9222');
  });

  it('records tool assembly under the run span', async () => {
    type RecordedSpan = {
      type: string;
      name?: string;
      children: RecordedSpan[];
      endedWith?: { output?: unknown };
    };
    const recordSpan = (type: string, name?: string): RecordedSpan & Record<string, unknown> => {
      const span: RecordedSpan & Record<string, unknown> = {
        id: `${type}-span`,
        traceId: 'trace',
        type,
        name,
        children: [],
        isValid: true,
        createChildSpan: (options: { type: string; name?: string }) => {
          const child = recordSpan(options.type, options.name);
          span.children.push(child);
          return child;
        },
        end: (options?: { output?: unknown }) => {
          span.endedWith = options ?? {};
        },
        error: () => {},
        update: () => {},
        exportSpan: () => ({ id: span.id }),
      };
      return span;
    };
    const parent = recordSpan('parent');
    const agent = new Agent({
      id: 'traced-agent',
      name: 'Traced Agent',
      instructions: 'You are a helpful assistant.',
      model: createTextModel() as LanguageModelV2,
      tools: {
        lookup: createTool({
          id: 'lookup',
          description: 'Looks something up',
          inputSchema: z.object({ query: z.string() }),
          execute: async () => ({ found: true }),
        }),
      },
    });

    await prepareForDurableExecution({
      agent,
      messages: 'Hello',
      options: { tracingContext: { currentSpan: parent as any } },
    });

    const [agentRun] = parent.children;
    expect(agentRun?.type).toBe(SpanType.AGENT_RUN);
    const prepareTools = agentRun?.children.find(child => child.name === 'agent:prepare-tools');
    // `slowSourcesMs` joins the output when a source takes 100 ms or more, which a slow machine can hit.
    expect(prepareTools?.endedWith).toMatchObject({ output: { toolCount: 1 } });
  });

  // Several cases wait on a resolver that another one releases. Resolved one after another, they
  // never finish, so the bound turns that into a failure without waiting for the project's 120 s
  // timeout.
  describe('independent resolvers', { timeout: 15_000 }, () => {
    it('resolves the model with the instructions, then the workspace with the memory', async () => {
      const configuration = createLatch(['model', 'instructions']);
      const stores = createLatch(['workspace', 'memory']);
      const workspace = new Workspace({ id: 'latched-workspace', filesystem: new LocalFilesystem({ basePath }) });
      const memory = new MockMemory();
      const agent = new Agent({
        id: 'latched-agent',
        name: 'Latched Agent',
        model: async () => {
          await configuration.arrive('model');
          return createTextModel() as LanguageModelV2;
        },
        instructions: async () => {
          await configuration.arrive('instructions');
          return 'You are a helpful assistant.';
        },
        workspace: async () => {
          await stores.arrive('workspace');
          return workspace;
        },
        memory: async () => {
          await stores.arrive('memory');
          return memory;
        },
      });

      const { registryEntry } = await prepareForDurableExecution({
        agent,
        messages: 'Hello',
        options: { memory: memoryOptions },
      });

      expect(configuration.startedBeforeRelease).toEqual(new Set(['model', 'instructions']));
      expect(stores.startedBeforeRelease).toEqual(new Set(['workspace', 'memory']));
      expect(registryEntry.workspace).toBe(workspace);
      expect(registryEntry.memory).toBe(memory);
    });

    it('resolves the input, output and error processors of a preparation at the same time', async () => {
      const latch = createLatch(['input', 'output', 'error']);
      const marker: Processor = { id: 'marker', processInput: async ({ messages }) => messages };
      const agent = new Agent({
        id: 'latched-processors-agent',
        name: 'Latched Processors Agent',
        instructions: 'You are a helpful assistant.',
        model: createTextModel() as LanguageModelV2,
        inputProcessors: async () => {
          await latch.arrive('input');
          return [marker];
        },
        outputProcessors: async () => {
          await latch.arrive('output');
          return [];
        },
        errorProcessors: async () => {
          await latch.arrive('error');
          return [];
        },
      });

      const { registryEntry } = await prepareForDurableExecution({ agent, messages: 'Hello' });

      expect(latch.startedBeforeRelease).toEqual(new Set(['input', 'output', 'error']));
      expect(registryEntry.llmRequestInputProcessors).toContain(marker);
    });

    it('creates no thread when the workspace fails to resolve on a new thread', async () => {
      const memory = new MockMemory();
      const threadRead = deferred();
      const readThread = memory.getThreadById.bind(memory);
      memory.getThreadById = async args => {
        const thread = await readThread(args);
        threadRead.resolve();
        return thread;
      };
      const agent = new Agent({
        id: 'unavailable-workspace-agent',
        name: 'Unavailable Workspace Agent',
        instructions: 'You are a helpful assistant.',
        model: createTextModel() as LanguageModelV2,
        // Fails only after the memory branch found that the thread does not exist yet.
        workspace: async () => {
          await threadRead.promise;
          throw new Error('workspace unavailable');
        },
        memory,
      });

      await expect(
        prepareForDurableExecution({ agent, messages: 'Hello', options: { memory: memoryOptions } }),
      ).rejects.toThrow('workspace unavailable');

      expect(await memory.getThreadById({ threadId: memoryOptions.thread })).toBeNull();
    });

    describe('on an existing thread that keeps its signals in storage', () => {
      async function createSignalAgent({ workspaceFails }: { workspaceFails: boolean }) {
        const memory = new MockMemory();
        await memory.createThread({ threadId: memoryOptions.thread, resourceId: memoryOptions.resource });
        const threadRead = deferred();
        const readThread = memory.getThreadById.bind(memory);
        memory.getThreadById = async args => {
          const thread = await readThread(args);
          threadRead.resolve();
          return thread;
        };
        const workspace = new Workspace({ id: 'signal-workspace', filesystem: new LocalFilesystem({ basePath }) });
        const agent = new Agent({
          id: 'signal-agent',
          name: 'Signal Agent',
          instructions: 'You are a helpful assistant.',
          model: createTextModel() as LanguageModelV2,
          // Settles only after the memory branch read the thread.
          workspace: async () => {
            await threadRead.promise;
            await drainPendingPromises();
            if (workspaceFails) throw new Error('workspace unavailable');
            return workspace;
          },
          memory,
        });
        const signalRunOf = async () =>
          (await memory.storage.getStore('memory'))!.getSignalRun({ threadId: memoryOptions.thread });
        return { agent, signalRunOf };
      }

      it('names the run on the thread when preparation succeeds', async () => {
        const { agent, signalRunOf } = await createSignalAgent({ workspaceFails: false });

        const { runId } = await prepareForDurableExecution({
          agent,
          messages: 'Hello',
          options: { memory: memoryOptions },
          signalsStored: true,
        });

        expect(await signalRunOf()).toBe(runId);
      });

      it('names no run on the thread when the workspace fails to resolve', async () => {
        const { agent, signalRunOf } = await createSignalAgent({ workspaceFails: true });

        await expect(
          prepareForDurableExecution({
            agent,
            messages: 'Hello',
            options: { memory: memoryOptions },
            signalsStored: true,
          }),
        ).rejects.toThrow('workspace unavailable');

        expect(await signalRunOf()).toBeNull();
      });
    });

    it('fails only after the slowest resolver returned', async () => {
      const memory = new MockMemory();
      const memoryEntered = deferred();
      const memoryReturned = deferred();
      let preparationSettled = false;
      let settledBeforeMemoryReturned: boolean | undefined;
      const agent = new Agent({
        id: 'slow-memory-agent',
        name: 'Slow Memory Agent',
        instructions: 'You are a helpful assistant.',
        model: createTextModel() as LanguageModelV2,
        workspace: async () => {
          await memoryEntered.promise;
          throw new Error('workspace unavailable');
        },
        // Still running when the workspace fails; a preparation that throws without waiting has
        // settled by the time it returns.
        memory: async () => {
          memoryEntered.resolve();
          await drainPendingPromises();
          settledBeforeMemoryReturned = preparationSettled;
          memoryReturned.resolve();
          return memory;
        },
      });

      await expect(
        prepareForDurableExecution({ agent, messages: 'Hello', options: { memory: memoryOptions } }).finally(
          () => (preparationSettled = true),
        ),
      ).rejects.toThrow('workspace unavailable');
      await memoryReturned.promise;

      expect(settledBeforeMemoryReturned).toBe(false);
    });

    it("uses call-time output processors without resolving the agent's", async () => {
      const callTime: Processor = { id: 'call-time', processOutputResult: async ({ messages }) => messages };
      const agent = new Agent({
        id: 'call-time-output-agent',
        name: 'Call-time Output Agent',
        instructions: 'You are a helpful assistant.',
        model: createTextModel() as LanguageModelV2,
        outputProcessors: () => {
          throw new Error('agent output processors unavailable');
        },
      });

      const { registryEntry } = await prepareForDurableExecution({
        agent,
        messages: 'Hello',
        options: { outputProcessors: [callTime] },
      });

      expect(registryEntry.outputProcessors).toEqual([callTime]);
    });

    it('throws the error of the resolver that runs first when two resolvers fail', async () => {
      const memoryFailed = deferred();
      const agent = new Agent({
        id: 'failing-resolvers-agent',
        name: 'Failing Resolvers Agent',
        model: createTextModel() as LanguageModelV2,
        instructions: 'You are a helpful assistant.',
        // The workspace comes before the memory, so its error wins even though the memory failed
        // first.
        workspace: async () => {
          await memoryFailed.promise;
          await drainPendingPromises();
          throw new Error('workspace unavailable');
        },
        memory: async () => {
          memoryFailed.resolve();
          throw new Error('memory unavailable');
        },
      });

      const unhandled = await collectUnhandledRejections(async () => {
        await expect(prepareForDurableExecution({ agent, messages: 'Hello' })).rejects.toThrow('workspace unavailable');
      });

      expect(unhandled).toEqual([]);
    });

    it('throws the error of the processor list that resolves first when two lists fail', async () => {
      const outputFailed = deferred();
      const agent = new Agent({
        id: 'failing-processors-agent',
        name: 'Failing Processors Agent',
        instructions: 'You are a helpful assistant.',
        model: createTextModel() as LanguageModelV2,
        inputProcessors: async () => {
          await outputFailed.promise;
          await drainPendingPromises();
          throw new Error('input processors unavailable');
        },
        outputProcessors: async () => {
          outputFailed.resolve();
          throw new Error('output processors unavailable');
        },
      });

      const unhandled = await collectUnhandledRejections(async () => {
        await expect(prepareForDurableExecution({ agent, messages: 'Hello' })).rejects.toThrow(
          'input processors unavailable',
        );
      });

      expect(unhandled).toEqual([]);
    });

    // The workspace can pick a tenant's data from a request-context key, so it waits for the model
    // and instructions functions, which may write that key.
    it('routes the run and its tools to the workspace the model and instructions functions picked', async () => {
      const workspaces: Record<string, Workspace> = {
        a: new Workspace({ id: 'workspace-a', filesystem: new LocalFilesystem({ basePath, readOnly: true }) }),
        b: new Workspace({ id: 'workspace-b', filesystem: new LocalFilesystem({ basePath }) }),
      };
      const routesSeenByWorkspace: string[] = [];
      const agent = new Agent({
        id: 'routed-workspace-agent',
        name: 'Routed Workspace Agent',
        model: async ({ requestContext }) => {
          await drainPendingPromises();
          requestContext.set('region', 'eu');
          return createTextModel() as LanguageModelV2;
        },
        instructions: async ({ requestContext }) => {
          await drainPendingPromises();
          requestContext.set('tenant', 'b');
          return 'You are a helpful assistant.';
        },
        workspace: ({ requestContext }) => {
          const tenant = requestContext.get('tenant') as string;
          routesSeenByWorkspace.push(`${tenant}/${requestContext.get('region')}`);
          return workspaces[tenant];
        },
      });
      const requestContext = new RequestContext();
      requestContext.set('tenant', 'a');

      const { registryEntry, messageList } = await prepareForDurableExecution({
        agent,
        messages: 'Hello',
        requestContext,
      });

      expect(routesSeenByWorkspace.length).toBeGreaterThan(0);
      expect(routesSeenByWorkspace.every(route => route === 'b/eu')).toBe(true);
      expect(registryEntry.workspace).toBe(workspaces.b);
      expect(Object.keys(registryEntry.tools)).toContain('mastra_workspace_write_file');
      // Agent instructions stay ahead of the workspace's.
      expect(messageList.getAllSystemMessages()[0]?.content).toBe('You are a helpful assistant.');
    });

    // The memory can pick a tenant's store from a request-context key too, and the thread lookup must
    // use the same store as the processors and tools resolved after it.
    it('reads the thread and resolves later memory lookups from the memory the instructions picked', async () => {
      const memories = { a: new MockMemory(), b: new MockMemory() };
      const tenantsSeenByMemory: string[] = [];
      const agent = new Agent({
        id: 'routed-memory-agent',
        name: 'Routed Memory Agent',
        model: createTextModel() as LanguageModelV2,
        instructions: async ({ requestContext }) => {
          await drainPendingPromises();
          requestContext.set('tenant', 'b');
          return 'You are a helpful assistant.';
        },
        memory: ({ requestContext }) => {
          const tenant = requestContext.get('tenant') as 'a' | 'b';
          tenantsSeenByMemory.push(tenant);
          return memories[tenant];
        },
      });
      const requestContext = new RequestContext();
      requestContext.set('tenant', 'a');

      const { registryEntry } = await prepareForDurableExecution({
        agent,
        messages: 'Hello',
        requestContext,
        options: { memory: memoryOptions },
      });

      expect(tenantsSeenByMemory.length).toBeGreaterThan(0);
      expect(tenantsSeenByMemory.every(tenant => tenant === 'b')).toBe(true);
      expect(registryEntry.memory).toBe(memories.b);
      expect(await memories.b.getThreadById({ threadId: memoryOptions.thread })).not.toBeNull();
      expect(await memories.a.getThreadById({ threadId: memoryOptions.thread })).toBeNull();
    });

    it('keeps a thread another writer created after the early thread read found none', async () => {
      const memory = new MockMemory();
      const firstReadDone = deferred();
      const readThread = memory.getThreadById.bind(memory);
      memory.getThreadById = async args => {
        const thread = await readThread(args);
        firstReadDone.resolve();
        return thread;
      };
      const workspace = new Workspace({ id: 'racing-workspace', filesystem: new LocalFilesystem({ basePath }) });
      let createdMeanwhile = false;
      const agent = new Agent({
        id: 'racing-thread-agent',
        name: 'Racing Thread Agent',
        instructions: 'You are a helpful assistant.',
        model: createTextModel() as LanguageModelV2,
        // Another writer creates the thread while the workspace resolves beside the memory branch.
        // Later sites resolve the workspace again, so it writes only once.
        workspace: async () => {
          await firstReadDone.promise;
          if (createdMeanwhile) return workspace;
          createdMeanwhile = true;
          await memory.createThread({
            threadId: memoryOptions.thread,
            resourceId: memoryOptions.resource,
            title: 'created meanwhile',
          });
          return workspace;
        },
        memory,
      });

      await prepareForDurableExecution({ agent, messages: 'Hello', options: { memory: memoryOptions } });

      expect((await memory.getThreadById({ threadId: memoryOptions.thread }))?.title).toBe('created meanwhile');
    });

    it('throws the model error when the model and the instructions both fail', async () => {
      const instructionsFailed = deferred();
      const agent = new Agent({
        id: 'failing-configuration-agent',
        name: 'Failing Configuration Agent',
        // The model comes before the instructions, so its error wins even though the instructions
        // failed first.
        model: async () => {
          await instructionsFailed.promise;
          await drainPendingPromises();
          throw new Error('model unavailable');
        },
        instructions: async () => {
          instructionsFailed.resolve();
          throw new Error('instructions unavailable');
        },
      });

      const unhandled = await collectUnhandledRejections(async () => {
        await expect(prepareForDurableExecution({ agent, messages: 'Hello' })).rejects.toThrow('model unavailable');
      });

      expect(unhandled).toEqual([]);
    });

    it.each(['model', 'instructions'] as const)(
      'does not resolve the workspace or the memory when the %s fails to resolve',
      async failing => {
        let workspaceCalls = 0;
        let memoryCalls = 0;
        const agent = new Agent({
          id: 'unresolved-workspace-agent',
          name: 'Unresolved Workspace Agent',
          model: async () => {
            if (failing === 'model') throw new Error('model unavailable');
            return createTextModel() as LanguageModelV2;
          },
          instructions: async () => {
            if (failing === 'instructions') throw new Error('instructions unavailable');
            return 'You are a helpful assistant.';
          },
          workspace: () => {
            workspaceCalls++;
            return new Workspace({ id: 'never-resolved', filesystem: new LocalFilesystem({ basePath }) });
          },
          memory: () => {
            memoryCalls++;
            return new MockMemory();
          },
        });

        await expect(
          prepareForDurableExecution({ agent, messages: 'Hello', options: { memory: memoryOptions } }),
        ).rejects.toThrow(`${failing} unavailable`);

        expect(workspaceCalls).toBe(0);
        expect(memoryCalls).toBe(0);
      },
    );
  });

  it('keeps the resolver calls of a plain generate() call', async () => {
    const { agent, calls } = createDynamicAgent();

    await agent.generate('Hello', {
      requestContext: probeContext(),
      memory: { thread: 'thread-1', resource: 'resource-1' },
    });

    // The plain path keeps its own resolution; preparation scopes do not reach it. Tool assembly
    // resolves each once (before: workspace 9, memory 15, from one call per tool source).
    expect(calls).toEqual({ workspace: 8, memory: 12, inputProcessors: 4 });
  });

  it('keeps the resolver calls of a plain stream() call', async () => {
    const { agent, memory, calls } = createDynamicAgent();

    const output = await agent.stream('Hello', {
      requestContext: probeContext(),
      memory: { thread: 'thread-1', resource: 'resource-1' },
    });
    await output.consumeStream();

    // The turn is saved after the stream is consumed; the call resolves memory a last time to save it.
    await vi.waitFor(async () => {
      const { messages } = await memory.recall({ threadId: 'thread-1' });
      expect(messages.map(message => message.role)).toEqual(['user', 'assistant']);
    });
    expect(calls).toEqual({ workspace: 8, memory: 12, inputProcessors: 4 });
  });

  // Callers outside a preparation may depend on when these getters settle relative to other
  // promises (an abort that writes storage while the run reads it, for example). Each getter must
  // settle in as many microtask ticks as the plain async function it was before scopes existed.
  describe('without an active memo', () => {
    /**
     * Counts the microtask ticks until `promise` settles. Gives up after a bound, because a loop
     * of microtasks never yields to the timers Vitest's own timeout needs, and rethrows a
     * rejection so a failing getter fails the test.
     */
    async function ticksToSettle(promise: Promise<unknown>, maxTicks = 100) {
      // Typed by assertion: the callbacks assign it, which control-flow narrowing does not see.
      let outcome = undefined as { rejected: false } | { rejected: true; error: unknown } | undefined;
      void promise.then(
        () => (outcome = { rejected: false }),
        error => (outcome = { rejected: true, error }),
      );
      let ticks = 0;
      while (!outcome) {
        if (ticks >= maxTicks) throw new Error(`The promise did not settle within ${maxTicks} microtask ticks`);
        await null;
        ticks++;
      }
      if (outcome.rejected) throw outcome.error;
      return ticks;
    }

    // The memo is off without a scope, while input processors run (paused) and while two
    // preparations overlap on one context; a getter must then settle exactly as before.
    const memoOffStates = ['no scope', 'a paused scope', 'overlapping scopes'] as const;

    /** Returns a request context in the given state, and the function that ends that state. */
    function contextWithMemoOff(agent: Agent, state: (typeof memoOffStates)[number]) {
      const requestContext = new RequestContext();
      if (state === 'no scope') return { requestContext, end: () => {} };
      const closers = [agent.__openPreparationScope(requestContext)];
      closers.push(
        state === 'a paused scope'
          ? agent.__pausePreparationScope(requestContext)
          : agent.__openPreparationScope(requestContext),
      );
      return { requestContext, end: () => closers.reverse().forEach(close => close()) };
    }

    it.each(memoOffStates)('settles getMemory() as soon as before with %s', async state => {
      const { agent, memory } = createDynamicAgent();
      // Before scopes, getMemory awaited the memory function's result once, then returned it.
      const before = async () => {
        const resolved = await Promise.resolve(memory);
        return resolved;
      };
      const { requestContext, end } = contextWithMemoOff(agent, state);

      try {
        expect(await ticksToSettle(agent.getMemory({ requestContext }))).toBe(await ticksToSettle(before()));
      } finally {
        end();
      }
    });

    it.each(memoOffStates)('settles getWorkspace() as soon as before with %s', async state => {
      const { agent } = createDynamicAgent();
      const workspace = await agent.getWorkspace({ requestContext: new RequestContext() });
      // Before scopes, getWorkspace awaited the factory's result once, then returned it.
      const before = async () => {
        const resolved = await Promise.resolve(workspace);
        return resolved;
      };
      const { requestContext, end } = contextWithMemoOff(agent, state);

      try {
        expect(await ticksToSettle(agent.getWorkspace({ requestContext }))).toBe(await ticksToSettle(before()));
      } finally {
        end();
      }
    });

    it.each(memoOffStates)('settles listConfiguredInputProcessors() as soon as before with %s', async state => {
      const processors: Processor[] = [{ id: 'marker', processInput: async ({ messages }) => messages }];
      const callback = async () => processors;
      const agent = new Agent({
        id: 'async-processors-agent',
        name: 'Async Processors Agent',
        instructions: 'You are a helpful assistant.',
        model: createTextModel() as LanguageModelV2,
        inputProcessors: callback,
      });
      // Before scopes, it awaited the callback's promise once (an async callback), then returned the result.
      const before = async () => {
        const resolved = await callback();
        return resolved;
      };
      const { requestContext, end } = contextWithMemoOff(agent, state);

      try {
        expect(await ticksToSettle(agent.listConfiguredInputProcessors(requestContext))).toBe(
          await ticksToSettle(before()),
        );
      } finally {
        end();
      }
    });
  });
});
