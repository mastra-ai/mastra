/**
 * Tool steps that reach a server new to the run wait for one shared rebuild of the run's tools (10 to 14 s
 * on a Factory deployment). A step whose claim is lost, or whose run is aborted, must stop waiting and
 * return as an aborted call, and the rebuild nobody waits for any more must not leave its tools behind
 * for the next caller.
 *
 * The run is prepared on one Mastra instance and its tool steps run on a second that shares its storage,
 * as a worker process would. The steps run through the real tool-call step; only the lookup of the step's
 * ownership guard is replaced, so a test can lose the claim at a chosen moment.
 */
import type { LanguageModelV2 } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { EventEmitterPubSub } from '../../../../events/event-emitter';
import { TOOL_ABORT_NOTICE } from '../../../../loop/shared/tool-abort-grace';
import { Mastra } from '../../../../mastra';
import { RequestContext } from '../../../../request-context';
import { InMemoryStore } from '../../../../storage';
import { createTool } from '../../../../tools';
import { PUBSUB_SYMBOL } from '../../../../workflows/constants';
import { Agent } from '../../../agent';
import { AGENT_CONTROL_TOPIC } from '../../../streams/constants';
import { publishAbortRequest } from '../../abort-transport';
import { createDurableAgent } from '../../create-durable-agent';
import {
  __withExecutionOwnershipGuardForTests,
  DurableExecutionFenceError,
  EXECUTION_SUPERSEDED_ERROR_ID,
} from '../../execution-fence';
import { ExecutionOwnershipGuard } from '../../execution-ownership-guard';
import { DURABLE_CONTEXT_SEGMENT_KEY, getRunRegistryEntry, globalRunRegistry } from '../../run-registry';

/** The builds `shareColdBuild` started, whatever became of the steps that wait for them. */
const startedBuilds = vi.hoisted(() => [] as Promise<unknown>[]);

vi.mock('../../run-registry', async importOriginal => {
  const actual = await importOriginal<typeof import('../../run-registry')>();
  return {
    ...actual,
    shareColdBuild: ((...args: Parameters<typeof actual.shareColdBuild>) => {
      const shared = actual.shareColdBuild(...args);
      if (shared.started) startedBuilds.push(shared.started);
      return shared;
    }) as typeof actual.shareColdBuild,
  };
});
import { createDurableToolCallStep } from './tool-call';

const AGENT_ID = 'shared-build-stop-agent';

/** One process's copy of the agent. Its `tools` callback holds every build open until released. */
function createProcess(storage: InMemoryStore, pubsub: EventEmitterPubSub) {
  const state = { builds: 0, toolRuns: 0, entered: Promise.withResolvers<void>(), gate: Promise.withResolvers<void>() };
  const agent = new Agent({
    id: AGENT_ID,
    name: AGENT_ID,
    instructions: 'Use the tool.',
    model: new MockLanguageModelV2() as LanguageModelV2,
    tools: async () => {
      state.builds++;
      state.entered.resolve();
      await state.gate.promise;
      return {
        lookup: createTool({
          id: 'lookup',
          description: 'Look something up.',
          inputSchema: z.object({ q: z.string() }),
          execute: async ({ q }) => {
            state.toolRuns++;
            return { q };
          },
        }),
      };
    },
  });
  const durableAgent = createDurableAgent({ agent, pubsub });
  const mastra = new Mastra({
    logger: false,
    agents: { [AGENT_ID]: durableAgent as unknown as Agent },
    storage,
    pubsub,
  });
  return { mastra, durableAgent, state };
}

async function prepareRun() {
  const storage = new InMemoryStore();
  const pubsub = new EventEmitterPubSub();
  const starter = createProcess(storage, pubsub);
  starter.state.gate.resolve();
  const { runId, workflowInput } = await starter.durableAgent.prepare('Hello', {
    requestContext: new RequestContext(),
  });
  globalRunRegistry.delete(runId);
  return { runId, workflowInput, pubsub, worker: createProcess(storage, pubsub) };
}

type Run = Awaited<ReturnType<typeof prepareRun>>;

/** One tool step of the run's first segment, as the evented engine runs it on the worker under its claim. */
function toolStep(run: Run, toolCallId: string, guard: ExecutionOwnershipGuard) {
  const step = createDurableToolCallStep();
  const params = {
    inputData: { toolCallId, toolName: 'lookup', args: { q: toolCallId } },
    mastra: run.worker.mastra,
    suspend: vi.fn(),
    resumeData: undefined,
    requestContext: new RequestContext([[DURABLE_CONTEXT_SEGMENT_KEY, 'segment-1']]),
    getInitData: () => run.workflowInput,
    getState: async () => ({}),
    abortSignal: new AbortController().signal,
    [PUBSUB_SYMBOL]: run.pubsub,
  };
  return (step as any).execute(__withExecutionOwnershipGuardForTests(params, guard));
}

