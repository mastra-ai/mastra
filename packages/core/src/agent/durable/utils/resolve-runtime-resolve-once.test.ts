/**
 * A worker new to a run rebuilds its runtime from the Mastra instance: tools, model, memory,
 * workspace and the processor pipeline. Under Factory each workspace or memory resolution is a
 * chain of database reads, so the rebuild must resolve each once and give the tools and the run
 * registry the same instances.
 *
 * The run is prepared on one Mastra instance and rebuilt on a second one that shares its storage,
 * as a worker process would. Recovery runs a real model step, so its case uses a mock model too.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LanguageModelV2 } from '@ai-sdk/provider-v5';
import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import type { Processor } from '../../../processors';
import { RequestContext } from '../../../request-context';
import { InMemoryStore } from '../../../storage';
import { createTool } from '../../../tools';
import type { CoreTool } from '../../../tools/types';
import { LocalFilesystem, Workspace } from '../../../workspace';
import { Agent } from '../../agent';
import { DurableStepIds } from '../constants';
import { createDurableAgent } from '../create-durable-agent';
import { __resetExecutionFencesForTests, ExecutionFence } from '../execution-fence';
import { getRunRegistryEntry, globalRunRegistry } from '../run-registry';
import { rebuildRunToolsFromMastra, resolveRuntimeDependencies } from './resolve-runtime';

const AGENT_ID = 'cold-rebuild-agent';

/** A model whose calls block until `release()`, then answer. */
function gatedModel() {
  let release!: () => void;
  const gate = new Promise<void>(resolve => (release = resolve));
  let signalEntered!: () => void;
  const entered = new Promise<void>(resolve => (signalEntered = resolve));
  const model = new MockLanguageModelV2({
    doStream: async () => {
      signalEntered();
      await gate;
      return {
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'response-metadata', id: 'resp-1', modelId: 'mock', timestamp: new Date(0) },
          { type: 'text-start', id: 'text-1' },
          { type: 'text-delta', id: 'text-1', delta: 'done' },
          { type: 'text-end', id: 'text-1' },
          { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
        ]),
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
      };
    },
  });
  return { model, release, entered };
}

