/**
 * The tool calls of one model step can reach a process new to the run together. Each needs the run's
 * tools rebuilt; the rebuild assembles every tool source and resolves memory, workspace and processors,
 * 10 to 14 s on a Factory deployment. Steps that would build the same thing share one build.
 *
 * The run is prepared on one Mastra instance and rebuilt on a second that shares its storage, as a
 * worker process would. These cases call the rebuild directly: a run cannot make two segments or two
 * scope grants overlap on purpose. The end-to-end case is in
 * `observability/mastra/src/durable-agent-shared-cold-build.integration.test.ts`.
 */
import type { LanguageModelV2 } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import type { Processor } from '../../../processors';
import { RequestContext } from '../../../request-context';
import { InMemoryStore } from '../../../storage';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';
import { createDurableAgent } from '../create-durable-agent';
import { DURABLE_CONTEXT_SEGMENT_KEY, getRunRegistryEntry, globalRunRegistry } from '../run-registry';
import { DurableProcessorRebuildError, rebuildRunToolsFromMastra, resolveRuntimeDependencies } from './resolve-runtime';

const AGENT_ID = 'shared-build-agent';

/** One process's copy of the agent. Its `tools` callback counts builds and can be held open or made to fail. */
function createProcess(storage: InMemoryStore, memory: MockMemory) {
  const calls = { tools: 0, workspace: 0, memory: 0, model: 0 };
  const buildContexts: RequestContext[] = [];
  let release: () => void = () => {};
  let held: Promise<void> = Promise.resolve();
  let failNext = false;
  const marker: Processor = { id: 'marker', processInput: async ({ messages }) => messages };
  const model = new MockLanguageModelV2();
  const agent = new Agent({
    id: AGENT_ID,
    name: AGENT_ID,
    instructions: 'You are a helpful assistant.',
    model: () => {
      calls.model++;
      return model as LanguageModelV2;
    },
    memory: () => {
      calls.memory++;
      return memory;
    },
    workspace: () => {
      calls.workspace++;
      return undefined;
    },
    tools: async ({ requestContext }) => {
      const build = ++calls.tools;
      buildContexts[build - 1] = requestContext;
      await held;
      if (failNext) {
        failNext = false;
        throw new Error('tool store unreachable');
      }
      return {
        lookup: createTool({
          id: 'lookup',
          description: `build ${build}`,
          inputSchema: z.object({ q: z.string() }),
          execute: async ({ q }) => ({ q, build }),
        }),
      };
    },
    inputProcessors: () => [marker],
  });
  const durableAgent = createDurableAgent({ agent });
  const mastra = new Mastra({ logger: false, agents: { [AGENT_ID]: durableAgent as unknown as Agent }, storage });
  return {
    mastra,
    durableAgent,
    calls,
    buildContexts,
    /** Holds every `tools` call open until the returned function runs. */
    hold() {
      held = new Promise<void>(resolve => (release = resolve));
      return () => release();
    },
    failNextBuild() {
      failNext = true;
    },
  };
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
  // Registering the agent resolves some of these once; not part of the run.
  Object.assign(worker.calls, { tools: 0, workspace: 0, memory: 0, model: 0 });
  return { runId, workflowInput, worker };
}

type Run = Awaited<ReturnType<typeof prepareRun>>;

/** The ids of the processors a step runs; the agent combines them into one workflow of processor steps. */
function processorIds(processors: unknown[] | undefined): string[] {
  return (processors ?? []).flatMap(processor => Object.keys((processor as { steps?: object }).steps ?? {}));
}

function segmentContext(segment: string) {
  return new RequestContext([[DURABLE_CONTEXT_SEGMENT_KEY, segment]]);
}

/** The run's request-context snapshot, as the tool step and the model step restore it. */
function snapshotOf({ workflowInput }: Run) {
  return workflowInput.requestContextEntries ?? { tenant: 'acme' };
}

/**
 * A tool step's rebuild, as the tool step calls it. Without `restoresSnapshot` it is called as the
 * mapping step calls it, which passes no snapshot and builds on the step's own context.
 */
