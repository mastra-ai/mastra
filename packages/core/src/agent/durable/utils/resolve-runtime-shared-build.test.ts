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
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { AISDKV5LanguageModel } from '../../../llm/model/aisdk/v5/model';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import { wrapMastra } from '../../../observability';
import type { Processor } from '../../../processors';
import { RequestContext } from '../../../request-context';
import { InMemoryStore } from '../../../storage';
import { createTool, webSearchTool } from '../../../tools';
import { Agent } from '../../agent';
import type { ToolsInput } from '../../types';
import { ensureRemoteAbortListener } from '../abort-transport';
import { createDurableAgent } from '../create-durable-agent';
import { DURABLE_CONTEXT_SEGMENT_KEY, getRunRegistryEntry, globalRunRegistry } from '../run-registry';
import type { RestoreRuntimeTrace } from './resolve-runtime';
import {
  DurableProcessorRebuildError,
  rebuildRunToolsFromMastra,
  rebuildToolsForSegment,
  resolveRuntimeDependencies,
} from './resolve-runtime';

const AGENT_ID = 'shared-build-agent';

interface ProcessConfig {
  /** The model the agent's `model` function returns on its `call`-th resolution. */
  modelFor?: (call: number) => LanguageModelV2;
  /** What the agent's `tools` callback returns instead of the `lookup` tool. */
  tools?: ToolsInput;
  outputProcessors?: Processor[];
}

/**
 * One process's copy of the agent. Its `tools` callback counts builds and can be held open or made to
 * fail; its model lookup can be made to fail once. The tool records each call it runs.
 */
function createProcess(storage: InMemoryStore, memory: MockMemory, config: ProcessConfig = {}) {
  const calls = { tools: 0, workspace: 0, memory: 0, model: 0 };
  const buildContexts: RequestContext[] = [];
  const toolRuns: Array<{ q: string; toolCallId?: string; aborted?: boolean }> = [];
  let held: Promise<void> = Promise.resolve();
  let buildEntered: () => void = () => {};
  let failNextBuild = false;
  let nextBuildFailure: unknown;
  let modelFailuresLeft = 0;
  const marker: Processor = { id: 'marker', processInput: async ({ messages }) => messages };
  const model = new MockLanguageModelV2();
  const agent = new Agent({
    id: AGENT_ID,
    name: AGENT_ID,
    instructions: 'You are a helpful assistant.',
    model: () => {
      calls.model++;
      if (modelFailuresLeft > 0) {
        modelFailuresLeft--;
        throw new Error('model store unreachable');
      }
      return config.modelFor?.(calls.model) ?? (model as LanguageModelV2);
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
      buildEntered();
      await held;
      if (failNextBuild) {
        failNextBuild = false;
        throw nextBuildFailure;
      }
      if (config.tools) return config.tools;
      return {
        lookup: createTool({
          id: 'lookup',
          description: `build ${build}`,
          inputSchema: z.object({ q: z.string() }),
          execute: async ({ q }, context) => {
            // Lets a test abort one call's signal while the others run.
            await new Promise(resolve => setTimeout(resolve, 10));
            toolRuns.push({ q, toolCallId: context?.agent?.toolCallId, aborted: context?.abortSignal?.aborted });
            return { q, build };
          },
        }),
      };
    },
    inputProcessors: () => [marker],
    ...(config.outputProcessors ? { outputProcessors: config.outputProcessors } : {}),
  });
  const durableAgent = createDurableAgent({ agent });
  const mastra = new Mastra({ logger: false, agents: { [AGENT_ID]: durableAgent as unknown as Agent }, storage });
  return {
    mastra,
    durableAgent,
    calls,
    buildContexts,
    toolRuns,
    /**
     * Holds every `tools` call open until `release` runs. `entered` resolves once a build is inside the
     * callback, so callers started after it arrive while that build is pending.
     */
    hold() {
      let release!: () => void;
      held = new Promise<void>(resolve => (release = resolve));
      const entered = new Promise<void>(resolve => (buildEntered = resolve));
      return { release, entered };
    },
    /** The next `tools` call rejects, with `reason` when given. */
    failNextBuild(...reason: [unknown?]) {
      failNextBuild = true;
      nextBuildFailure = reason.length > 0 ? reason[0] : new Error('tool store unreachable');
    },
    failNextModel() {
      modelFailuresLeft = 1;
    },
    failModel(times: number) {
      modelFailuresLeft = times;
    },
  };
}

