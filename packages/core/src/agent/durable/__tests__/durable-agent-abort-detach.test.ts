/**
 * `DurableAgent.stream()`, `generate()` and `recover()` install a forwarding
 * `abort` listener on the caller's signal (`createRunAbortController`), so
 * either source can cancel the run. Every one of those entry points must remove
 * that listener when the run settles — a setup error included — otherwise the
 * caller's `AbortSignal.any([...])` composite (the idle loop composes one per
 * turn from its segment signal and the run budget) keeps a listener it never
 * asked to keep and is retained in Node's persistent-signal set.
 *
 * Each test composes a real `AbortSignal.any([owner.signal])` and tracks the
 * `abort` listeners registered on that composite, proving at least one landed
 * before asserting the set is empty. Failures here mean a listener outlived its
 * run: they fail on the pre-fix code and pass once each entry point detaches.
 */

import type { LanguageModelV2 } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import { InMemoryStore } from '../../../storage';
import type { WorkflowRunState } from '../../../workflows/types';
import { Agent } from '../../agent';
import { GOAL_STATE_TYPE } from '../../goal';
import type { GoalConfig } from '../../types';
import { DurableStepIds } from '../constants';
import { createDurableAgent } from '../create-durable-agent';
import { EXECUTION_LEASE_TTL_MS } from '../execution-fence';
import { globalRunRegistry } from '../run-registry';
import { createGate, createRestartScenario } from './restart-harness';

const TEXT_USAGE = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

function textParts(text: string) {
  return [
    { type: 'stream-start', warnings: [] },
    { type: 'response-metadata', id: 'response', modelId: 'mock-model-id', timestamp: new Date(0) },
    { type: 'text-start', id: 'answer' },
    { type: 'text-delta', id: 'answer', delta: text },
    { type: 'text-end', id: 'answer' },
    { type: 'finish', finishReason: 'stop', usage: TEXT_USAGE },
  ];
}

/** Answers with `text`; `onCall` fires when the model is reached. */
function answeringModel(text = 'answer', onCall?: () => void): LanguageModelV2 {
  return new MockLanguageModelV2({
    doGenerate: async () => {
      onCall?.();
      return {
        content: [{ type: 'text', text }],
        finishReason: 'stop',
        usage: TEXT_USAGE,
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
      };
    },
    doStream: async () => {
      onCall?.();
      return {
        stream: convertArrayToReadableStream(textParts(text) as any),
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
      };
    },
  }) as unknown as LanguageModelV2;
}

/** Fails during execution, so the run settles by error rather than finishing. */
function failingModel(message = 'model exploded'): LanguageModelV2 {
  const fail = async (): Promise<never> => {
    throw new Error(message);
  };
  return new MockLanguageModelV2({ doGenerate: fail, doStream: fail }) as unknown as LanguageModelV2;
}

type AbortListenerTracker = {
  signal: AbortSignal;
  /** How many `abort` listeners have ever been added to the composite. */
  added: number;
  /** How many are still registered right now. */
  active: number;
  /** Puts the composite's own add/removeEventListener back. */
  restore(): void;
};

/**
 * A real `AbortSignal.any([owner.signal])` composite — the shape the idle loop
 * composes per turn — with its own `add`/`removeEventListener` wrapped so a
 * test can count the `abort` listeners registered on it. The wrappers delegate
 * to the originals, so abort semantics are untouched.
 */
function trackAbortListeners(owner: AbortController): AbortListenerTracker {
  const signal = AbortSignal.any([owner.signal]);
  const originalAdd = signal.addEventListener;
  const originalRemove = signal.removeEventListener;
  const listeners = new Set<EventListenerOrEventListenerObject>();
  let added = 0;
  signal.addEventListener = ((type: string, listener: any, options?: any) => {
    if (type === 'abort') {
      added++;
      listeners.add(listener);
    }
    return originalAdd.call(signal, type, listener, options);
  }) as typeof signal.addEventListener;
  signal.removeEventListener = ((type: string, listener: any, options?: any) => {
    if (type === 'abort') listeners.delete(listener);
    return originalRemove.call(signal, type, listener, options);
  }) as typeof signal.removeEventListener;
  return {
    signal,
    get added() {
      return added;
    },
    get active() {
      return listeners.size;
    },
    restore() {
      signal.addEventListener = originalAdd;
      signal.removeEventListener = originalRemove;
    },
  };
}

function goalConfig(): GoalConfig {
  // The goal loop reads the thread objective inside the run's workflow promise.
  return { judge: 'mock-judge', maxRuns: 5, scorer: vi.fn().mockResolvedValue({ score: 1 }) as never };
}