describe('cold rebuild on a worker new to the run', () => {
  let basePath: string;

  beforeEach(async () => {
    basePath = await mkdtemp(join(tmpdir(), 'cold-rebuild-'));
  });

  afterEach(async () => {
    globalRunRegistry.clear();
    __resetExecutionFencesForTests();
    await rm(basePath, { recursive: true, force: true });
  });

  /**
   * One process's copy of the agent: every workspace resolution gets its own directory. With
   * `writesContext`, each resolution records something in the request context, as Factory's
   * resolvers do on a context restored from a run snapshot, so the preparation memo never keeps it.
   */
  function createProcess(
    storage: InMemoryStore,
    memory: MockMemory,
    {
      writesContext = false,
      failTools = false,
      model = new MockLanguageModelV2(),
      pubsub = new EventEmitterPubSub(),
      recovery = false,
      routedMemory,
      failModel = false,
      withWorkspace = true,
    }: {
      /** Without a workspace, no tool source asks for the model. */
      withWorkspace?: boolean;
      /** The `tools` function writes a route, and the memory function returns this once it is set. */
      routedMemory?: MockMemory;
      /** The model lookup throws. */
      failModel?: boolean;
      writesContext?: boolean;
      failTools?: boolean;
      model?: MockLanguageModelV2;
      pubsub?: EventEmitterPubSub;
      /** Persist running checkpoints, which recover() reads. */
      recovery?: boolean;
    } = {},
  ) {
    const calls = { workspace: 0, memory: 0 };
    let modelLookups = 0;
    const marker: Processor = { id: 'marker', processInput: async ({ messages }) => messages };
    const agent = new Agent({
      id: AGENT_ID,
      name: AGENT_ID,
      instructions: 'You are a helpful assistant.',
      model: () => {
        modelLookups++;
        if (failModel) throw new Error('model registry unreachable');
        return model as LanguageModelV2;
      },
      workspace: ({ requestContext }) => {
        calls.workspace++;
        if (!withWorkspace) return undefined;
        if (writesContext) requestContext.set('workspace-resolution', calls.workspace);
        return new Workspace({
          id: `workspace-${calls.workspace}`,
          filesystem: new LocalFilesystem({ basePath: join(basePath, `resolution-${calls.workspace}`) }),
        });
      },
      memory: ({ requestContext }) => {
        calls.memory++;
        if (writesContext) requestContext.set('memory-resolution', calls.memory);
        return routedMemory && requestContext.get('route') ? routedMemory : memory;
      },
      tools: ({ requestContext }) => {
        if (failTools) throw new Error('tool store unreachable');
        if (!routedMemory) return {};
        requestContext.set('route', 'from-tools');
        return {
          lookup: createTool({
            id: 'lookup',
            description: 'Reports the memory it got.',
            inputSchema: z.object({}),
            execute: async (_input, context) => ({ routed: context?.memory === routedMemory }),
          }),
        };
      },
      inputProcessors: () => [marker],
    });
    const durableAgent = createDurableAgent({ agent, pubsub });
    const mastra = new Mastra({
      logger: false,
      agents: { [AGENT_ID]: durableAgent as unknown as Agent },
      storage,
      pubsub,
      ...(recovery ? { recovery: { durableAgents: 'auto' as const } } : {}),
    });
    // Registering the agent resolves the workspace once with an empty context; not part of a run.
    calls.workspace = 0;
    calls.memory = 0;
    modelLookups = 0;
    return { mastra, durableAgent, calls, modelLookups: () => modelLookups };
  }

  async function prepareRun(worker: Parameters<typeof createProcess>[2] = {}) {
    const storage = new InMemoryStore();
    const memory = new MockMemory();
    const starter = createProcess(storage, memory);
    const { runId, workflowInput } = await starter.durableAgent.prepare('Hello', {
      requestContext: new RequestContext(),
      memory: { thread: 'thread-1', resource: 'resource-1' },
    });
    return { runId, workflowInput, worker: createProcess(storage, memory, worker) };
  }

  /** Writes a file through the tools' own workspace (no execution-time workspace is passed). */
  async function writeThroughTools(tools: Record<string, CoreTool>) {
    const writeFile = tools.mastra_workspace_write_file!;
    await writeFile.execute!({ path: 'probe.txt', content: 'written by a rebuilt tool' }, {
      toolCallId: 'probe',
      messages: [],
    } as any);
  }

  async function probeIn(workspace: Workspace | undefined) {
    return readFile(join((workspace!.filesystem as LocalFilesystem).basePath, 'probe.txt'), 'utf-8');
  }

  // Before: tool assembly resolved memory in each source that used it, the rebuild resolved both
  // again for the registry, and the processor pipeline resolved them again with no memo
  // (workspace 7, memory 10 per rebuild for this agent).
  it('resolves the workspace and memory once for a model step and registers the instances the tools use', async () => {
    const { runId, workflowInput, worker } = await prepareRun();

    const runtime = await resolveRuntimeDependencies({
      mastra: worker.mastra,
      runId,
      agentId: AGENT_ID,
      input: workflowInput,
    });

    expect(worker.calls).toEqual({ workspace: 1, memory: 1 });
    const entry = getRunRegistryEntry(runId, worker.mastra)!;
    expect(entry.workspace).toBe(runtime.workspace);
    await writeThroughTools(runtime.tools);
    await expect(probeIn(entry.workspace)).resolves.toBe('written by a rebuilt tool');
  });

  it('resolves the workspace and memory once for a tool step and registers the instances the tools use', async () => {
    const { runId, workflowInput, worker } = await prepareRun();

    const rebuilt = await rebuildRunToolsFromMastra({
      mastra: worker.mastra,
      runId,
      agentId: AGENT_ID,
      state: workflowInput.state,
      options: workflowInput.options,
      requestContextEntries: workflowInput.requestContextEntries,
      rehydrateProcessors: true,
    });

    expect(worker.calls).toEqual({ workspace: 1, memory: 1 });
    // The model the tools are built for, resolved before the tools function as at run start. It is not
    // stored: the entry stays one the model step completes.
    expect(worker.modelLookups()).toBe(1);
    const entry = getRunRegistryEntry(runId, worker.mastra)!;
    expect(entry.model).toBeUndefined();
    expect(entry.workspace).toBe(rebuilt!.workspace);
    await writeThroughTools(rebuilt!.tools);
    await expect(probeIn(entry.workspace)).resolves.toBe('written by a rebuilt tool');
  });

  // No tool source of this agent asks for the model, so before the tool build looked it up, a model
  // that cannot be resolved never reached a tool step. The lookup made for the tool build must not
  // change that.
  it('builds the tools of a tool step whose model lookup fails when no tool source needs the model', async () => {
    const { runId, workflowInput, worker } = await prepareRun({ failModel: true, withWorkspace: false });

    const rebuilt = await rebuildRunToolsFromMastra({
      mastra: worker.mastra,
      runId,
      agentId: AGENT_ID,
      state: workflowInput.state,
      options: workflowInput.options,
      requestContextEntries: workflowInput.requestContextEntries,
    });

    expect(worker.modelLookups()).toBe(1);
    expect(rebuilt).toBeDefined();
    expect(rebuilt!.memory).toBe(getRunRegistryEntry(runId, worker.mastra)?.memory);
  });

  // The lookup made for the tool build does not decide the outcome: a failure is left to the tool
  // build, which resolves the model where a source asks (here the workspace tools), as before. That
  // rebuild then recovers without processors and fails with a processor rebuild error when it restores
  // them, both as before.
  it.each([
    { rehydrateProcessors: false, fails: false },
    { rehydrateProcessors: true, fails: true },
  ])(
    'handles a tool step whose model lookup fails as before (processors: $rehydrateProcessors)',
    async ({ rehydrateProcessors, fails }) => {
      const { runId, workflowInput, worker } = await prepareRun({ failModel: true });

      const rebuilt = rebuildRunToolsFromMastra({
        mastra: worker.mastra,
        runId,
        agentId: AGENT_ID,
        state: workflowInput.state,
        options: workflowInput.options,
        requestContextEntries: workflowInput.requestContextEntries,
        rehydrateProcessors,
      });

      if (fails) {
        await expect(rebuilt).rejects.toThrow('Failed to rebuild processor pipeline');
      } else {
        await expect(rebuilt).resolves.toBeUndefined();
      }
    },
  );

  // A resolver that writes the context is never kept by the memo, so only the instances the rebuild
  // hands to tool assembly keep the tools and the registry on one workspace and one lookup. The
  // processor lists still resolve again: those lookups are the rest of the count.
  describe('with resolvers that write the request context', () => {
    it('gives a model step the instances it resolved before the tools', async () => {
      const { runId, workflowInput, worker } = await prepareRun({ writesContext: true });

      const runtime = await resolveRuntimeDependencies({
        mastra: worker.mastra,
        runId,
        agentId: AGENT_ID,
        input: workflowInput,
      });

      expect(worker.calls).toEqual({ workspace: 5, memory: 6 });
      const entry = getRunRegistryEntry(runId, worker.mastra)!;
      await writeThroughTools(runtime.tools);
      await expect(probeIn(entry.workspace)).resolves.toBe('written by a rebuilt tool');
    });

    it('gives a tool step the instances it resolved before the tools', async () => {
      const { runId, workflowInput, worker } = await prepareRun({ writesContext: true });

      const rebuilt = await rebuildRunToolsFromMastra({
        mastra: worker.mastra,
        runId,
        agentId: AGENT_ID,
        state: workflowInput.state,
        options: workflowInput.options,
        requestContextEntries: workflowInput.requestContextEntries,
        rehydrateProcessors: true,
      });

      expect(worker.calls).toEqual({ workspace: 5, memory: 6 });
      const entry = getRunRegistryEntry(runId, worker.mastra)!;
      await writeThroughTools(rebuilt!.tools);
      await expect(probeIn(entry.workspace)).resolves.toBe('written by a rebuilt tool');
    });

    it('gives a recovered run the instances it resolved before the tools', async () => {
      const storage = new InMemoryStore();
      const memory = new MockMemory({ storage });
      const crashed = gatedModel();
      const pubsub = new EventEmitterPubSub();
      const starter = createProcess(storage, memory, { model: crashed.model, pubsub, recovery: true });
      const started = await starter.durableAgent.stream('Hello', {
        memory: { thread: 'thread-1', resource: 'resource-1' },
      });
      const { runId } = started;
      await crashed.entered;
      const workflows = (await storage.getStore('workflows'))!;
      await expect
        .poll(() => workflows.getWorkflowRunById({ runId, workflowName: DurableStepIds.AGENTIC_LOOP }))
        .not.toBeNull();
      // The process dies: its execution gives the run up and nothing it does afterwards lands.
      const fence = ExecutionFence.getLocalActive(runId)!;
      await fence.abandon();
      crashed.release();
      await fence.whenSettled;
      started.cleanup();
      globalRunRegistry.clear();
      __resetExecutionFencesForTests();

      const next = gatedModel();
      const worker = createProcess(storage, memory, { writesContext: true, model: next.model, pubsub });
      const recovered = await worker.durableAgent.recover(runId, { force: true });
      try {
        await next.entered;
        const entry = globalRunRegistry.get(runId)!;
        expect(worker.calls).toEqual({ workspace: 5, memory: 7 });
        await writeThroughTools(entry.tools!);
        await expect(probeIn(entry.workspace)).resolves.toBe('written by a rebuilt tool');
      } finally {
        next.release();
        for await (const _chunk of recovered.fullStream) {
          // drain
        }
        recovered.cleanup();
      }
    });
  });

  // Recovery hands the memory it resolved to tool assembly. A `tools` function that writes the route
  // memory reads makes the tools resolve their own after it, as they did at run start.
  it('gives the tools of a recovered run the memory a rerouting tools function selects', async () => {
    const storage = new InMemoryStore();
    const memory = new MockMemory({ storage });
    const routedMemory = new MockMemory({ storage });
    const crashed = gatedModel();
    const pubsub = new EventEmitterPubSub();
    const starter = createProcess(storage, memory, { model: crashed.model, pubsub, recovery: true, routedMemory });
    const started = await starter.durableAgent.stream('Hello', {
      memory: { thread: 'thread-1', resource: 'resource-1' },
    });
    const { runId } = started;
    await crashed.entered;
    const workflows = (await storage.getStore('workflows'))!;
    await expect
      .poll(() => workflows.getWorkflowRunById({ runId, workflowName: DurableStepIds.AGENTIC_LOOP }))
      .not.toBeNull();
    const fence = ExecutionFence.getLocalActive(runId)!;
    await fence.abandon();
    crashed.release();
    await fence.whenSettled;
    started.cleanup();
    globalRunRegistry.clear();
    __resetExecutionFencesForTests();

    const next = gatedModel();
    const worker = createProcess(storage, memory, { model: next.model, pubsub, routedMemory });
    const recovered = await worker.durableAgent.recover(runId, { force: true });
    try {
      await next.entered;
      const entry = globalRunRegistry.get(runId)!;
      await expect(entry.tools!.lookup!.execute!({}, { toolCallId: 'probe', messages: [] } as any)).resolves.toEqual({
        routed: true,
      });
      // The run state keeps the memory resolved before the tools, as at run start.
      expect(entry.memory).toBe(memory);
    } finally {
      next.release();
      for await (const _chunk of recovered.fullStream) {
        // drain
      }
      recovered.cleanup();
    }
  });

  // The rebuild's memo is closed with it: a later lookup on its context resolves again instead of
  // reusing what the rebuild resolved.
  describe('closes the rebuild memo', () => {
    it('after a tool step, before the request context is parked on the registry', async () => {
      const { runId, workflowInput, worker } = await prepareRun();
      const rebuilt = await rebuildRunToolsFromMastra({
        mastra: worker.mastra,
        runId,
        agentId: AGENT_ID,
        state: workflowInput.state,
        options: workflowInput.options,
        requestContextEntries: workflowInput.requestContextEntries,
        rehydrateProcessors: true,
      });

      await worker.durableAgent.getWorkspace({ requestContext: rebuilt!.requestContext });

      expect(worker.calls.workspace).toBe(2);
    });

    // Without a snapshot the rebuild runs on the step's own run-level context, which the step's tools
    // keep using afterwards.
    it.each([
      { step: 'model step', failTools: false },
      { step: 'model step whose rebuild fails', failTools: true },
    ])('after a $step', async ({ failTools }) => {
      const { runId, workflowInput, worker } = await prepareRun({ failTools });
      const requestContext = new RequestContext();

      // A failed rebuild may end the step; the memo must be closed either way.
      await resolveRuntimeDependencies({
        mastra: worker.mastra,
        runId,
        agentId: AGENT_ID,
        input: { ...workflowInput, requestContextEntries: undefined },
        requestContext,
      }).catch(() => undefined);
      const before = worker.calls.workspace;
      await worker.durableAgent.getWorkspace({ requestContext });

      expect(worker.calls.workspace).toBe(before + 1);
    });

    it('after a tool step whose rebuild fails', async () => {
      const { runId, workflowInput, worker } = await prepareRun({ failTools: true });
      const requestContext = new RequestContext();

      const rebuilt = await rebuildRunToolsFromMastra({
        mastra: worker.mastra,
        runId,
        agentId: AGENT_ID,
        state: workflowInput.state,
        options: workflowInput.options,
        requestContext,
      });
      expect(rebuilt).toBeUndefined();
      const before = worker.calls.workspace;
      await worker.durableAgent.getWorkspace({ requestContext });

      expect(worker.calls.workspace).toBe(before + 1);
    });
  });
});