async function prepareRun(workerConfig: ProcessConfig = {}) {
  const storage = new InMemoryStore();
  const memory = new MockMemory();
  const starter = createProcess(storage, memory);
  const { runId, workflowInput } = await starter.durableAgent.prepare('Hello', {
    requestContext: new RequestContext(),
    memory: { thread: 'thread-1', resource: 'resource-1' },
  });
  const newWorker = () => {
    const worker = createProcess(storage, memory, workerConfig);
    // Registering the agent resolves some of these once; not part of the run.
    Object.assign(worker.calls, { tools: 0, workspace: 0, memory: 0, model: 0 });
    return worker;
  };
  return { runId, workflowInput, worker: newWorker(), newWorker };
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
type Worker = ReturnType<typeof createProcess>;

interface ToolStepOptions {
  segment?: string;
  scopes?: string[];
  rehydrateProcessors?: boolean;
  restoresSnapshot?: boolean;
  /** The worker the step runs on; the run's first worker by default. */
  worker?: Worker;
  /** The instance the step passes, for example a tracing proxy of the worker's. */
  mastra?: Mastra;
  abortSignal?: AbortSignal;
  restoreTrace?: RestoreRuntimeTrace;
}

/** A restore trace whose span records how it ended. */
function recordingTrace() {
  const ended: Array<{ how: 'end' | 'error'; metadata?: Record<string, unknown> }> = [];
  const span = {
    createChildSpan: () => ({ end: () => {}, error: () => {}, update: () => {} }),
    end: (options?: { metadata?: Record<string, unknown> }) => ended.push({ how: 'end', metadata: options?.metadata }),
    error: (options?: { metadata?: Record<string, unknown> }) =>
      ended.push({ how: 'error', metadata: options?.metadata }),
  };
  const opened: Array<{ attributes?: Record<string, unknown> }> = [];
  const parent = {
    createChildSpan: (options: { attributes?: Record<string, unknown> }) => {
      opened.push(options);
      return span;
    },
  };
  const trace: RestoreRuntimeTrace = { caller: 'tool-step', parent: () => parent as any };
  return { trace, ended, opened };
}

function toolStepRebuild(run: Run, options: ToolStepOptions = {}) {
  const { segment = 'segment-1', scopes, rehydrateProcessors = true, restoresSnapshot = true } = options;
  const worker = options.worker ?? run.worker;
  return rebuildRunToolsFromMastra({
    mastra: options.mastra ?? worker.mastra,
    runId: run.runId,
    agentId: AGENT_ID,
    state: { ...run.workflowInput.state, ...(scopes ? { scopeGrant: { version: 1, scopes } } : {}) },
    options: run.workflowInput.options,
    requestContextEntries: restoresSnapshot ? snapshotOf(run) : undefined,
    requestContext: segmentContext(segment),
    rehydrateProcessors,
    abortSignal: options.abortSignal,
    restoreTrace: options.restoreTrace,
  });
}

/**
 * Starts half the steps, waits until their build is inside the agent's `tools` callback, then starts the
 * rest, so they arrive while that build is pending. Releases the build and returns every step.
 */
async function burst<T>(worker: Worker, count: number, step: () => Promise<T>): Promise<T[]> {
  const { release, entered } = worker.hold();
  const early = Array.from({ length: Math.ceil(count / 2) }, step);
  await Promise.race([entered, failAfter(5000, 'no build started on this worker')]);
  const late = Array.from({ length: Math.floor(count / 2) }, step);
  release();
  return Promise.all([...early, ...late]);
}

/** Rejects after `ms` with `message`, so a wait that should end fails with a reason instead of a test timeout. */
function failAfter(ms: number, message: string): Promise<never> {
  return new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms));
}

/** Whether `promise` is still pending after the current macrotask queue drains. */
async function isPending(promise: Promise<unknown>): Promise<boolean> {
  const pending = Symbol('pending');
  const winner = await Promise.race([
    promise.catch(() => undefined),
    new Promise(r => setTimeout(() => r(pending), 20)),
  ]);
  return winner === pending;
}

