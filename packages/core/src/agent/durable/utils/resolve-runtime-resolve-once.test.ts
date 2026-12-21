/**
 * A worker new to a run rebuilds its runtime from the Mastra instance: tools, model, memory,
 * workspace and the processor pipeline, in the same order as before. Under Factory each workspace
 * or memory resolution is a chain of database reads. The rebuild runs with the preparation memo
 * open on its request context, so a lookup repeated on an unchanged context reuses the first one's
 * result, and a lookup after a write to the context resolves again.
 *
 * The run is prepared on one Mastra instance and rebuilt on a second one that shares its storage,
 * as a worker process would.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LanguageModelV2 } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import type { Processor } from '../../../processors';
import { RequestContext } from '../../../request-context';
import { InMemoryStore } from '../../../storage';
import type { CoreTool } from '../../../tools/types';
import { LocalFilesystem, Workspace } from '../../../workspace';
import { Agent } from '../../agent';
import { createDurableAgent } from '../create-durable-agent';
import { __resetExecutionFencesForTests } from '../execution-fence';
import { getRunRegistryEntry, globalRunRegistry } from '../run-registry';
import { rebuildRunToolsFromMastra, resolveRuntimeDependencies } from './resolve-runtime';

const AGENT_ID = 'cold-rebuild-agent';

describe('cold rebuild on a worker new to the run', () => {
  let basePath: string;
  const instances: Mastra[] = [];

  beforeEach(async () => {
    basePath = await mkdtemp(join(tmpdir(), 'cold-rebuild-'));
  });

  afterEach(async () => {
    // Each instance registers process-global hooks even without workers.
    for (const mastra of instances.splice(0)) mastra.__unregisterHooks();
    globalRunRegistry.clear();
    __resetExecutionFencesForTests();
    await rm(basePath, { recursive: true, force: true });
  });

  /**
   * One process's copy of the agent: every workspace resolution gets its own directory. With
   * `toolsWrite`, the agent's `tools` function writes a routing key to the request context; with
   * `workspaceWrites`, every workspace resolution writes a new value to it.
   */
  function createProcess(
    storage: InMemoryStore,
    memory: MockMemory,
    {
      failTools = false,
      toolsWrite = false,
      workspaceWrites = false,
    }: { failTools?: boolean; toolsWrite?: boolean; workspaceWrites?: boolean } = {},
  ) {
    const calls = { workspace: 0, memory: 0 };
    /** The route each memory resolution saw. */
    const memoryRoutes: unknown[] = [];
    const marker: Processor = { id: 'marker', processInput: async ({ messages }) => messages };
    const agent = new Agent({
      id: AGENT_ID,
      name: AGENT_ID,
      instructions: 'You are a helpful assistant.',
      model: new MockLanguageModelV2() as LanguageModelV2,
      workspace: ({ requestContext }) => {
        calls.workspace++;
        if (workspaceWrites) requestContext.set('workspace-resolution', calls.workspace);
        return new Workspace({
          id: `workspace-${calls.workspace}`,
          filesystem: new LocalFilesystem({ basePath: join(basePath, `resolution-${calls.workspace}`) }),
        });
      },
      memory: ({ requestContext }) => {
        calls.memory++;
        memoryRoutes.push(requestContext.get('route'));
        return memory;
      },
      tools: ({ requestContext }) => {
        if (failTools) throw new Error('tool store unreachable');
        if (toolsWrite) requestContext.set('route', 'from-tools');
        return {};
      },
      inputProcessors: () => [marker],
    });
    const durableAgent = createDurableAgent({ agent });
    const mastra = new Mastra({
      logger: false,
      agents: { [AGENT_ID]: durableAgent as unknown as Agent },
      storage,
    });
    instances.push(mastra);
    // Registering the agent resolves the workspace once with an empty context; not part of a run.
    calls.workspace = 0;
    calls.memory = 0;
    return { mastra, durableAgent, calls, memoryRoutes };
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

  function rebuildToolStep(
    worker: ReturnType<typeof createProcess>,
    runId: string,
    workflowInput: Awaited<ReturnType<typeof prepareRun>>['workflowInput'],
  ) {
    return rebuildRunToolsFromMastra({
      mastra: worker.mastra,
      runId,
      agentId: AGENT_ID,
      state: workflowInput.state,
      options: workflowInput.options,
      requestContextEntries: workflowInput.requestContextEntries,
      rehydrateProcessors: true,
    });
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

  // Before this change the rebuild resolved each in every tool source that used it, again for the
  // registry and again for each processor list: workspace 7, memory 10 per rebuild for this agent.
  // Tool assembly now resolves each once (6, 7 with the memo off); with the memo and nothing written
  // to the context, each later lookup reuses the first.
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

    const rebuilt = await rebuildToolStep(worker, runId, workflowInput);

    expect(worker.calls).toEqual({ workspace: 1, memory: 1 });
    const entry = getRunRegistryEntry(runId, worker.mastra)!;
    expect(entry.workspace).toBe(rebuilt!.workspace);
    await writeThroughTools(rebuilt!.tools);
    await expect(probeIn(entry.workspace)).resolves.toBe('written by a rebuilt tool');
  });

  // The rule the memo keeps: every function runs where it ran before, and a lookup is skipped only
  // when an identical one was made on an unchanged context. A write is seen by every lookup after it.
  describe.each([
    { step: 'model step', rebuild: 'model' },
    { step: 'tool step', rebuild: 'tool' },
  ] as const)('on a $step', ({ rebuild }) => {
    const run = async (worker: Parameters<typeof createProcess>[2]) => {
      const { runId, workflowInput, worker: process } = await prepareRun(worker);
      if (rebuild === 'model') {
        await resolveRuntimeDependencies({ mastra: process.mastra, runId, agentId: AGENT_ID, input: workflowInput });
      } else {
        await rebuildToolStep(process, runId, workflowInput);
      }
      return process;
    };

    // The `tools` function runs first in tool assembly, so every lookup comes after its write and
    // sees it, as without the memo. Nothing writes after it, so the later lookups reuse the first.
    it('lets every lookup see what the tools function wrote', async () => {
      const worker = await run({ toolsWrite: true });

      expect(worker.calls).toEqual({ workspace: 1, memory: 1 });
      expect(worker.memoryRoutes).toEqual(['from-tools']);
    });

    // A workspace resolver that writes a new value on every call changes the context each time. Every
    // workspace lookup comes after the previous one's write, so each is made, as without the memo
    // (6). A memory lookup is reused only when no workspace lookup ran since the last one (5 of 7).
    it('repeats every lookup made after a write', async () => {
      const worker = await run({ workspaceWrites: true });

      expect(worker.calls).toEqual({ workspace: 6, memory: 5 });
    });
  });

  // The rebuild's memo is closed with it: a later lookup on its context resolves again instead of
  // reusing what the rebuild resolved.
  describe('closes the rebuild memo', () => {
    it('after a tool step, before the request context is parked on the registry', async () => {
      const { runId, workflowInput, worker } = await prepareRun();
      const rebuilt = await rebuildToolStep(worker, runId, workflowInput);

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
