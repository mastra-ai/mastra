/**
 * A worker new to a run rebuilds its runtime from the Mastra instance: tools, model, memory,
 * workspace and the processor pipeline. Under Factory each workspace or memory resolution is a
 * chain of database reads, so the rebuild must resolve each once and give the tools and the run
 * registry the same instances.
 *
 * The run is prepared on one Mastra instance and rebuilt on a second one that shares its storage,
 * as a worker process would. No model call happens here, so the model is a stub rather than aimock.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import type { Processor } from '../../../processors';
import { RequestContext } from '../../../request-context';
import { InMemoryStore } from '../../../storage';
import type { CoreTool } from '../../../tools/types';
import { LocalFilesystem, Workspace } from '../../../workspace';
import { Agent } from '../../agent';
import { createDurableAgent } from '../create-durable-agent';
import { getRunRegistryEntry } from '../run-registry';
import { rebuildRunToolsFromMastra, resolveRuntimeDependencies } from './resolve-runtime';

const AGENT_ID = 'cold-rebuild-agent';

describe('cold rebuild on a worker new to the run', () => {
  let basePath: string;

  beforeEach(async () => {
    basePath = await mkdtemp(join(tmpdir(), 'cold-rebuild-'));
  });

  afterEach(async () => {
    await rm(basePath, { recursive: true, force: true });
  });

  /** One process's copy of the agent: every workspace resolution gets its own directory. */
  function createProcess(storage: InMemoryStore, memory: MockMemory) {
    const calls = { workspace: 0, memory: 0 };
    const marker: Processor = { id: 'marker', processInput: async ({ messages }) => messages };
    const agent = new Agent({
      id: AGENT_ID,
      name: AGENT_ID,
      instructions: 'You are a helpful assistant.',
      model: new MockLanguageModelV2(),
      workspace: () => {
        calls.workspace++;
        return new Workspace({
          id: `workspace-${calls.workspace}`,
          filesystem: new LocalFilesystem({ basePath: join(basePath, `resolution-${calls.workspace}`) }),
        });
      },
      memory: () => {
        calls.memory++;
        return memory;
      },
      inputProcessors: () => [marker],
    });
    const durableAgent = createDurableAgent({ agent, pubsub: new EventEmitterPubSub() });
    const mastra = new Mastra({ logger: false, agents: { [AGENT_ID]: durableAgent as unknown as Agent }, storage });
    return { mastra, durableAgent, calls };
  }

  async function prepareRun() {
    const storage = new InMemoryStore();
    const memory = new MockMemory();
    const starter = createProcess(storage, memory);
    const { runId, workflowInput } = await starter.durableAgent.prepare('Hello', {
      requestContext: new RequestContext(),
      memory: { thread: 'thread-1', resource: 'resource-1' },
    });
    const worker = createProcess(storage, memory);
    // Registering the agent resolves the workspace once with an empty context; not part of the run.
    worker.calls.workspace = 0;
    worker.calls.memory = 0;
    return { runId, workflowInput, worker };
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
    const entry = getRunRegistryEntry(runId, worker.mastra)!;
    expect(entry.workspace).toBe(rebuilt!.workspace);
    await writeThroughTools(rebuilt!.tools);
    await expect(probeIn(entry.workspace)).resolves.toBe('written by a rebuilt tool');
  });

  // The memo of the rebuild is closed with it: a later lookup on the parked context resolves again.
  it('closes the rebuild memo before the request context is parked on the registry', async () => {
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
});