describe('tool steps that reach a process new to the run together', () => {
  afterEach(() => {
    globalRunRegistry.clear();
  });

  it('share one build: ten steps of one segment, half of them arriving while it runs, resolve once', async () => {
    const run = await prepareRun();

    const rebuilt = await burst(run.worker, 10, () => toolStepRebuild(run));

    expect(run.worker.calls).toMatchObject({ tools: 1, workspace: 1, memory: 1 });
    for (const step of rebuilt) expect(step!.tools.lookup).toBe(rebuilt[0]!.tools.lookup);
    // Every step runs the tools with the builder's context, and the registry says so.
    const entry = getRunRegistryEntry(run.runId, run.worker.mastra)!;
    expect(entry.tools.lookup).toBe(rebuilt[0]!.tools.lookup);
    expect(entry.toolsRequestContext).toBe(run.worker.buildContexts[0]);
    for (const step of rebuilt) expect(step!.requestContext).toBe(run.worker.buildContexts[0]);
  });

  // Joiners share the builder's tools and build context; what is per call comes from each execution.
  it('run each call of a shared build with its own call id and abort signal', async () => {
    const run = await prepareRun();
    const [first, second] = await burst(run.worker, 2, () => toolStepRebuild(run));
    expect(second!.tools.lookup).toBe(first!.tools.lookup);
    const aborts = [new AbortController(), new AbortController()];

    const calls = [first!, second!].map((step, index) =>
      step.tools.lookup!.execute!({ q: `q${index}` }, {
        toolCallId: `call-${index}`,
        messages: [],
        abortSignal: aborts[index]!.signal,
      } as any),
    );
    aborts[0]!.abort();
    await Promise.all(calls);

    expect(run.worker.toolRuns.sort((a, b) => a.q.localeCompare(b.q))).toEqual([
      { q: 'q0', toolCallId: 'call-0', aborted: true },
      { q: 'q1', toolCallId: 'call-1', aborted: false },
    ]);
  });

  it.each([
    { differs: 'a later segment', other: { segment: 'segment-2' } },
    { differs: 'a different scope grant', other: { scopes: ['billing:read'] } },
    { differs: 'a different output-processor variant', other: { rehydrateProcessors: false } },
    { differs: 'no snapshot to restore', other: { restoresSnapshot: false } },
  ])('do not share with a step that has $differs', async ({ other }) => {
    const run = await prepareRun();
    const { release } = run.worker.hold();

    const steps = [toolStepRebuild(run), toolStepRebuild(run, other), toolStepRebuild(run)];
    release();
    await Promise.all(steps);

    expect(run.worker.calls.tools).toBe(2);
  });

  // Several Mastra instances in one process each hold their own runtime for the run.
  it('do not share across Mastra instances in one process', async () => {
    const run = await prepareRun();
    const other = run.newWorker();

    const steps = [
      burst(run.worker, 5, () => toolStepRebuild(run)),
      burst(other, 5, () => toolStepRebuild(run, { worker: other })),
    ];
    await Promise.all(steps);

    for (const worker of [run.worker, other]) {
      expect(worker.calls.tools).toBe(1);
      const entry = getRunRegistryEntry(run.runId, worker.mastra)!;
      expect(entry.tools.lookup!.description).toBe('build 1');
      expect(entry.toolsRequestContext).toBe(worker.buildContexts[0]);
    }
  });

  // Steps can receive the instance wrapped in a tracing proxy; it is still one instance.
  it('share one build between steps passing the instance and its tracing proxy', async () => {
    const run = await prepareRun();
    const traced = wrapMastra(run.worker.mastra, { currentSpan: {} as any });
    expect(traced).not.toBe(run.worker.mastra);
    let index = 0;

    await burst(run.worker, 6, () => toolStepRebuild(run, index++ % 2 ? { mastra: traced } : {}));

    expect(run.worker.calls.tools).toBe(1);
  });

  // The registry's tools and the context they write to come from one build, whichever build finished first.
  it('keeps the entry on one build when builds of two segments race', async () => {
    const run = await prepareRun();
    globalRunRegistry.set(run.runId, { isPlaceholder: true, tools: {} } as any, run.worker.mastra);
    const { release } = run.worker.hold();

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

      const outcomes = await burst(run.worker, 6, () =>
        toolStepRebuild(run, { rehydrateProcessors }).then(
          value => ({ status: 'fulfilled' as const, value }),
          reason => ({ status: 'rejected' as const, reason }),
        ),
      );

      expect(run.worker.calls.tools).toBe(1);
      for (const outcome of outcomes) {
        if (rehydrateProcessors) {
          expect(outcome.status).toBe('rejected');
          expect((outcome as { reason: unknown }).reason).toBeInstanceOf(DurableProcessorRebuildError);
        } else {
          expect(outcome).toEqual({ status: 'fulfilled', value: undefined });
        }
      }

      const retry = await toolStepRebuild(run, { rehydrateProcessors });
      expect(run.worker.calls.tools).toBe(2);
      expect(retry?.tools.lookup).toBeDefined();
    },
  );

  // A run with call-time toolset tools must not fall back to the Mastra-wide tools when its build fails,
  // even when the build rejects with no reason at all.
  it('throws a failed build of a run with call-time toolsets, even one that rejects with undefined', async () => {
    const run = await prepareRun();
    const withToolsets = {
      ...run,
      workflowInput: { ...run.workflowInput, options: { ...run.workflowInput.options, toolsetToolNames: ['search'] } },
    };
    run.worker.failNextBuild(undefined);

    const outcome = await toolStepRebuild(withToolsets, { rehydrateProcessors: false }).then(
      value => ({ status: 'fulfilled' as const, value }),
      reason => ({ status: 'rejected' as const, reason }),
    );

    expect(outcome).toEqual({ status: 'rejected', reason: undefined });
  });

  // A build can hang (a resolver with no timeout). A waiting step whose run stops or whose claim is lost
  // must not hang with it, and must not take the build away from the steps still waiting.
  it('let a waiting step stop when its own signal aborts, while the others keep waiting', async () => {
    const run = await prepareRun();
    const { release, entered } = run.worker.hold();
    const builder = toolStepRebuild(run);
    await entered;
    const aborts = [new AbortController(), new AbortController(), new AbortController()];
    const waiters = aborts.map(abort => toolStepRebuild(run, { abortSignal: abort.signal }));

    const reason = new Error('run stopped');
    aborts[0]!.abort(reason);

    await expect(Promise.race([waiters[0], failAfter(5000, 'the aborted step kept waiting')])).rejects.toBe(reason);
    expect(await isPending(builder)).toBe(true);
    expect(await isPending(waiters[1]!)).toBe(true);
    // Steps still wait for the build, so a step arriving now joins it rather than starting another.
    const late = toolStepRebuild(run);
    release();
    const [built, joined, , lateJoined] = await Promise.all([builder, waiters[1], waiters[2], late]);
    expect(joined!.tools.lookup).toBe(built!.tools.lookup);
    expect(lateJoined!.tools.lookup).toBe(built!.tools.lookup);
    expect(run.worker.calls.tools).toBe(1);
  });

  // The step that started a build can stop too; the steps that joined it still wait for it.
  it('keep a build for the steps that joined it when the step that started it stops waiting', async () => {
    const run = await prepareRun();
    const { release, entered } = run.worker.hold();
    const abort = new AbortController();
    const builder = toolStepRebuild(run, { abortSignal: abort.signal });
    await entered;
    const joiners = [toolStepRebuild(run), toolStepRebuild(run)];

    abort.abort(new Error('run stopped'));
    await expect(Promise.race([builder, failAfter(5000, 'the aborted step kept waiting')])).rejects.toThrow(
      'run stopped',
    );
    const late = toolStepRebuild(run);
    release();
    const rebuilt = await Promise.all([...joiners, late]);

    expect(run.worker.calls.tools).toBe(1);
    for (const step of rebuilt) expect(step!.tools.lookup).toBe(rebuilt[0]!.tools.lookup);
  });

  // After a cancel, every queued step arrives already stopped: none may start or join a build.
  it('neither start nor join a build for a step that arrives already stopped', async () => {
    const run = await prepareRun();
    const stopped = AbortSignal.abort(new Error('run stopped'));

    await expect(toolStepRebuild(run, { abortSignal: stopped })).rejects.toThrow('run stopped');
    expect(run.worker.calls.tools).toBe(0);

    const { release, entered } = run.worker.hold();
    const builder = toolStepRebuild(run, { abortSignal: new AbortController().signal });
    await entered;
    await expect(toolStepRebuild(run, { abortSignal: stopped })).rejects.toThrow('run stopped');
    const joiner = toolStepRebuild(run);
    release();
    const [built, joined] = await Promise.all([builder, joiner]);
    expect(joined!.tools.lookup).toBe(built!.tools.lookup);
    expect(run.worker.calls.tools).toBe(1);
  });

  it('remove the abort listener of each waiting step once the build settles', async () => {
    const run = await prepareRun();
    const signals = [new AbortController().signal, new AbortController().signal];
    const counts = signals.map(signal => ({
      added: vi.spyOn(signal, 'addEventListener'),
      removed: vi.spyOn(signal, 'removeEventListener'),
    }));

    await burst(run.worker, 2, () => toolStepRebuild(run, { abortSignal: signals.shift() }));

    for (const { added, removed } of counts) {
      expect(added).toHaveBeenCalledTimes(1);
      expect(removed).toHaveBeenCalledTimes(1);
      expect(removed.mock.calls[0]![1]).toBe(added.mock.calls[0]![1]);
    }
  });

  // Claim loss or a run abort stops every step of a key at once. The build then belongs to nobody: its
  // tools carry that segment's caller (user, token, `controller` entry) and must not stay in the entry,
  // or a step of the next segment would find them there and run them for its own caller.
  it('install nothing from a build every waiting step stopped waiting for', async () => {
    const run = await prepareRun();
    globalRunRegistry.set(run.runId, { isPlaceholder: true, tools: {} } as any, run.worker.mastra);
    const { release, entered } = run.worker.hold();
    const aborts = [new AbortController(), new AbortController()];
    const { trace, ended } = recordingTrace();
    const builder = toolStepRebuild(run, { abortSignal: aborts[0]!.signal, restoreTrace: trace });
    await entered;
    const joiner = toolStepRebuild(run, { abortSignal: aborts[1]!.signal });
    for (const abort of aborts) abort.abort(new Error('claim lost'));
    await Promise.allSettled([builder, joiner]);

    // The build has no timers left: once released it settles within a few ticks.
    release();
    await new Promise(resolve => setTimeout(resolve, 50));
    const entry = getRunRegistryEntry(run.runId, run.worker.mastra)!;
    expect(entry.tools).toEqual({});
    expect(entry.toolsSegment).toBeUndefined();
    // Its span says it wrote nothing, which `starterStoppedWaiting` alone does not.
    expect(ended).toEqual([
      { how: 'end', metadata: expect.objectContaining({ starterStoppedWaiting: true, installed: false }) },
    ]);

    // The next segment's step finds no tools, so it builds for its own caller and labels them.
    const next = await toolStepRebuild(run, { segment: 'segment-2' });
    expect(run.worker.calls.tools).toBe(2);
    expect(entry.tools.lookup).toBe(next!.tools.lookup);
    expect(entry.toolsSegment).toBe('segment-2');
  });

  // The span ends when the build settles, as the steps still waiting see the outcome under their rule.
  it.each([
    { outcome: 'succeeds', fails: false, how: 'end', swallowed: undefined },
    { outcome: 'fails and the waiting steps recover', fails: true, how: 'end', swallowed: true },
  ])(
    'end the span of a build whose starting step stopped waiting, when it $outcome',
    async ({ fails, how, swallowed }) => {
      const run = await prepareRun();
      if (fails) run.worker.failNextBuild();
      const { trace, ended } = recordingTrace();
      const { release, entered } = run.worker.hold();
      const abort = new AbortController();
      const builder = toolStepRebuild(run, {
        abortSignal: abort.signal,
        restoreTrace: trace,
        rehydrateProcessors: false,
      });
      await entered;
      const joiner = toolStepRebuild(run, { rehydrateProcessors: false });

      abort.abort(new Error('run stopped'));
      await expect(builder).rejects.toThrow('run stopped');
      expect(ended).toEqual([]);
      release();
      await joiner;
      await vi.waitFor(() => expect(ended).toHaveLength(1));

      expect(ended[0]).toMatchObject({ how, metadata: { joinedSteps: 1, starterStoppedWaiting: true } });
      expect(ended[0]!.metadata!.swallowed).toBe(swallowed);
      // A step still waited when it finished, so it did write to the entry.
      expect(ended[0]!.metadata!.installed).toBeUndefined();
    },
  );

  it('label the tools it installs with their segment, whether or not a step comes back for them', async () => {
    const run = await prepareRun();

    await toolStepRebuild(run, { segment: 'segment-1' });

    expect(getRunRegistryEntry(run.runId, run.worker.mastra)!.toolsSegment).toBe('segment-1');
  });

  // Once no step waits for a hung build, the steps after it start their own instead of joining it.
  it('drop a build nobody waits for, so the next step builds again', async () => {
    const run = await prepareRun();
    const { release, entered } = run.worker.hold();
    const abort = new AbortController();
    const builder = toolStepRebuild(run, { abortSignal: abort.signal });
    await entered;

    abort.abort(new Error('run stopped'));
    await expect(Promise.race([builder, failAfter(5000, 'the aborted step kept waiting')])).rejects.toThrow(
      'run stopped',
    );
    const next = toolStepRebuild(run);
    release();

    await expect(
      Promise.race([next, failAfter(5000, 'the next step joined the abandoned build')]),
    ).resolves.toBeDefined();
    expect(run.worker.calls.tools).toBe(2);
  });
});