function toolStepRebuild(
  run: Run,
  {
    segment = 'segment-1',
    scopes,
    rehydrateProcessors = true,
    restoresSnapshot = true,
  }: { segment?: string; scopes?: string[]; rehydrateProcessors?: boolean; restoresSnapshot?: boolean } = {},
) {
  const { runId, workflowInput, worker } = run;
  return rebuildRunToolsFromMastra({
    mastra: worker.mastra,
    runId,
    agentId: AGENT_ID,
    state: { ...workflowInput.state, ...(scopes ? { scopeGrant: { version: 1, scopes } } : {}) },
    options: workflowInput.options,
    requestContextEntries: restoresSnapshot ? snapshotOf(run) : undefined,
    requestContext: segmentContext(segment),
    rehydrateProcessors,
  });
}

describe('tool steps that reach a process new to the run together', () => {
  afterEach(() => {
    globalRunRegistry.clear();
  });

  it('share one build: ten steps of one segment resolve tools, memory and workspace once', async () => {
    const run = await prepareRun();
    const release = run.worker.hold();

    const steps = Array.from({ length: 10 }, () => toolStepRebuild(run));
    release();
    const rebuilt = await Promise.all(steps);

    expect(run.worker.calls).toMatchObject({ tools: 1, workspace: 1, memory: 1 });
    for (const step of rebuilt) expect(step!.tools.lookup).toBe(rebuilt[0]!.tools.lookup);
    // Every step runs the tools with the context they were built with, and the registry says so.
    const entry = getRunRegistryEntry(run.runId, run.worker.mastra)!;
    expect(entry.tools.lookup).toBe(rebuilt[0]!.tools.lookup);
    expect(entry.toolsRequestContext).toBe(run.worker.buildContexts[0]);
    for (const step of rebuilt) expect(step!.requestContext).toBe(run.worker.buildContexts[0]);
  });

  it.each([
    { differs: 'a later segment', other: { segment: 'segment-2' } },
    { differs: 'a different scope grant', other: { scopes: ['billing:read'] } },
    { differs: 'a different output-processor variant', other: { rehydrateProcessors: false } },
    { differs: 'no snapshot to restore', other: { restoresSnapshot: false } },
  ])('do not share with a step that has $differs', async ({ other }) => {
    const run = await prepareRun();
    const release = run.worker.hold();

    const steps = [toolStepRebuild(run), toolStepRebuild(run, other), toolStepRebuild(run)];
    release();
    await Promise.all(steps);

    expect(run.worker.calls.tools).toBe(2);
  });

  // The registry's tools and the context they write to come from one build, whichever build finished first.
  it('keeps the entry on one build when builds of two segments race', async () => {
    const run = await prepareRun();
    globalRunRegistry.set(run.runId, { isPlaceholder: true, tools: {} } as any, run.worker.mastra);
    const release = run.worker.hold();

    const steps = [toolStepRebuild(run, { segment: 'segment-1' }), toolStepRebuild(run, { segment: 'segment-2' })];
    release();
    await Promise.all(steps);

    const entry = getRunRegistryEntry(run.runId, run.worker.mastra)!;
    const build = Number(/build (\d+)/.exec(entry.tools.lookup!.description ?? '')![1]);
    expect(entry.toolsRequestContext).toBe(run.worker.buildContexts[build - 1]);
  });

  it('build again for a step that arrives after the build settled', async () => {
    const run = await prepareRun();
    await toolStepRebuild(run);
    await toolStepRebuild(run);

    // The tool step itself finds the tools in the entry and does not call the rebuild; a step that does
    // call it starts a new build instead of reusing a finished one.
    expect(run.worker.calls.tools).toBe(2);
  });

  // Each step applies its own rule to the shared failure, as it would to a failure of its own build.
  it.each([
    { rule: 'throws: processors cannot be rebuilt', rehydrateProcessors: true },
    { rule: 'recovers: the step falls back without the tools', rehydrateProcessors: false },
  ])(
    'hand a failed build to every step that waited for it, and never to a later one ($rule)',
    async ({ rehydrateProcessors }) => {
      const run = await prepareRun();
      run.worker.failNextBuild();
      const release = run.worker.hold();

      const steps = Array.from({ length: 5 }, () => toolStepRebuild(run, { rehydrateProcessors }));
      release();
      const outcomes = await Promise.allSettled(steps);

      expect(run.worker.calls.tools).toBe(1);
      for (const outcome of outcomes) {
        if (rehydrateProcessors) {
          expect(outcome.status).toBe('rejected');
          expect((outcome as PromiseRejectedResult).reason).toBeInstanceOf(DurableProcessorRebuildError);
        } else {
          expect(outcome).toEqual({ status: 'fulfilled', value: undefined });
        }
      }

      const retry = await toolStepRebuild(run, { rehydrateProcessors });
      expect(run.worker.calls.tools).toBe(2);
      expect(retry?.tools.lookup).toBeDefined();
    },
  );
});