/** An ownership guard the test loses by hand, as a fence does when another execution takes the run. */
function guardForRun(runId: string) {
  let lose!: (error: DurableExecutionFenceError) => void;
  const details = { agentId: AGENT_ID, runId, executionId: 'segment-1' };
  const guard = new ExecutionOwnershipGuard({
    details,
    observe: async () => {},
    subscribe: listener => {
      lose = listener;
      return () => {};
    },
  });
  return { guard, lose: () => lose(new DurableExecutionFenceError(EXECUTION_SUPERSEDED_ERROR_ID, details)) };
}

function failAfter(ms: number, message: string): Promise<never> {
  return new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms));
}

const aborted = { result: TOOL_ABORT_NOTICE, aborted: true };

afterEach(() => {
  globalRunRegistry.clear();
  startedBuilds.length = 0;
});

describe('tool steps waiting for a shared rebuild on a server new to the run', () => {
  it.each([{ trigger: 'their claim is lost' as const }, { trigger: 'their run is aborted' as const }])(
    'stop as aborted calls when $trigger, and the rebuild leaves nothing behind',
    async ({ trigger }) => {
      const run = await prepareRun();
      const { guard, lose } = guardForRun(run.runId);

      const steps = ['call-1', 'call-2', 'call-3'].map(id => toolStep(run, id, guard));
      await Promise.race([run.worker.state.entered.promise, failAfter(5000, 'the rebuild never started')]);
      if (trigger === 'their claim is lost') lose();
      else await publishAbortRequest(run.pubsub, run.runId);

      const results = await Promise.race([Promise.all(steps), failAfter(5000, 'the steps kept waiting')]);
      for (const result of results) expect(result).toMatchObject(aborted);
      expect(run.worker.state.builds).toBe(1);

      // The rebuild now finishes. Every step that wanted it is gone, so it installs nothing: a step of the
      // next segment on this server must rebuild for its own caller, not find these tools.
      run.worker.state.gate.resolve();
      expect(startedBuilds).toHaveLength(1);
      await Promise.race([startedBuilds[0], failAfter(5000, 'the rebuild never finished')]);
      expect(run.worker.state.builds).toBe(1);
      const entry = getRunRegistryEntry(run.runId, run.worker.mastra);
      expect(entry?.tools?.lookup).toBeUndefined();
      expect(entry?.toolsSegment).toBeUndefined();
      expect(run.worker.state.toolRuns).toBe(0);
    },
  );
});

describe('a tool step whose abort subscription is not ready yet', () => {
  // A pubsub can take seconds to confirm a subscription (a missing membership acknowledgement). The step
  // subscribes before it waits for the rebuild, and must still stop as soon as its claim is lost.
  it('stops as an aborted call when its claim is lost, without waiting for the subscription', async () => {
    const run = await prepareRun();
    const { guard, lose } = guardForRun(run.runId);
    const subscribe = run.pubsub.subscribe.bind(run.pubsub);
    const subscribing = Promise.withResolvers<void>();
    vi.spyOn(run.pubsub, 'subscribe').mockImplementation((topic, cb, options) => {
      if (topic !== AGENT_CONTROL_TOPIC(run.runId)) return subscribe(topic, cb, options);
      subscribing.resolve();
      return new Promise<void>(() => {});
    });

    const step = toolStep(run, 'call-1', guard);
    await Promise.race([subscribing.promise, failAfter(5000, 'the step never subscribed')]);
    lose();

    const result = await Promise.race([step, failAfter(2000, 'the step kept waiting for the subscription')]);
    expect(result).toMatchObject(aborted);
    expect(run.worker.state.builds).toBe(0);
    expect(run.worker.state.toolRuns).toBe(0);
  });
});

describe('the entry a cold tool build fills on a server new to the run', () => {
  // The step seeds a placeholder to hear aborts before it waits. Once the build fills it, readers of the
  // placeholder mark must see the entry as before that seed existed, as one the build created.
  it('is no placeholder, so the per-step abort setup still retries a failed subscription', async () => {
    const run = await prepareRun();
    const { guard } = guardForRun(run.runId);
    run.worker.state.gate.resolve();
    // The abort subscription made before the build fails once, as a pubsub outage would make it.
    const subscribe = run.pubsub.subscribe.bind(run.pubsub);
    let failedOnce = false;
    vi.spyOn(run.pubsub, 'subscribe').mockImplementation((topic, cb, options) => {
      if (topic === AGENT_CONTROL_TOPIC(run.runId) && !failedOnce) {
        failedOnce = true;
        return Promise.reject(new Error('pubsub down'));
      }
      return subscribe(topic, cb, options);
    });

    const first = await toolStep(run, 'call-1', guard);
    expect(first).toMatchObject({ result: { q: 'call-1' } });
    expect(failedOnce).toBe(true);
    const second = await toolStep(run, 'call-2', guard);
    expect(second).toMatchObject({ result: { q: 'call-2' } });

    const entry = getRunRegistryEntry(run.runId, run.worker.mastra)!;
    expect(run.worker.state.builds).toBe(1);
    expect(entry.tools.lookup).toBeDefined();
    // A publish refused for lost ownership deletes the entry only while it is still marked a placeholder.
    expect(entry.isPlaceholder).not.toBe(true);
    // The tool steps' own per-step setup subscribed again.
    expect(entry.remoteAbortListener).toBeDefined();
  });
});