describe('tool steps of a later segment on a process that already holds the run', () => {
  afterEach(() => {
    globalRunRegistry.clear();
  });

  function segmentRebuild(run: Run, segment: string, abortSignal?: AbortSignal) {
    const entry = getRunRegistryEntry(run.runId, run.worker.mastra)!;
    return rebuildToolsForSegment(run.worker.mastra, entry, {
      runId: run.runId,
      agentId: AGENT_ID,
      state: run.workflowInput.state,
      options: run.workflowInput.options,
      requestContext: new RequestContext(Object.entries(snapshotOf(run))),
      stepSegment: segment,
      abortSignal,
    });
  }

  // Segment 2's steps lost their claim to segment 3 while their rebuild ran. When that rebuild finishes
  // late, it must not put segment 2's caller's tools over segment 3's.
  it('let a rebuild nobody waits for any more finish without replacing the tools of a newer segment', async () => {
    const run = await prepareRun();
    await toolStepRebuild(run, { segment: 'segment-1' });
    const first = run.worker.hold();
    const abort = new AbortController();
    const abandoned = segmentRebuild(run, 'segment-2', abort.signal);
    await first.entered;
    abort.abort(new Error('claim lost'));
    await expect(abandoned).rejects.toThrow('claim lost');

    const second = run.worker.hold();
    const newer = segmentRebuild(run, 'segment-3');
    await second.entered;
    second.release();
    const newerTools = await newer;
    first.release();
    await new Promise(resolve => setTimeout(resolve, 50));

    const entry = getRunRegistryEntry(run.runId, run.worker.mastra)!;
    expect(entry.toolsSegment).toBe('segment-3');
    expect(entry.baseTools!.lookup).toBe(newerTools.lookup);
  });

  // For example the tool calls of a step resumed after an approval.
  it('share one rebuild for the segment', async () => {
    const run = await prepareRun();
    await toolStepRebuild(run, { segment: 'segment-1' });

    const rebuilt = await burst(run.worker, 5, () => segmentRebuild(run, 'segment-2'));

    expect(run.worker.calls.tools).toBe(2);
    for (const tools of rebuilt) expect(tools.lookup).toBe(rebuilt[0]!.lookup);
    // The segment's tools replaced the tool step's, so no model step completes from them.
    expect(getRunRegistryEntry(run.runId, run.worker.mastra)!.toolsBuild).toBeUndefined();
  });
});