describe('a model step after tool steps rebuilt the run on this process', () => {
  afterEach(() => {
    globalRunRegistry.clear();
  });

  function modelStep(run: Run, segment = 'segment-1') {
    const { runId, workflowInput, worker } = run;
    return resolveRuntimeDependencies({
      mastra: worker.mastra,
      runId,
      agentId: AGENT_ID,
      input: { ...workflowInput, requestContextEntries: snapshotOf(run) },
      requestContext: segmentContext(segment),
      stepSegment: segment,
    });
  }

  it('reuses their tools, memory and workspace and resolves only the model', async () => {
    const run = await prepareRun();
    globalRunRegistry.set(run.runId, { isPlaceholder: true, tools: {} } as any, run.worker.mastra);
    const rebuilt = await toolStepRebuild(run);
    const resolvesBefore = { ...run.worker.calls };

    const runtime = await modelStep(run);

    // Only the model is resolved again (the model list resolves it too).
    expect(run.worker.calls).toMatchObject({ tools: 1, workspace: 1, memory: 1 });
    expect(run.worker.calls.model).toBeGreaterThan(resolvesBefore.model);
    expect(runtime.tools.lookup).toBe(rebuilt!.tools.lookup);
    expect(runtime.memory).toBe(rebuilt!.memory);
    expect(runtime.saveQueueManager).toBeDefined();
    expect(processorIds(runtime.inputProcessors)).toContain('processor:marker');
    expect((runtime.model as { __metadataOnly?: boolean }).__metadataOnly).toBeUndefined();
    expect(getRunRegistryEntry(run.runId, run.worker.mastra)!.isPlaceholder).toBe(false);
  });

  // Tool steps that leave output processing to the caller rebuild no processors. The model step must
  // still run its input processors (skills, workspace instructions), so it lists them itself.
  it('lists the processors itself when the tool steps rebuilt none', async () => {
    const run = await prepareRun();
    await toolStepRebuild(run, { rehydrateProcessors: false });
    expect(getRunRegistryEntry(run.runId, run.worker.mastra)!.inputProcessors).toBeUndefined();

    const runtime = await modelStep(run);

    expect(run.worker.calls.tools).toBe(1);
    expect(processorIds(runtime.inputProcessors)).toContain('processor:marker');
  });

  // The model step's own grant is the one the run's tool results left, which can be narrower.
  it.each([
    { builtFor: 'another segment', toolStep: { segment: 'segment-0' } },
    { builtFor: 'a wider scope grant', toolStep: { scopes: ['billing:read'] } },
    { builtFor: 'a step that restored no snapshot', toolStep: { restoresSnapshot: false } },
  ])('rebuilds in full when the tools were built for $builtFor', async ({ toolStep }) => {
    const run = await prepareRun();
    await toolStepRebuild(run, toolStep);

    await modelStep(run);

    expect(run.worker.calls.tools).toBe(2);
  });
});