function createAgent(options: {
  id: string;
  model: LanguageModelV2;
  pubsub: EventEmitterPubSub;
  storage?: InMemoryStore;
  memory?: MockMemory;
  goal?: GoalConfig;
  /** Throws from `warn`/`error`, to check a logger failure cannot skip the release. */
  logger?: Record<string, (...args: any[]) => unknown>;
}) {
  const storage = options.storage ?? new InMemoryStore();
  const agent = createDurableAgent({
    agent: new Agent({
      id: options.id,
      name: options.id,
      instructions: 'Answer.',
      model: options.model,
      ...(options.memory ? { memory: options.memory } : {}),
      ...(options.goal ? { goal: options.goal } : {}),
    }),
    pubsub: options.pubsub,
  });
  new Mastra({
    logger: (options.logger ?? false) as never,
    storage,
    pubsub: options.pubsub,
    agents: { [options.id]: agent },
    recovery: { durableAgents: 'auto' },
  });
  return { agent, storage };
}

/**
 * Persists a still-running durable run, so `recover()` gets past its snapshot
 * read and reaches the claim. Paired with a live foreign owner this makes the
 * claim — not the in-process registry — the thing that refuses the recovery.
 */
async function seedRunningRun(storage: InMemoryStore, runId: string, agentId: string) {
  const workflows = (await storage.getStore('workflows'))!;
  for (const workflowName of [DurableStepIds.AGENTIC_LOOP, DurableStepIds.AGENTIC_EXECUTION]) {
    await workflows.persistWorkflowSnapshot({
      workflowName,
      runId,
      resourceId: 'r',
      snapshot: {
        runId,
        status: 'running',
        value: {},
        context: {
          input: {
            __workflowKind: 'durable-agent',
            runId,
            agentId,
            messageListState: { memoryInfo: { threadId: 't', resourceId: 'r' } },
            requestContextEntries: { userId: 'u-1' },
            modelConfig: { provider: 'mock', modelId: 'mock-v1' },
            state: { threadId: 't', resourceId: 'r' },
          } as any,
        },
        activePaths: [],
        activeStepsPath: {},
        suspendedPaths: {},
        resumeLabels: {},
        serializedStepGraph: [],
        waitingPaths: {},
        timestamp: Date.now(),
      } as WorkflowRunState,
    });
  }
}

/**
 * `generate()` resolves on the run's finish event, one event-loop turn before
 * the run's own workflow promise settles, and it is that promise's `.finally`
 * that releases the listener. Waiting for the tracker to drain observes that
 * settlement — it never depends on garbage collection, so a listener that is
 * only dropped by GC still fails the assertion.
 */
function settled(tracker: AbortListenerTracker) {
  return vi.waitFor(() => expect(tracker.active).toBe(0), { timeout: 2_000 });
}