describe('a model step after tool steps rebuilt the run on this process', () => {
  afterEach(() => {
    globalRunRegistry.clear();
  });

  function modelStep(run: Run, segment = 'segment-1', restoreTrace?: RestoreRuntimeTrace) {
    const { runId, workflowInput, worker } = run;
    return resolveRuntimeDependencies({
      mastra: worker.mastra,
      runId,
      agentId: AGENT_ID,
      input: { ...workflowInput, requestContextEntries: snapshotOf(run) },
      requestContext: segmentContext(segment),
      stepSegment: segment,
      restoreTrace,
    });
  }

  // A tool step seeds a placeholder to hear aborts before it waits for the build, which then fills it. The
  // model step must read that entry as one the build created: it has tools but no model yet.
  it('reports the entry a tool step filled as lacking a model, not as a placeholder', async () => {
    const run = await prepareRun();
    await ensureRemoteAbortListener(new EventEmitterPubSub(), run.runId, run.worker.mastra);
    expect(getRunRegistryEntry(run.runId, run.worker.mastra)!.isPlaceholder).toBe(true);
    await toolStepRebuild(run);
    const { trace, opened } = recordingTrace();

    await modelStep(run, 'segment-1', trace);

    expect(run.worker.calls.tools).toBe(1);
    expect(opened).toEqual([
      expect.objectContaining({
        attributes: expect.objectContaining({ reason: 'no-model', completesToolStepBuild: true }),
      }),
    ]);
  });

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
    // One queue for the run on this process: the one the tool steps built, which later steps read too.
    expect(runtime.saveQueueManager).toBeDefined();
    expect(runtime.saveQueueManager).toBe(rebuilt!.saveQueueManager);
    expect(runtime.saveQueueManager).toBe(getRunRegistryEntry(run.runId, run.worker.mastra)!.saveQueueManager);
    expect(runtime.workspace).toBe(rebuilt!.workspace);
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

  // A transient model failure sends the model step to the full rebuild, which replaces the tools. Their
  // closures write the delegation bail flag to the context they were built on; the next tool step reads
  // the flag from `toolsRequestContext`, so it must be that context, not the tool step's.
  it('records the context of the tools a full rebuild replaced them with, after completing failed', async () => {
    const run = await prepareRun();
    globalRunRegistry.set(run.runId, { isPlaceholder: true, tools: {} } as any, run.worker.mastra);
    await toolStepRebuild(run);
    run.worker.failNextModel();

    const runtime = await modelStep(run);

    expect(run.worker.calls.tools).toBe(2);
    const entry = getRunRegistryEntry(run.runId, run.worker.mastra)!;
    expect(runtime.tools.lookup!.description).toBe('build 2');
    expect(entry.tools.lookup).toBe(runtime.tools.lookup);
    expect(entry.toolsRequestContext).toBe(run.worker.buildContexts[1]);
    expect(entry.toolsBuild).toBeUndefined();
  });

  // Only tools a tool step built are completed from. A later segment's rebuild replaced them here.
  it('rebuilds in full when the tools of the tool step were since replaced', async () => {
    const run = await prepareRun();
    await toolStepRebuild(run, { segment: 'segment-1' });
    const entry = getRunRegistryEntry(run.runId, run.worker.mastra)!;
    await rebuildToolsForSegment(run.worker.mastra, entry, {
      runId: run.runId,
      agentId: AGENT_ID,
      state: run.workflowInput.state,
      options: run.workflowInput.options,
      requestContext: new RequestContext(Object.entries(snapshotOf(run))),
      stepSegment: 'segment-1',
    });

    await modelStep(run);

    expect(run.worker.calls.tools).toBe(3);
  });

  // The built-in web search becomes the tool of the model's provider when the tools are built. An agent
  // whose `model` function answers differently for the tool step and the model step must not run the
  // model step's model with tools built for the other one.
  describe('with a model the tools were built for', () => {
    const openai = () => new MockLanguageModelV2({ provider: 'openai', modelId: 'gpt-4o' }) as LanguageModelV2;
    const anthropic = () =>
      new MockLanguageModelV2({ provider: 'anthropic', modelId: 'claude-sonnet-4-5' }) as LanguageModelV2;
    const webSearchIdOf = (tools: Record<string, unknown>) => (tools.search as { id?: string } | undefined)?.id;

    it('rebuilds the tools in full when the model step resolves another model', async () => {
      const run = await prepareRun({
        modelFor: call => (call === 1 ? openai() : anthropic()),
        tools: { search: webSearchTool },
      });
      const rebuilt = await toolStepRebuild(run);
      expect(webSearchIdOf(rebuilt!.tools)).toBe('openai.web_search');

      const runtime = await modelStep(run);

      expect(run.worker.calls.tools).toBe(2);
      expect(webSearchIdOf(runtime.tools)).toBe('anthropic.web_search_20250305');
    });

    // Same provider and id, once through the Mastra gateway and once direct: the gateway runs its own web
    // search, so the tool step's search tool is the gateway's and would not suit the direct model.
    it('rebuilds the tools in full when the model step resolves the same model outside the gateway', async () => {
      const sameModel = { provider: 'openrouter', modelId: 'openai/gpt-4o' };
      const throughGateway = () =>
        Object.assign(new MockLanguageModelV2(sameModel), { gatewayId: 'mastra' }) as LanguageModelV2;
      const direct = () => new MockLanguageModelV2(sameModel) as LanguageModelV2;
      const run = await prepareRun({
        modelFor: call => (call === 1 ? throughGateway() : direct()),
        tools: { search: webSearchTool },
      });
      const rebuilt = await toolStepRebuild(run);
      expect(webSearchIdOf(rebuilt!.tools)).toBe('openrouter.web_search');

      // The direct model has no web search of its own, so the full rebuild then fails; what matters is
      // that it ran.
      const { trace, ended } = recordingTrace();
      await modelStep(run, 'segment-1', trace).catch(() => undefined);

      expect(ended[0]!.metadata).toMatchObject({ toolsBuiltForAnotherModel: true });
      expect(run.worker.calls.tools).toBe(2);
      // Only what the tool sources read is kept, not the model instance.
      expect(getRunRegistryEntry(run.runId, run.worker.mastra)!.toolsBuild?.model).toEqual({
        provider: 'openrouter',
        modelId: 'openai/gpt-4o',
        id: undefined,
        gatewayId: 'mastra',
        mastraGateway: false,
        supportsStructuredOutputs: false,
      });
    });

    // Each field a tool source reads from the model, alone: two models that differ only there get different
    // tools from some source, so the model step must not take the tool step's. `none` is the control.
    it.each([
      { field: 'none', differ: {} },
      { field: 'provider', differ: { provider: 'anthropic' } },
      { field: 'modelId', differ: { modelId: 'gpt-4o-mini' } },
      { field: 'id', differ: { id: 'openai/gpt-4o' } },
      { field: 'gatewayId', differ: { gatewayId: 'mastra' } },
      { field: 'mastraGateway', differ: { [Symbol.for('mastra.gateway.chatModel')]: true } },
      { field: 'supportsStructuredOutputs', differ: { supportsStructuredOutputs: true } },
    ])('compares $field before taking the tool step’s tools', async ({ field, differ }) => {
      // Already wrapped, so the agent hands tool sources this instance with the field as set here.
      const wrapped = (fields: object) => {
        const model = new AISDKV5LanguageModel(openai());
        for (const key of Reflect.ownKeys(fields)) {
          Object.defineProperty(model, key, { value: (fields as Record<PropertyKey, unknown>)[key] });
        }
        return model as unknown as LanguageModelV2;
      };
      const run = await prepareRun({
        modelFor: call => (call === 1 ? wrapped({}) : wrapped(differ)),
        tools: { search: webSearchTool },
      });
      await toolStepRebuild(run);

      const { trace, ended } = recordingTrace();
      await modelStep(run, 'segment-1', trace).catch(() => undefined);

      const refused = field !== 'none';
      expect(run.worker.calls.tools).toBe(refused ? 2 : 1);
      expect(Boolean(ended[0]!.metadata?.toolsBuiltForAnotherModel)).toBe(refused);
    });

    // The full rebuild that replaces rejected tools can fail too. Recovered, the step goes on without the
    // agent's tools, as it would with no tool step before it; never with the tools built for the gateway.
    // An agent with output processors recovers too here: the tool step installed them and their states, so
    // the step keeps them (the kept-processors rule) and still gets no tools.
    it.each([
      { processors: 'no output processors', outputProcessors: undefined },
      {
        processors: 'output processors the tool step installed',
        outputProcessors: [{ id: 'redact', processOutputResult: async ({ messages }) => messages }],
      },
    ] as Array<{ processors: string; outputProcessors?: Processor[] }>)(
      'does not hand the rejected tools to a step whose full rebuild failed ($processors)',
      async ({ outputProcessors }) => {
        const sameModel = { provider: 'openrouter', modelId: 'openai/gpt-4o' };
        const throughGateway = () =>
          Object.assign(new MockLanguageModelV2(sameModel), { gatewayId: 'mastra' }) as LanguageModelV2;
        const run = await prepareRun({
          modelFor: call => (call === 1 ? throughGateway() : (new MockLanguageModelV2(sameModel) as LanguageModelV2)),
          tools: { search: webSearchTool },
          outputProcessors,
        });
        await toolStepRebuild(run);

        const step = modelStep(run);

        const runtime = await step;

        expect(run.worker.calls.tools).toBe(2);
        expect(runtime.tools).toEqual({});
        if (outputProcessors) expect(runtime.outputProcessors?.length).toBeGreaterThan(0);
      },
    );

    // A function that returns a new instance of the same model on each call.
    it('completes the build when the model step resolves the same model', async () => {
      const run = await prepareRun({ modelFor: openai, tools: { search: webSearchTool } });
      const rebuilt = await toolStepRebuild(run);

      const runtime = await modelStep(run);

      expect(run.worker.calls.tools).toBe(1);
      expect(runtime.tools.search).toBe(rebuilt!.tools.search);
    });

    it('completes the build whatever the model step resolves when no tool asked for a model', async () => {
      const run = await prepareRun({ modelFor: call => (call === 1 ? openai() : anthropic()), tools: {} });
      await toolStepRebuild(run);
      expect(getRunRegistryEntry(run.runId, run.worker.mastra)!.toolsBuild?.model).toBeUndefined();

      await modelStep(run);

      expect(run.worker.calls.tools).toBe(1);
    });
  });

  // The model step's own grant is the one the run's tool results left, which can be narrower.
  it.each([
    { builtFor: 'another segment', toolStep: { segment: 'segment-0' } },
    { builtFor: 'a wider scope grant', toolStep: { scopes: ['billing:read'] } },
    { builtFor: 'a step that restored no snapshot', toolStep: { restoresSnapshot: false } },
  ])('rebuilds in full when the tools were built for $builtFor', async ({ toolStep }) => {
    const run = await prepareRun();
    await toolStepRebuild(run, toolStep);
    // A build on the step's own context records that it is one, so no model step completes from it.
    if ('restoresSnapshot' in toolStep) {
      expect(getRunRegistryEntry(run.runId, run.worker.mastra)!.toolsBuild?.restoredSnapshot).toBe(false);
    }

    await modelStep(run);

    expect(run.worker.calls.tools).toBe(2);
  });

  // Refused tools were built for another caller (user, token, `controller` entry), another grant or without
  // the run's request context. When the full rebuild that replaces them fails and the step recovers, it goes
  // on without tools, never with them.
  it.each([
    { builtFor: 'another segment', toolStep: { segment: 'segment-0' } },
    { builtFor: 'a wider scope grant', toolStep: { scopes: ['billing:read'] } },
    { builtFor: 'a step that restored no snapshot', toolStep: { restoresSnapshot: false } },
  ])(
    'starts from no tools when its full rebuild fails after refusing tools built for $builtFor',
    async ({ toolStep }) => {
      const run = await prepareRun();
      const rebuilt = await toolStepRebuild(run, toolStep);
      expect(rebuilt!.tools.lookup).toBeDefined();
      run.worker.failNextBuild();

      const runtime = await modelStep(run);

      expect(run.worker.calls.tools).toBe(2);
      expect(runtime.tools).toEqual({});
    },
  );

  // Not a refusal: the tools are for this step, and only resolving the model failed, twice. The step goes
  // on with them, as it does with any entry it starts from.
  it('keeps the tools of the tool step when completing failed and its full rebuild failed too', async () => {
    const run = await prepareRun();
    const rebuilt = await toolStepRebuild(run);
    run.worker.failModel(2);

    const runtime = await modelStep(run);

    expect(run.worker.calls.tools).toBe(1);
    expect(runtime.tools.lookup).toBe(rebuilt!.tools.lookup);
  });
});