describe('DurableAgent detaches the caller abort listener', () => {
  const trackers: AbortListenerTracker[] = [];

  afterEach(async () => {
    for (const tracker of trackers.splice(0)) tracker.restore();
    vi.restoreAllMocks();
    globalRunRegistry.clear();
  });

  /** A tracked composite the idle loop would hand a turn. */
  function trackedSignal() {
    const tracker = trackAbortListeners(new AbortController());
    trackers.push(tracker);
    return tracker;
  }

  it.each(['stream', 'generate'] as const)('detaches when %s() settles', async methodType => {
    const pubsub = new EventEmitterPubSub();
    try {
      const { agent } = createAgent({ id: `abort-detach-${methodType}`, model: answeringModel(), pubsub });
      const tracker = trackedSignal();
      const modelSettings = { timeout: { totalMs: 30_000 } };

      if (methodType === 'stream') {
        const result = await agent.stream('hi', { abortSignal: tracker.signal, modelSettings });
        const execution = globalRunRegistry.get(result.runId)?.workflowExecution;
        for await (const _ of result.fullStream) {
          /* drain so the run reaches its finish */
        }
        await execution;
        // Settled before the caller's explicit cleanup(): the run owns detach.
        expect(tracker.added).toBeGreaterThanOrEqual(1);
        expect(tracker.active).toBe(0);
        result.cleanup();
      } else {
        const result = await agent.generate('hi', { abortSignal: tracker.signal, modelSettings });
        expect(result.runId).toBeDefined();
        await settled(tracker);
        expect(tracker.added).toBeGreaterThanOrEqual(1);
        expect(tracker.active).toBe(0);
      }
    } finally {
      await pubsub.close();
    }
  });

  it.each(['stream', 'generate'] as const)('detaches when %s() fails', async methodType => {
    const pubsub = new EventEmitterPubSub();
    try {
      const { agent } = createAgent({ id: `abort-detach-fail-${methodType}`, model: failingModel(), pubsub });
      const tracker = trackedSignal();
      const modelSettings = { maxRetries: 0, timeout: { totalMs: 30_000 } };

      if (methodType === 'stream') {
        const result = await agent.stream('hi', { abortSignal: tracker.signal, modelSettings });
        const execution = globalRunRegistry.get(result.runId)?.workflowExecution;
        const failures: string[] = [];
        try {
          for await (const chunk of result.fullStream) {
            // The run fails through an error chunk; the stream itself may also reject.
            if ((chunk as any).type === 'error') failures.push(String((chunk as any).payload?.error?.message));
          }
        } catch (error) {
          failures.push((error as Error).message);
        }
        await execution?.catch(() => {});
        // The run really failed, so the listener accounting below is not vacuous.
        expect(failures.join('\n')).toContain('model exploded');
        expect(tracker.added).toBeGreaterThanOrEqual(1);
        expect(tracker.active).toBe(0);
        result.cleanup();
      } else {
        const rejection = await agent.generate('hi', { abortSignal: tracker.signal, modelSettings }).then(
          () => undefined,
          (error: Error) => error,
        );
        expect(rejection?.message).toContain('model exploded');
        await settled(tracker);
        expect(tracker.added).toBeGreaterThanOrEqual(1);
        expect(tracker.active).toBe(0);
      }
    } finally {
      await pubsub.close();
    }
  });

  it.each(['stream', 'generate'] as const)(
    'does not accumulate listeners when one caller signal spans many %s() runs',
    async methodType => {
      const pubsub = new EventEmitterPubSub();
      try {
        const { agent } = createAgent({ id: `abort-detach-reuse-${methodType}`, model: answeringModel(), pubsub });
        const tracker = trackedSignal();
        const modelSettings = { timeout: { totalMs: 30_000 } };
        const turns = 3;

        for (let turn = 0; turn < turns; turn++) {
          if (methodType === 'stream') {
            const result = await agent.stream('hi', { abortSignal: tracker.signal, modelSettings });
            const execution = globalRunRegistry.get(result.runId)?.workflowExecution;
            for await (const _ of result.fullStream) {
              /* drain */
            }
            await execution;
            result.cleanup();
          } else {
            await agent.generate('hi', { abortSignal: tracker.signal, modelSettings });
          }
          // Each run releases its own listener, so the composite never grows.
          await settled(tracker);
        }
        expect(tracker.added).toBeGreaterThanOrEqual(turns);
      } finally {
        await pubsub.close();
      }
    },
  );

  it('detaches when a recovered run settles', async () => {
    const gate = createGate();
    const tracker = trackedSignal();
    let observed: { added: number; active: number } | undefined;
    const scenario = createRestartScenario({
      kind: 'durable',
      runId: 'abort-detach-recover',
      recoverAbortSignal: tracker.signal,
      onRecoveredExecutionSettled: () => {
        observed = { added: tracker.added, active: tracker.active };
      },
      build: ({ core, generation }) =>
        new core.Agent({
          id: 'abort-detach-recover-agent',
          name: 'Abort detach recover agent',
          instructions: 'Answer.',
          model: new MockLanguageModelV2({
            doStream: async () => {
              if (generation === 1) await gate.wait();
              return {
                stream: convertArrayToReadableStream(textParts('recovered') as any),
                rawCall: { rawPrompt: null, rawSettings: {} },
                warnings: [],
              };
            },
          }),
        }),
    });
    try {
      const original = await scenario.start(({ agent, runId }) => agent.stream('hi', { runId }));
      const drained = original.driven
        .then((result: any) =>
          (async () => {
            for await (const _ of result.fullStream) {
              /* drain graph 1 once released */
            }
          })(),
        )
        .catch(() => undefined);
      await gate.reached;
      const recovered = await scenario.restart(await original.checkpoint());
      expect(recovered.streamErrors).toEqual([]);
      expect(recovered.executionError).toBeUndefined();
      expect(recovered.text).toBe('recovered');
      // Read while the run is still live, before the harness's cleanup().
      expect(observed).toBeDefined();
      expect(observed!.added).toBeGreaterThanOrEqual(1);
      expect(observed!.active).toBe(0);
      gate.release();
      await drained;
    } finally {
      gate.release();
      await scenario.stop();
    }
  }, 30_000);

  it('detaches when recover() is refused for a run another execution holds', async () => {
    const pubsub = new EventEmitterPubSub();
    try {
      const storage = new InMemoryStore();
      const agentId = 'abort-detach-recover-active';
      const { agent } = createAgent({ id: agentId, model: answeringModel(), pubsub, storage });
      const runId = 'abort-detach-recover-active-run';
      // A stored run still owned by a live execution elsewhere: `recover()`
      // reads the snapshot, installs its listener, and only then has its claim
      // refused, so this asserts the setup-error path detaches too.
      await seedRunningRun(storage, runId, agentId);
      const workflows = (await storage.getStore('workflows'))!;
      await workflows.claimRunOwnership({ runId, ownerId: 'foreign-execution', leaseMs: EXECUTION_LEASE_TTL_MS });

      const tracker = trackedSignal();
      await expect(agent.recover(runId, { abortSignal: tracker.signal })).rejects.toMatchObject({
        id: 'DURABLE_AGENT_RUN_ACTIVE',
      });
      expect(tracker.added).toBeGreaterThanOrEqual(1);
      expect(tracker.active).toBe(0);
    } finally {
      await pubsub.close();
    }
  });

  it('detaches when the run hits its total deadline while setup is still blocked', async () => {
    const pubsub = new EventEmitterPubSub();
    const storage = new InMemoryStore();
    const gate = createGate();
    let goalReadStarted = false;
    let goalReadReleased = false;
    // `beginGoalActivity` reads the thread objective inside the run's workflow
    // promise, with no abort signal and no timeout of its own. Holding that read
    // keeps the promise pending after the run's total deadline has already
    // terminated it, which is when the caller's listener has to go.
    const threadState = (await storage.getStore('threadState'))!;
    const realGetState = threadState.getState.bind(threadState);
    vi.spyOn(threadState, 'getState').mockImplementation(async (args: any) => {
      if (args?.type === GOAL_STATE_TYPE) {
        goalReadStarted = true;
        await gate.wait();
        goalReadReleased = true;
        return undefined as never;
      }
      return realGetState(args);
    });

    try {
      const { agent } = createAgent({
        id: 'abort-detach-deadline',
        model: answeringModel(),
        pubsub,
        storage,
        memory: new MockMemory(),
        goal: goalConfig(),
      });
      const tracker = trackedSignal();
      const result = await agent.stream('hi', {
        abortSignal: tracker.signal,
        memory: { thread: 't', resource: 'r' },
        modelSettings: { timeout: { totalMs: 60 } },
      } as never);
      const execution = globalRunRegistry.get(result.runId)?.workflowExecution;

      await vi.waitFor(() => expect(goalReadStarted).toBe(true), { timeout: 2_000 });
      await settled(tracker);
      // Released by the deadline, not by the run settling: the read is still held.
      expect(goalReadReleased).toBe(false);
      expect(tracker.added).toBeGreaterThanOrEqual(1);
      expect(tracker.active).toBe(0);

      gate.release();
      await execution?.catch(() => undefined);
      result.cleanup();
    } finally {
      gate.release();
      await pubsub.close();
    }
  }, 20_000);

  it('detaches when recovery reporting fails', async () => {
    const pubsub = new EventEmitterPubSub();
    const storage = new InMemoryStore();
    const runId = 'abort-detach-recover-report';
    const agentId = 'abort-detach-recover-report-agent';
    // A logger that throws turns the failure report itself into the error. The
    // report runs before the old release line, so without an ownership guard the
    // caller's listener would be retained.
    const logger = {
      debug() {},
      info() {},
      warn() {
        throw new Error('logger exploded');
      },
      error() {
        throw new Error('logger exploded');
      },
      trackException() {},
      getTransports() {
        return [];
      },
    };
    const originalPublish = pubsub.publish.bind(pubsub);
    vi.spyOn(pubsub, 'publish').mockImplementation(async (topic: never, message: never) => {
      if ((message as unknown as { type?: string })?.type === 'error') throw new Error('publish failed');
      return originalPublish(topic, message);
    });

    try {
      const { agent } = createAgent({ id: agentId, model: answeringModel(), pubsub, storage, logger });
      // A stored, unclaimed running run: the claim succeeds, so the listener is
      // installed, and the failure comes from setup after it.
      await seedRunningRun(storage, runId, agentId);

      const tracker = trackedSignal();
      await expect(agent.recover(runId, { abortSignal: tracker.signal })).rejects.toThrow('logger exploded');
      expect(tracker.added).toBeGreaterThanOrEqual(1);
      expect(tracker.active).toBe(0);
    } finally {
      await pubsub.close();
    }
  });
});
