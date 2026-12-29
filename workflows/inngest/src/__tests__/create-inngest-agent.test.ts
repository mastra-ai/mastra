/**
 * Tests for createInngestAgent factory function
 *
 * These tests verify the new simplified API for creating Inngest-powered durable agents.
 * Full streaming tests are covered by inngest-durable-agent-suite.test.ts which tests
 * the same workflow infrastructure with complete Inngest integration.
 */

import { Agent, isDurableAgentLike } from '@mastra/core/agent';
import type { AgentConfig } from '@mastra/core/agent';
import {
  AGENT_CONTROL_TOPIC,
  AGENT_STREAM_TOPIC,
  AgentControlEventTypes,
  AgentStreamEventTypes,
  DURABLE_CONTEXT_SEGMENT_KEY,
  DURABLE_STOP_WHEN_ERROR_ID,
  DurableStepIds,
  agentThreadStreamRuntime,
  createDurableAgentStream,
  globalRunRegistry,
} from '@mastra/core/agent/durable';
import { InMemoryServerCache } from '@mastra/core/cache';
import { ErrorCategory, ErrorDomain, MastraError } from '@mastra/core/error';
import { CachingPubSub, EventEmitterPubSub } from '@mastra/core/events';
import { Mastra } from '@mastra/core/mastra';
import { MASTRA_NORMALIZED_USER_KEY, RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { DefaultStorage } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { Inngest } from 'inngest';
import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod';

import { InngestDurableStepIds, resumeClaimKey } from '../durable-agent/create-inngest-agentic-workflow';
import { InngestExecutionEngine } from '../execution-engine';
import { createInngestAgent, isInngestAgent } from '../index';

// Mock model for testing
function createMockModel() {
  return {
    provider: 'test',
    modelId: 'test-model',
    specificationVersion: 'v1',
    supportsStructuredOutputs: true,
    doGenerate: vi.fn(),
    doStream: vi.fn().mockImplementation(async () => {
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: 'text-delta', textDelta: 'Hello ' });
            controller.enqueue({ type: 'text-delta', textDelta: 'World!' });
            controller.enqueue({
              type: 'finish',
              finishReason: 'stop',
              usage: { promptTokens: 10, completionTokens: 5 },
            });
            controller.close();
          },
        }),
        rawCall: { rawPrompt: '', rawSettings: {} },
      };
    }),
  };
}

const INNGEST_PORT = 4100;

describe('createInngestAgent factory function', () => {
  const inngest = new Inngest({
    id: 'create-inngest-agent-tests',
    baseUrl: `http://localhost:${INNGEST_PORT}`,
  });

  it('advertises detached streams when the wrapped Agent has streams disabled', () => {
    const agent = new Agent({
      id: 'detached-streams',
      name: 'Detached streams',
      instructions: 'Test',
      model: createMockModel() as any,
      durable: false,
    });
    const durableAgent = createInngestAgent({ agent, inngest });

    expect(agent.hasResumableStreams()).toBe(false);
    expect(durableAgent.hasResumableStreams()).toBe(true);
  });

  it('should create an InngestAgent from a regular Agent', () => {
    const agent = new Agent({
      id: 'factory-test',
      name: 'Factory Test',
      instructions: 'Test',
      model: createMockModel() as any,
    });

    const durableAgent = createInngestAgent({ agent, inngest });

    expect(durableAgent.id).toBe('factory-test');
    expect(durableAgent.name).toBe('Factory Test');
    expect(durableAgent.agent).toBe(agent);
    expect(durableAgent.inngest).toBe(inngest);
    expect(typeof durableAgent.stream).toBe('function');
    expect(typeof durableAgent.resume).toBe('function');
    expect(typeof durableAgent.prepare).toBe('function');
    expect(typeof durableAgent.getDurableWorkflows).toBe('function');
  });

  it.each(
    (['default', 'evented'] as const).flatMap(executionEngine =>
      [false, true].map(registerFirst => ({ executionEngine, registerFirst })),
    ),
  )(
    'isolates inner policy at structural registration: $executionEngine / registered=$registerFirst',
    async ({ executionEngine, registerFirst }) => {
      const threadBus = new EventEmitterPubSub();
      const workflowBus = new EventEmitterPubSub();
      const agent = new Agent({
        id: 'policy-inner',
        name: 'Policy inner',
        instructions: 'Help.',
        model: 'openai/gpt-4o',
      });
      const host = new Mastra({ logger: false, durable: { executionEngine, cleanupTimeoutMs: 0 } });
      if (registerFirst) host.addAgent(agent);
      const wrapped = createInngestAgent({ agent, inngest, pubsub: workflowBus });
      const registered = new Mastra({
        logger: false,
        storage: new InMemoryStore(),
        pubsub: threadBus,
        agents: { wrapped },
        durable: { executionEngine },
      });
      expect(registered.getAgent('wrapped')).toBe(wrapped);
      expect(wrapped.agent).toBe(agent);
      expect(agent.__getExecutionEnginePolicy()).toBe(registerFirst ? executionEngine : false);
      expect(agent.getPubSub()).toBe(registered.pubsub);
      expect(wrapped.pubsub).toBeInstanceOf(CachingPubSub);
      expect(wrapped.pubsub).not.toBe(registered.pubsub);
      // Inngest's Proxy must remain on the legacy compatibility path.
      expect(isDurableAgentLike(wrapped)).toBe(true);
      host.addAgent(agent);
      expect(agent.__getExecutionEnginePolicy()).toBe(executionEngine);
      await expect(registered.recoverAllDurableAgents()).resolves.toEqual({
        agents: 1,
        recovered: 0,
        succeeded: 0,
        failed: 0,
        skipped: 0,
      });
      const fork = wrapped.__fork();
      expect(isInngestAgent(fork)).toBe(true);
      const forkHost = new Mastra({ logger: false, agents: { fork }, durable: { executionEngine } });
      expect(forkHost.getAgent('fork')).toBe(fork);
      expect(fork.agent.__getExecutionEnginePolicy()).toBe(executionEngine);
      expect(fork.agent.durable).toEqual(agent.durable);
      forkHost.addAgent(fork.agent);
      expect(fork.agent.__getExecutionEnginePolicy()).toBe(executionEngine);
      expect(fork.durableLoopWorkflowName).toBe('inngest:durable-agentic-loop');
    },
  );

  it('should be detected by isInngestAgent type guard', () => {
    const agent = new Agent({
      id: 'type-guard-test',
      name: 'Type Guard Test',
      instructions: 'Test',
      model: createMockModel() as any,
    });

    const durableAgent = createInngestAgent({ agent, inngest });

    expect(isInngestAgent(durableAgent)).toBe(true);
    expect(isInngestAgent(agent)).toBe(false);
    expect(isInngestAgent(null)).toBe(false);
    expect(isInngestAgent({})).toBe(false);
  });

  it('should return durable workflows from getDurableWorkflows', () => {
    const agent = new Agent({
      id: 'workflows-test',
      name: 'Workflows Test',
      instructions: 'Test',
      model: createMockModel() as any,
    });

    const durableAgent = createInngestAgent({ agent, inngest });
    const workflows = durableAgent.getDurableWorkflows();

    expect(Array.isArray(workflows)).toBe(true);
    expect(workflows.length).toBe(1);
    expect(workflows[0].id).toBe(InngestDurableStepIds.AGENTIC_LOOP);
  });

  // Issue #25154: server approval guards and suspended-run discovery look up
  // snapshots under this name, so it must match the registered loop workflow.
  it('advertises its namespaced loop workflow name', () => {
    const agent = new Agent({
      id: 'loop-name-test',
      name: 'Loop Name Test',
      instructions: 'Test',
      model: createMockModel() as any,
    });

    const durableAgent = createInngestAgent({ agent, inngest });

    expect(durableAgent.durableLoopWorkflowName).toBe('inngest:durable-agentic-loop');
    expect(durableAgent.durableLoopWorkflowName).toBe(durableAgent.getDurableWorkflows()[0].id);
    expect(isDurableAgentLike(durableAgent)).toBe(true);
  });

  it('should prepare for durable execution', async () => {
    const agent = new Agent({
      id: 'prepare-test',
      name: 'Prepare Test',
      instructions: 'Test',
      model: createMockModel() as any,
    });

    const durableAgent = createInngestAgent({ agent, inngest });
    const result = await durableAgent.prepare([{ role: 'user', content: 'Hello' }]);

    expect(result.runId).toBeDefined();
    expect(typeof result.runId).toBe('string');
    expect(result.messageId).toBeDefined();
    expect(result.workflowInput).toBeDefined();
    expect(result.workflowInput.agentId).toBe('prepare-test');
  });

  it('should have observe method for reconnecting to streams', () => {
    const agent = new Agent({
      id: 'observe-test',
      name: 'Observe Test',
      instructions: 'Test',
      model: createMockModel() as any,
    });

    const durableAgent = createInngestAgent({ agent, inngest });

    // Verify observe method exists and is a function
    expect(typeof durableAgent.observe).toBe('function');
  });

  describe('recovery (owned by Inngest, not Mastra)', () => {
    function createRecoveryTestAgent(id: string) {
      const agent = new Agent({
        id,
        name: id,
        instructions: 'Test',
        model: createMockModel() as any,
      });
      return createInngestAgent({ agent, inngest });
    }

    it.each(['recover', 'listActiveRuns'] as const)(
      '%s() rejects with a typed 400 "not supported" error instead of the base Agent durable error',
      async method => {
        const durableAgent = createRecoveryTestAgent(`recover-${method}`);
        new Mastra({ agents: { a: durableAgent as any }, storage: new InMemoryStore(), logger: false });

        const call = method === 'recover' ? durableAgent.recover('run-1') : durableAgent.listActiveRuns();
        const error = await call.catch(e => e);

        expect(error).toBeInstanceOf(MastraError);
        expect(error.id).toBe('INNGEST_AGENT_RECOVER_NOT_SUPPORTED');
        expect(error.details).toMatchObject({ status: 400, agentId: `recover-${method}`, method });
        expect(error.message).toContain(`InngestAgent.${method}() is not supported`);
        expect(error.message).not.toContain('durable: true');
      },
    );

    it('recoverActiveRuns() is a no-op', async () => {
      const durableAgent = createRecoveryTestAgent('recover-active-runs');

      await expect(durableAgent.recoverActiveRuns()).resolves.toEqual({ recovered: [], succeeded: 0, failed: 0 });
    });

    it('still satisfies isDurableAgentLike', () => {
      expect(isDurableAgentLike(createRecoveryTestAgent('recover-duck-type'))).toBe(true);
    });

    it('is skipped quietly by Mastra.recoverAllDurableAgents()', async () => {
      const durableAgent = createRecoveryTestAgent('recover-all');
      const mastra = new Mastra({
        agents: { recoverAll: durableAgent as any },
        storage: new InMemoryStore(),
        logger: false,
      });
      const errorSpy = vi.spyOn(mastra.getLogger(), 'error');

      const result = await mastra.recoverAllDurableAgents();

      expect(result).toEqual({ agents: 1, recovered: 0, succeeded: 0, failed: 0, skipped: 0 });
      expect(errorSpy).not.toHaveBeenCalled();
    });
  });
});

describe('createInngestAgent observe-replay wiring', () => {
  const inngest = new Inngest({
    id: 'create-inngest-agent-observe-replay',
    baseUrl: `http://localhost:${INNGEST_PORT}`,
  });

  function makeAgent(id: string) {
    return new Agent({
      id,
      name: id,
      instructions: 'Test',
      model: createMockModel() as any,
    });
  }

  it('always wraps the inner pubsub in CachingPubSub, even without a configured cache', () => {
    // Regression: bare InngestPubSub has no history replay, so `observe()` would only see
    // chunks emitted after subscription. The factory must wrap with CachingPubSub by default
    // (mirroring the in-memory DurableAgent), falling back to InMemoryServerCache.
    const durableAgent = createInngestAgent({ agent: makeAgent('observe-replay-default'), inngest });

    expect(durableAgent.pubsub).toBeInstanceOf(CachingPubSub);
    expect(durableAgent.cache).toBeInstanceOf(InMemoryServerCache);
  });

  it('honors a user-provided cache instead of the InMemoryServerCache fallback', () => {
    const customCache = new InMemoryServerCache();
    const durableAgent = createInngestAgent({
      agent: makeAgent('observe-replay-custom-cache'),
      inngest,
      cache: customCache,
    });

    expect(durableAgent.cache).toBe(customCache);
    expect(durableAgent.pubsub).toBeInstanceOf(CachingPubSub);
  });

  it('reuses an inner CachingPubSub instead of double-wrapping it, reporting the configured cache', () => {
    const wrapperCache = new InMemoryServerCache();
    const configuredCache = new InMemoryServerCache();
    const inner = new CachingPubSub(new EventEmitterPubSub(), wrapperCache);
    const durableAgent = createInngestAgent({
      agent: makeAgent('observe-replay-reuse-caching'),
      inngest,
      pubsub: inner,
      cache: configuredCache,
    });

    expect(durableAgent.pubsub).toBe(inner);
    expect(durableAgent.cache).toBe(configuredCache);
  });

  it("reuses an inner CachingPubSub and reports Mastra's serverCache when no cache is configured", () => {
    const serverCache = new InMemoryServerCache();
    const inner = new CachingPubSub(new EventEmitterPubSub(), new InMemoryServerCache());
    const durableAgent = createInngestAgent({
      agent: makeAgent('observe-replay-reuse-mastra'),
      inngest,
      pubsub: inner,
    });
    durableAgent.__setMastra({ serverCache } as unknown as Mastra);

    expect(durableAgent.pubsub).toBe(inner);
    expect(durableAgent.cache).toBe(serverCache);
  });

  it("wraps with Mastra's serverCache when registered first, and keeps the resolved bus afterwards", () => {
    const serverCache = new InMemoryServerCache();
    const inner = new EventEmitterPubSub();
    const durableAgent = createInngestAgent({
      agent: makeAgent('observe-replay-mastra-cache'),
      inngest,
      pubsub: inner,
    });
    durableAgent.__setMastra({ serverCache, pubsub: new EventEmitterPubSub() } as unknown as Mastra);

    const pubsub = durableAgent.pubsub as CachingPubSub;
    expect(pubsub.getInner()).toBe(inner);
    expect(pubsub.getCache()).toBe(serverCache);
    expect(durableAgent.cache).toBe(serverCache);

    durableAgent.__setMastra({ serverCache: new InMemoryServerCache(), pubsub: new EventEmitterPubSub() } as any);
    expect(durableAgent.pubsub).toBe(pubsub);
    expect(durableAgent.cache).toBe(serverCache);
  });

  it('forks onto the same inner pubsub and resolved cache', () => {
    const inner = new EventEmitterPubSub();
    const durableAgent = createInngestAgent({ agent: makeAgent('observe-replay-fork'), inngest, pubsub: inner });
    const cache = durableAgent.cache;

    const fork = durableAgent.__fork();
    const forkPubsub = fork.pubsub as CachingPubSub;
    expect(forkPubsub.getInner()).toBe(inner);
    expect(forkPubsub.getCache()).toBe(cache);
    expect(fork.cache).toBe(cache);
  });

  // The next two tests mirror packages/core/src/agent/durable/__tests__/resumable-streams.test.ts
  // ("Late subscriber replay") to prove createInngestAgent wires the same replay semantics
  // that the in-memory DurableAgent provides. Without the CachingPubSub wrapper these would
  // both fail: bare InngestPubSub has no history and a late observer would miss every chunk
  // emitted before its subscribe call.
  //
  // Replace the inner InngestPubSub with an in-process EventEmitterPubSub. The wrapper's
  // history-replay path is the code under test; we just need a live-event broker that
  // doesn't try to hit Inngest realtime. This mirrors the inner used by the in-memory
  // resumable-streams test in packages/core/src/agent/durable/__tests__.
  function swapInnerToInProcess(durableAgent: any) {
    (durableAgent.pubsub as any).inner = new EventEmitterPubSub();
  }

  it('should replay all events to a late subscriber', async () => {
    const durableAgent = createInngestAgent({ agent: makeAgent('observe-replay-late'), inngest });
    swapInnerToInProcess(durableAgent);
    const pubsub = durableAgent.pubsub;
    const runId = 'inngest-observe-run-late';
    const topic = AGENT_STREAM_TOPIC(runId);
    const receivedEvents: any[] = [];

    // 1. Publish some events before any subscriber
    await pubsub.publish(topic, {
      type: AgentStreamEventTypes.CHUNK,
      runId,
      data: { chunk: 'Hello ' },
    } as any);
    await pubsub.publish(topic, {
      type: AgentStreamEventTypes.CHUNK,
      runId,
      data: { chunk: 'World!' },
    } as any);
    await pubsub.publish(topic, {
      type: AgentStreamEventTypes.FINISH,
      runId,
      data: { text: 'Hello World!' },
    } as any);

    // Wait for cache writes
    await new Promise(resolve => setTimeout(resolve, 20));

    // 2. Late subscriber joins and should receive all events
    await pubsub.subscribeWithReplay(topic, event => {
      receivedEvents.push(event);
    });

    // 3. Verify all events were received in order
    expect(receivedEvents).toHaveLength(3);
    expect(receivedEvents[0].type).toBe(AgentStreamEventTypes.CHUNK);
    expect(receivedEvents[0].data).toEqual({ chunk: 'Hello ' });
    expect(receivedEvents[1].type).toBe(AgentStreamEventTypes.CHUNK);
    expect(receivedEvents[1].data).toEqual({ chunk: 'World!' });
    expect(receivedEvents[2].type).toBe(AgentStreamEventTypes.FINISH);
  });

  it.each(['stream', 'generate'] as const)(
    '%s terminates when the opening event and error event cannot be published',
    async method => {
      const error = new Error('Pubsub transport unavailable');
      class UnavailablePubSub extends EventEmitterPubSub {
        override async publish(): Promise<void> {
          throw error;
        }
      }
      const durableAgent = createInngestAgent({
        agent: makeAgent(`opening-publish-failure-${method}`),
        inngest,
        pubsub: new UnavailablePubSub(),
      });
      const errors: unknown[] = [];
      let cleanup: (() => void) | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const run = async () => {
          if (method === 'generate') {
            await expect(
              durableAgent.generate('Hello', {
                onError: ({ error }) => {
                  errors.push(error);
                },
              }),
            ).rejects.toThrow('Pubsub transport unavailable');
          } else {
            const result = await durableAgent.stream('Hello', {
              onError: ({ error }) => {
                errors.push(error);
              },
            });
            cleanup = result.cleanup;
            const chunks = [];
            for await (const chunk of result.fullStream) {
              chunks.push(chunk);
            }
            expect(chunks).toEqual([{ type: 'error', payload: { error } }]);
          }
          expect(errors).toEqual([error]);
        };
        await Promise.race([
          run(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Stream did not terminate after publish failure')), 1000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
        cleanup?.();
      }
    },
  );

  // Steps send whole response lists when an observer that attaches mid-run can't read the run's
  // earlier events, so the router must answer for the bus that carries the agent's stream.
  it.each([
    ['keeps', {}, true],
    ['keeps no', { cache: false as const }, false],
  ])('tells steps the agent stream %s history', (_, options, replays) => {
    const durableAgent = createInngestAgent({
      agent: makeAgent(`replay-routing-${replays}`),
      inngest,
      pubsub: new EventEmitterPubSub(),
      ...options,
    });
    const workflow = durableAgent
      .getDurableWorkflows()
      .find((candidate: any) => candidate.id === InngestDurableStepIds.AGENTIC_LOOP) as any;
    const routed = workflow.__getPubsubFactory()(new EventEmitterPubSub());
    expect(routed.__replaysTopic(AGENT_STREAM_TOPIC('run'))).toBe(replays);
    // Other topics follow the workflow's own bus.
    expect(routed.__replaysTopic('workflow.events.v2.run')).toBe(false);
  });

  it('routes workflow agent topics through the configured pubsub exactly once', async () => {
    const customPubsub = new EventEmitterPubSub();
    const customPublish = vi.spyOn(customPubsub, 'publish');
    const durableAgent = createInngestAgent({
      agent: makeAgent('observe-custom-pubsub-routing'),
      inngest,
      pubsub: customPubsub,
    });

    const workflow = durableAgent
      .getDurableWorkflows()
      .find((candidate: any) => candidate.id === InngestDurableStepIds.AGENTIC_LOOP) as any;
    expect(workflow).toBeDefined();
    expect(workflow.__getEmitWorkflowEvents()).toBe(false);

    const factory = workflow.__getPubsubFactory?.();
    expect(typeof factory).toBe('function');

    const workflowDefault = new EventEmitterPubSub();
    const defaultPublish = vi.spyOn(workflowDefault, 'publish');
    const routed = factory(workflowDefault);
    const runId = 'inngest-custom-pubsub-run';
    const streamTopic = AGENT_STREAM_TOPIC(runId);
    const controlTopic = AGENT_CONTROL_TOPIC(runId);

    await routed.publish(streamTopic, {
      type: AgentStreamEventTypes.CHUNK,
      runId,
      data: { chunk: 'from-workflow' },
    } as any);
    await routed.publish(controlTopic, {
      type: 'agent-control-abort-request',
      runId,
      data: {},
    } as any);

    expect(customPublish).toHaveBeenCalledTimes(2);
    expect(customPublish).toHaveBeenNthCalledWith(1, streamTopic, expect.any(Object), undefined);
    expect(customPublish).toHaveBeenNthCalledWith(2, controlTopic, expect.any(Object), undefined);
    expect(defaultPublish).not.toHaveBeenCalled();

    const replayed: any[] = [];
    await durableAgent.pubsub.subscribeWithReplay(streamTopic, event => {
      replayed.push(event);
    });
    expect(replayed).toHaveLength(1);
    expect(replayed[0].data).toEqual({ chunk: 'from-workflow' });

    const workflowTopic = `workflow.events.v2.${runId}`;
    await routed.publish(workflowTopic, {
      type: 'watch',
      runId,
      data: { type: 'workflow-step-result' },
    } as any);
    expect(defaultPublish).toHaveBeenCalledOnce();
    expect(defaultPublish).toHaveBeenCalledWith(workflowTopic, expect.any(Object), undefined);
    expect(customPublish).toHaveBeenCalledTimes(2);

    const customClearTopic = vi.spyOn(durableAgent.pubsub, 'clearTopic');
    const defaultClearTopic = vi.spyOn(workflowDefault, 'clearTopic');
    await routed.clearTopic(streamTopic);
    await routed.clearTopic(workflowTopic);
    expect(customClearTopic).toHaveBeenCalledOnce();
    expect(customClearTopic).toHaveBeenCalledWith(streamTopic);
    expect(defaultClearTopic).toHaveBeenCalledOnce();
    expect(defaultClearTopic).toHaveBeenCalledWith(workflowTopic);

    expect(routed.supportedModes).toEqual(['pull']);
    expect(routed.supportsNativeBatching).toBe(true);
    expect(routed.supportsOffsets).toBe(false);

    const collectNested = (steps: any[]): any[] => {
      const found: any[] = [];
      for (const step of steps ?? []) {
        const inner = step.type === 'step' ? step.step : (step.step?.step ?? step.step);
        if ((step.type === 'step' || step.type === 'loop' || step.type === 'foreach') && inner?.executionGraph) {
          found.push(inner);
          found.push(...collectNested(inner.executionGraph.steps));
        } else if (step.type === 'parallel' || step.type === 'conditional') {
          found.push(...collectNested(step.steps));
        }
      }
      return found;
    };
    const nested = collectNested(workflow.executionGraph.steps);
    expect(nested.length).toBeGreaterThan(0);
    for (const inner of nested) {
      expect(inner.__getPubsubFactory()).toBe(factory);
      expect(inner.__getEmitWorkflowEvents()).toBe(false);
    }
  });

  it('routes runtime workflow error events through the configured pubsub exactly once', async () => {
    const customPubsub = new EventEmitterPubSub();
    const customPublish = vi.spyOn(customPubsub, 'publish');
    const durableAgent = createInngestAgent({
      agent: makeAgent('runtime-custom-pubsub-routing'),
      inngest,
      pubsub: customPubsub,
    });
    const workflow = durableAgent
      .getDurableWorkflows()
      .find((candidate: any) => candidate.id === InngestDurableStepIds.AGENTIC_LOOP) as any;
    const execute = vi.spyOn(InngestExecutionEngine.prototype, 'execute').mockResolvedValue({
      status: 'failed',
      steps: {},
      state: {},
      error: new Error('runtime failure'),
    } as any);
    const lifecycle = vi
      .spyOn(InngestExecutionEngine.prototype as any, 'invokeLifecycleCallbacksInternal')
      .mockResolvedValue(undefined);
    const runId = 'inngest-runtime-custom-pubsub-run';
    const step = {
      run: vi.fn(async (_id: string, fn: () => unknown) => fn()),
    };

    try {
      await expect(
        workflow.getFunction().fn({
          event: {
            data: {
              inputData: { __workflowKind: 'durable-agent', runId },
              runId,
            },
          },
          step,
          attempt: 0,
        }),
      ).rejects.toThrow('Workflow failed');
    } finally {
      execute.mockRestore();
      lifecycle.mockRestore();
    }

    expect(customPublish).toHaveBeenCalledOnce();
    expect(customPublish).toHaveBeenCalledWith(
      AGENT_STREAM_TOPIC(runId),
      expect.objectContaining({ type: AgentStreamEventTypes.ERROR, runId }),
      undefined,
    );
  });

  it('publishes the real message when the failed result carries a serialized error (#25161)', async () => {
    const customPubsub = new EventEmitterPubSub();
    const customPublish = vi.spyOn(customPubsub, 'publish');
    const durableAgent = createInngestAgent({
      agent: makeAgent('runtime-serialized-error'),
      inngest,
      pubsub: customPubsub,
    });
    const workflow = durableAgent
      .getDurableWorkflows()
      .find((candidate: any) => candidate.id === InngestDurableStepIds.AGENTIC_LOOP) as any;
    // Step failures reach the workflow result as plain SerializedError objects (formatResultError → toJSON()).
    const execute = vi.spyOn(InngestExecutionEngine.prototype, 'execute').mockResolvedValue({
      status: 'failed',
      steps: {},
      state: {},
      error: { name: 'Error', message: 'step output size is greater than the limit' },
    } as any);
    const lifecycle = vi
      .spyOn(InngestExecutionEngine.prototype as any, 'invokeLifecycleCallbacksInternal')
      .mockResolvedValue(undefined);
    const runId = 'inngest-runtime-serialized-error-run';
    const step = {
      run: vi.fn(async (_id: string, fn: () => unknown) => fn()),
    };

    try {
      await expect(
        workflow.getFunction().fn({
          event: {
            data: {
              inputData: { __workflowKind: 'durable-agent', runId },
              runId,
            },
          },
          step,
          attempt: 0,
        }),
      ).rejects.toThrow('Workflow failed');
    } finally {
      execute.mockRestore();
      lifecycle.mockRestore();
    }

    expect(customPublish).toHaveBeenCalledOnce();
    expect(customPublish).toHaveBeenCalledWith(
      AGENT_STREAM_TOPIC(runId),
      expect.objectContaining({
        type: AgentStreamEventTypes.ERROR,
        runId,
        data: { error: expect.objectContaining({ message: 'step output size is greater than the limit' }) },
      }),
      undefined,
    );
  });

  it('publishes marked stopWhen failures with reject delivery', async () => {
    const customPubsub = new EventEmitterPubSub();
    const customPublish = vi.spyOn(customPubsub, 'publish');
    const durableAgent = createInngestAgent({
      agent: makeAgent('runtime-stop-when-error'),
      inngest,
      pubsub: customPubsub,
    });
    const workflow = durableAgent
      .getDurableWorkflows()
      .find((candidate: any) => candidate.id === InngestDurableStepIds.AGENTIC_LOOP) as any;
    const execute = vi.spyOn(InngestExecutionEngine.prototype, 'execute').mockResolvedValue({
      status: 'failed',
      steps: {},
      state: {},
      error: {
        code: DURABLE_STOP_WHEN_ERROR_ID,
        message: 'stopWhen failed',
        details: { name: 'TypeError', message: 'stopWhen failed' },
      },
    } as any);
    const lifecycle = vi
      .spyOn(InngestExecutionEngine.prototype as any, 'invokeLifecycleCallbacksInternal')
      .mockResolvedValue(undefined);
    const runId = 'inngest-runtime-stop-when-error-run';
    const step = {
      run: vi.fn(async (_id: string, fn: () => unknown) => fn()),
    };

    try {
      await expect(
        workflow.getFunction().fn({
          event: {
            data: {
              inputData: { __workflowKind: 'durable-agent', runId },
              runId,
            },
          },
          step,
          attempt: 0,
        }),
      ).rejects.toThrow('Workflow failed');
    } finally {
      execute.mockRestore();
      lifecycle.mockRestore();
    }

    expect(customPublish).toHaveBeenCalledOnce();
    expect(customPublish).toHaveBeenCalledWith(
      AGENT_STREAM_TOPIC(runId),
      expect.objectContaining({
        type: AgentStreamEventTypes.ERROR,
        runId,
        data: {
          error: { name: 'TypeError', message: 'stopWhen failed' },
          delivery: 'reject',
        },
      }),
      undefined,
    );
  });

  it('should receive both cached and live events', async () => {
    const durableAgent = createInngestAgent({ agent: makeAgent('observe-replay-mixed'), inngest });
    swapInnerToInProcess(durableAgent);
    const pubsub = durableAgent.pubsub;
    const runId = 'inngest-observe-run-mixed';
    const topic = AGENT_STREAM_TOPIC(runId);
    const receivedEvents: any[] = [];

    // 1. Publish cached events
    await pubsub.publish(topic, {
      type: AgentStreamEventTypes.CHUNK,
      runId,
      data: { chunk: 'Cached ' },
    } as any);
    await new Promise(resolve => setTimeout(resolve, 20));

    // 2. Subscribe with replay
    await pubsub.subscribeWithReplay(topic, event => {
      receivedEvents.push(event);
    });

    // 3. Publish live events after subscription
    await pubsub.publish(topic, {
      type: AgentStreamEventTypes.CHUNK,
      runId,
      data: { chunk: 'Live!' },
    } as any);

    // Allow live publish to fan out
    await new Promise(resolve => setTimeout(resolve, 20));

    // 4. Verify both cached and live events received in order
    expect(receivedEvents).toHaveLength(2);
    expect(receivedEvents[0].data).toEqual({ chunk: 'Cached ' });
    expect(receivedEvents[1].data).toEqual({ chunk: 'Live!' });
  });
});

describe('createInngestAgent with Mastra auto-registration', () => {
  const inngest = new Inngest({
    id: 'auto-reg-tests',
    baseUrl: `http://localhost:${INNGEST_PORT}`,
  });

  it('should auto-register workflow when added to Mastra via config', () => {
    const agent = new Agent({
      id: 'auto-reg-agent',
      name: 'Auto Reg Agent',
      instructions: 'Test',
      model: createMockModel() as any,
    });

    const durableAgent = createInngestAgent({ agent, inngest });

    // Create Mastra with durable agent in config
    const mastra = new Mastra({
      storage: new DefaultStorage({
        id: 'auto-reg-test-storage',
        url: ':memory:',
      }),
      agents: { autoRegAgent: durableAgent },
    });

    // Verify agent is registered
    const registeredAgent = mastra.getAgentById('auto-reg-agent');
    expect(registeredAgent).toBeDefined();
    expect(registeredAgent?.id).toBe('auto-reg-agent');

    // Verify workflow is auto-registered
    const workflow = mastra.getWorkflow(InngestDurableStepIds.AGENTIC_LOOP);
    expect(workflow).toBeDefined();
  });

  it('should auto-register workflow when added to Mastra via addAgent', () => {
    const agent = new Agent({
      id: 'add-agent-agent',
      name: 'Add Agent Agent',
      instructions: 'Test',
      model: createMockModel() as any,
    });

    const durableAgent = createInngestAgent({ agent, inngest });

    // Create empty Mastra
    const mastra = new Mastra({
      storage: new DefaultStorage({
        id: 'add-agent-test-storage',
        url: ':memory:',
      }),
    });

    // Add durable agent dynamically
    mastra.addAgent(durableAgent);

    // Verify agent is registered
    const registeredAgent = mastra.getAgentById('add-agent-agent');
    expect(registeredAgent).toBeDefined();

    // Verify workflow is auto-registered
    const workflow = mastra.getWorkflow(InngestDurableStepIds.AGENTIC_LOOP);
    expect(workflow).toBeDefined();
  });

  it('should work with multiple durable agents sharing the same workflow', () => {
    const agent1 = new Agent({
      id: 'multi-agent-1',
      name: 'Multi Agent 1',
      instructions: 'Test',
      model: createMockModel() as any,
    });

    const agent2 = new Agent({
      id: 'multi-agent-2',
      name: 'Multi Agent 2',
      instructions: 'Test',
      model: createMockModel() as any,
    });

    const durableAgent1 = createInngestAgent({ agent: agent1, inngest });
    const durableAgent2 = createInngestAgent({ agent: agent2, inngest });

    // Create Mastra with both durable agents
    const mastra = new Mastra({
      storage: new DefaultStorage({
        id: 'multi-agent-test-storage',
        url: ':memory:',
      }),
      agents: {
        multiAgent1: durableAgent1,
        multiAgent2: durableAgent2,
      },
    });

    // Verify both agents are registered
    expect(mastra.getAgentById('multi-agent-1')).toBeDefined();
    expect(mastra.getAgentById('multi-agent-2')).toBeDefined();

    // Verify workflow is registered (only once)
    const workflow = mastra.getWorkflow(InngestDurableStepIds.AGENTIC_LOOP);
    expect(workflow).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Parity surface tests
//
// These tests exercise the InngestAgent execution surface that was added to
// match DurableAgent: the widened InngestAgentStreamOptions, the abort path,
// untilIdle on resume(), and the generate()/resumeGenerate() wrappers.
//
// We deliberately avoid spinning up a real Inngest dev server. `inngest.send`
// is stubbed to a no-op so stream()/resume() can complete their non-durable
// preparation phase (preparation, run-registry registration, stream
// subscription) and we can assert the observable side effects on
// globalRunRegistry and on the returned result. The durable workflow itself
// is covered by the integration suite.
// ---------------------------------------------------------------------------
describe('InngestAgent parity surface', () => {
  const inngest = new Inngest({
    id: 'parity-tests',
    baseUrl: `http://localhost:${INNGEST_PORT}`,
  });

  // Replace inngest.send with a no-op so stream()/resume() don't attempt
  // a real network roundtrip; the only thing under test here is the
  // non-durable preparation/registry path on the agent itself.
  function stubInngestSend(target: Inngest = inngest) {
    return vi.spyOn(target as any, 'send').mockResolvedValue(undefined as any);
  }

  function makeAgent(id: string) {
    return new Agent({
      id,
      name: id,
      instructions: 'Test',
      model: createMockModel() as any,
    });
  }

  // The agent's CachingPubSub wraps an InngestPubSub. Without a real Inngest
  // dev server, terminal stream events (finish/error/abort) try to publish
  // over inngest realtime and produce unhandled fetch rejections. Swap the
  // inner with an in-process broker so the surface tests stay self-contained.
  function makeIsolatedAgent(id: string) {
    const durableAgent = createInngestAgent({ agent: makeAgent(id), inngest });
    (durableAgent.pubsub as any).inner = new EventEmitterPubSub();
    return durableAgent;
  }

  function setSuspendedSnapshot(durableAgent: ReturnType<typeof makeIsolatedAgent>) {
    (durableAgent as any).__setMastra({
      getStorage: () => ({
        getStore: async () => ({
          loadWorkflowSnapshot: vi.fn().mockResolvedValue({
            value: {},
            context: {},
            status: 'suspended',
            suspendedPaths: { 'agentic-loop': ['agentic-loop'] },
          }),
        }),
      }),
    });
  }

  async function publishStreamEvent(durableAgent: ReturnType<typeof makeIsolatedAgent>, runId: string, event: any) {
    await durableAgent.pubsub.publish(AGENT_STREAM_TOPIC(runId), { runId, ...event } as any);
  }

  // Durable delivery stamps each chunk with its pubsub log index so late
  // subscribers can order frames. The parity checks below assert the chunk
  // sequence itself, so drop the index before comparing.
  function withoutLogIndex<T extends { index?: number }>(chunk: T) {
    const { index: _index, ...rest } = chunk;
    return rest;
  }

  it.each([
    { closeOnSuspend: false, continuation: 'across-suspension' },
    { closeOnSuspend: true, continuation: undefined },
  ])(
    'registers stream() with continuation options when closeOnSuspend=$closeOnSuspend',
    async ({ closeOnSuspend, continuation }) => {
      const durableAgent = makeIsolatedAgent(`thread-registration-${closeOnSuspend}`);
      const sendSpy = stubInngestSend();
      const registerSpy = vi.spyOn(agentThreadStreamRuntime, 'registerRun').mockResolvedValue(undefined);

      const result = await durableAgent.stream([{ role: 'user', content: 'hi' }], { closeOnSuspend });
      try {
        expect(registerSpy).toHaveBeenCalledWith(
          durableAgent,
          result.output,
          expect.objectContaining({ closeOnSuspend }),
          durableAgent.agent.getPubSub(),
          expect.objectContaining({ continuation, stepOwner: expect.any(Function) }),
        );
      } finally {
        result.cleanup();
        registerSpy.mockRestore();
        sendSpy.mockRestore();
      }
    },
  );

  describe('defaultOptions callbacks (#26527)', () => {
    function makeAgentWithDefaultCallbacks(id: string, fired: string[]) {
      const durableAgent = createInngestAgent({
        agent: new Agent({
          id,
          name: id,
          instructions: 'Test',
          model: createMockModel() as any,
          defaultOptions: {
            onStepFinish: () => {
              fired.push('default:onStepFinish');
            },
            onFinish: () => {
              fired.push('default:onFinish');
            },
          },
        }),
        inngest,
      });
      (durableAgent.pubsub as any).inner = new EventEmitterPubSub();
      return durableAgent;
    }

    async function publishStepAndFinish(durableAgent: ReturnType<typeof makeIsolatedAgent>, runId: string) {
      await publishStreamEvent(durableAgent, runId, {
        type: AgentStreamEventTypes.STEP_FINISH,
        data: { stepResult: { reason: 'stop' } },
      });
      await publishStreamEvent(durableAgent, runId, {
        type: AgentStreamEventTypes.FINISH,
        data: { output: { text: 'Done.', steps: [] }, stepResult: { reason: 'stop' } },
      });
    }

    it('leaves defaultOptions callbacks to the step when none are passed at call time', async () => {
      const fired: string[] = [];
      const durableAgent = makeAgentWithDefaultCallbacks('default-callbacks-stream', fired);
      const sendSpy = stubInngestSend();

      const result = await durableAgent.stream([{ role: 'user', content: 'hi' }]);
      try {
        // The step fires them wherever it runs, so the stream that started the run does not.
        await vi.waitFor(() => expect(sendSpy).toHaveBeenCalled());
        const { optionSources } = (sendSpy.mock.calls[0]![0] as any).data.inputData.options;
        expect(optionSources).toMatchObject({ onStepFinish: 'defaults', onFinish: 'defaults' });
        await publishStepAndFinish(durableAgent, result.runId);
        expect(await result.output.finishReason).toBe('stop');
        expect(fired).toEqual([]);
      } finally {
        result.cleanup();
        sendSpy.mockRestore();
      }
    });

    it('lets call-time callbacks override defaultOptions callbacks in stream()', async () => {
      const fired: string[] = [];
      const durableAgent = makeAgentWithDefaultCallbacks('default-callbacks-override', fired);
      const sendSpy = stubInngestSend();

      const result = await durableAgent.stream([{ role: 'user', content: 'hi' }], {
        onStepFinish: () => {
          fired.push('call:onStepFinish');
        },
        onFinish: () => {
          fired.push('call:onFinish');
        },
      });
      try {
        await publishStepAndFinish(durableAgent, result.runId);
        await vi.waitFor(() => expect(fired).toEqual(['call:onStepFinish', 'call:onFinish']));
      } finally {
        result.cleanup();
        sendSpy.mockRestore();
      }
    });

    it('fires defaultOptions callbacks from resume() when none are passed at call time', async () => {
      const fired: string[] = [];
      const durableAgent = makeAgentWithDefaultCallbacks('default-callbacks-resume', fired);
      setSuspendedSnapshot(durableAgent);
      const sendSpy = stubInngestSend();
      const runId = 'default-callbacks-resume-run';

      const result = await durableAgent.resume(runId, { approved: true });
      try {
        await publishStepAndFinish(durableAgent, runId);
        await vi.waitFor(() => expect(fired).toEqual(['default:onStepFinish', 'default:onFinish']));
      } finally {
        result.cleanup();
        sendSpy.mockRestore();
      }
    });

    function makeAgentWithDynamicDefaults(id: string, defaultOptions: AgentConfig['defaultOptions']) {
      const durableAgent = createInngestAgent({
        agent: new Agent({ id, name: id, instructions: 'Test', model: createMockModel() as any, defaultOptions }),
        inngest,
      });
      (durableAgent.pubsub as any).inner = new EventEmitterPubSub();
      return durableAgent;
    }

    it('takes stream() callbacks and execution options from the same defaultOptions resolution', async () => {
      const fired: number[] = [];
      let resolutions = 0;
      const durableAgent = makeAgentWithDynamicDefaults('default-callbacks-single-resolution', () => {
        const resolution = ++resolutions;
        return {
          maxSteps: resolution,
          onFinish: () => {
            fired.push(resolution);
          },
        };
      });
      const sendSpy = stubInngestSend();

      const result = await durableAgent.stream([{ role: 'user', content: 'hi' }]);
      try {
        await vi.waitFor(() => expect(sendSpy).toHaveBeenCalled());
        const { maxSteps, optionSources } = (sendSpy.mock.calls[0]![0] as any).data.inputData.options;
        expect(optionSources).toMatchObject({ onFinish: 'defaults' });
        await globalRunRegistry.get(result.runId)?.defaultOnFinish?.({} as any);
        expect(fired).toEqual([maxSteps]);
      } finally {
        result.cleanup();
        sendSpy.mockRestore();
      }
    });

    it('resolves resume() defaultOptions against the run snapshot request context', async () => {
      const fired: string[] = [];
      const durableAgent = makeAgentWithDynamicDefaults('default-callbacks-resume-context', ({ requestContext }) => ({
        onFinish: () => {
          fired.push(`onFinish:${requestContext.get('tenant')}:${requestContext.get('locale')}`);
        },
      }));
      (durableAgent as any).__setMastra({
        getStorage: () => ({
          getStore: async () => ({
            loadWorkflowSnapshot: vi.fn().mockResolvedValue({
              value: {},
              context: {},
              status: 'suspended',
              suspendedPaths: { 'agentic-loop': ['agentic-loop'] },
              requestContext: { tenant: 'acme', locale: 'en' },
            }),
          }),
        }),
      });
      const sendSpy = stubInngestSend();
      const runId = 'default-callbacks-resume-context-run';

      const result = await durableAgent.resume(
        runId,
        { approved: true },
        { requestContext: new RequestContext([['locale', 'fr']]) },
      );
      try {
        await publishStepAndFinish(durableAgent, runId);
        await vi.waitFor(() => expect(fired).toEqual(['onFinish:acme:fr']));
      } finally {
        result.cleanup();
        sendSpy.mockRestore();
      }
    });

    it("does not resolve resume() defaultOptions or dispatch with the starting run's user", async () => {
      const fired: string[] = [];
      const durableAgent = makeAgentWithDynamicDefaults(
        'default-callbacks-resume-user',
        ({ user, requestContext }) => ({
          onFinish: () => {
            fired.push(`onFinish:${user?.id ?? 'anon'}:${requestContext.get('tenant')}`);
          },
        }),
      );
      (durableAgent as any).__setMastra({
        getStorage: () => ({
          getStore: async () => ({
            loadWorkflowSnapshot: vi.fn().mockResolvedValue({
              value: {},
              context: {},
              status: 'suspended',
              suspendedPaths: { 'agentic-loop': ['agentic-loop'] },
              requestContext: {
                tenant: 'acme',
                [MASTRA_NORMALIZED_USER_KEY]: { id: 'alice', role: 'admin' },
                mastra__user: { sub: 'alice' },
                mastra__userRoles: ['admin'],
                mastra__userPermissions: ['admin:*'],
              },
            }),
          }),
        }),
      });
      const sendSpy = stubInngestSend();
      const runId = 'default-callbacks-resume-user-run';

      const result = await durableAgent.resume(runId, { approved: true });
      try {
        await vi.waitFor(() => expect(sendSpy).toHaveBeenCalled());
        await publishStepAndFinish(durableAgent, runId);
        await vi.waitFor(() => expect(fired).toEqual(['onFinish:anon:acme']));
        const resumeEvent = sendSpy.mock.calls.map(([event]) => event as any).find(event => event.data?.resume);
        // No user, roles or permissions from the starting run. The other keys are the framework's
        // segment-span carrier (#30812), null because this resume opened no spans, and the
        // segment identity that keeps steps from reusing another caller's live context.
        expect(resumeEvent.data.requestContext).toEqual({
          tenant: 'acme',
          mastra__durableSegments: { [runId]: null },
          [DURABLE_CONTEXT_SEGMENT_KEY]: expect.any(String),
        });
      } finally {
        result.cleanup();
        sendSpy.mockRestore();
      }
    });

    it('resolves resume() defaultOptions against the snapshot once it is persisted', async () => {
      const fired: string[] = [];
      const durableAgent = makeAgentWithDynamicDefaults(
        'default-callbacks-resume-late-snapshot',
        ({ requestContext }) => ({
          onFinish: () => {
            fired.push(`onFinish:${requestContext.get('tenant')}`);
          },
        }),
      );
      // The suspension reaches the caller before the suspended snapshot is persisted.
      const loadWorkflowSnapshot = vi
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValue({
          value: {},
          context: {},
          status: 'suspended',
          suspendedPaths: { 'agentic-loop': ['agentic-loop'] },
          requestContext: { tenant: 'acme' },
        });
      (durableAgent as any).__setMastra({
        getStorage: () => ({ getStore: async () => ({ loadWorkflowSnapshot }) }),
      });
      const sendSpy = stubInngestSend();
      const runId = 'default-callbacks-resume-late-snapshot-run';

      const result = await durableAgent.resume(runId, { approved: true });
      try {
        await vi.waitFor(() => expect(sendSpy).toHaveBeenCalled());
        await publishStepAndFinish(durableAgent, runId);
        await vi.waitFor(() => expect(fired).toEqual(['onFinish:acme']));
        const loopReads = loadWorkflowSnapshot.mock.calls.filter(
          ([args]) => args.workflowName === InngestDurableStepIds.AGENTIC_LOOP,
        );
        expect(loopReads).toHaveLength(2);
      } finally {
        result.cleanup();
        sendSpy.mockRestore();
      }
    });

    it('calls the onError the Agent defaultOptions give a cold resume when its deadline passes before a worker runs it', async () => {
      const reported: unknown[] = [];
      const durableAgent = makeAgentWithDynamicDefaults('default-callbacks-resume-deadline', ({ requestContext }) => ({
        onError: () => void reported.push(requestContext.get('caller')),
      }));
      (durableAgent as any).__setMastra({
        getStorage: () => ({
          getStore: async () => ({
            loadWorkflowSnapshot: vi.fn().mockResolvedValue({
              value: {},
              // The run took onError from defaultOptions, so the resume's reader leaves it to the run.
              context: {
                input: {
                  options: { optionSources: { onError: 'defaults' }, modelSettings: { timeout: { totalMs: 50 } } },
                },
              },
              status: 'suspended',
              suspendedPaths: { 'agentic-loop': ['agentic-loop'] },
              requestContext: { caller: 'starter' },
            }),
            deleteWorkflowRunById: vi.fn(),
          }),
        }),
      });
      const sendSpy = stubInngestSend();
      const runId = 'default-callbacks-resume-deadline-run';
      expect(globalRunRegistry.get(runId)).toBeUndefined();

      const result = await durableAgent.resume(
        runId,
        { approved: true },
        { requestContext: new RequestContext([['caller', 'resumer']]) },
      );
      try {
        await vi.waitFor(() => expect(reported).toHaveLength(1));
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(reported).toEqual(['resumer']);
      } finally {
        result.cleanup();
        sendSpy.mockRestore();
      }
    });
  });

  it('continues the existing thread run when resume() finds a live continuation', async () => {
    const durableAgent = makeIsolatedAgent('resume-thread-continuation');
    setSuspendedSnapshot(durableAgent);
    const sendSpy = stubInngestSend();
    const continueSpy = vi.spyOn(agentThreadStreamRuntime, 'continueRun').mockReturnValue(true);
    const registerSpy = vi.spyOn(agentThreadStreamRuntime, 'registerRun').mockResolvedValue(undefined);
    const runId = 'resume-thread-continuation-run';

    const result = await durableAgent.resume(runId, { approved: true }, {
      threadId: 'thread-1',
      resourceId: 'user-1',
      memory: { options: { lastMessages: 5 } },
    } as any);
    try {
      expect(continueSpy).toHaveBeenCalledWith(
        durableAgent,
        result.output,
        expect.objectContaining({
          runId,
          threadId: 'thread-1',
          resourceId: 'user-1',
          memory: { thread: 'thread-1', resource: 'user-1', options: { lastMessages: 5 } },
        }),
        durableAgent.agent.getPubSub(),
      );
      expect(registerSpy).not.toHaveBeenCalled();
    } finally {
      result.cleanup();
      registerSpy.mockRestore();
      continueSpy.mockRestore();
      sendSpy.mockRestore();
    }
  });

  it('leaves resume memory unset when no thread target is provided', async () => {
    const durableAgent = makeIsolatedAgent('resume-without-thread-target');
    setSuspendedSnapshot(durableAgent);
    const sendSpy = stubInngestSend();
    const continueSpy = vi.spyOn(agentThreadStreamRuntime, 'continueRun').mockReturnValue(true);
    const runId = 'resume-without-thread-target-run';

    const result = await durableAgent.resume(runId, { approved: true });
    try {
      expect(continueSpy).toHaveBeenCalledWith(
        durableAgent,
        result.output,
        expect.not.objectContaining({ memory: expect.anything() }),
        durableAgent.agent.getPubSub(),
      );
    } finally {
      result.cleanup();
      continueSpy.mockRestore();
      sendSpy.mockRestore();
    }
  });

  it('an external abortSignal asks the worker to abort a resumed run', async () => {
    const durableAgent = makeIsolatedAgent('resume-external-abort');
    setSuspendedSnapshot(durableAgent);
    const sendSpy = stubInngestSend();
    const publish = vi.spyOn(durableAgent.pubsub, 'publish').mockResolvedValue(undefined as any);
    const runId = 'resume-external-abort-run';
    const abortRequests = () =>
      publish.mock.calls.filter(
        ([topic, event]: any[]) =>
          topic === AGENT_CONTROL_TOPIC(runId) && event?.type === AgentControlEventTypes.ABORT_REQUEST,
      );
    const external = new AbortController();

    const result = await durableAgent.resume(runId, { approved: true }, { abortSignal: external.signal });
    try {
      expect(abortRequests()).toHaveLength(0);
      external.abort(new Error('external-cancel'));
      expect(globalRunRegistry.get(runId)?.abortSignal?.aborted).toBe(true);
      await vi.waitFor(() => expect(abortRequests()).toHaveLength(1));
    } finally {
      result.cleanup();
      publish.mockRestore();
      sendSpy.mockRestore();
    }
  });

  it("cleanup() on a stale stream() handle leaves the resumed run's registry entry alone", async () => {
    const durableAgent = makeIsolatedAgent('stale-stream-cleanup');
    const sendSpy = stubInngestSend();
    const runId = 'stale-stream-cleanup-run';
    const finished: string[] = [];

    const streamed = await durableAgent.stream([{ role: 'user', content: 'hi' }], { runId });
    // The run parks on an approval; the caller approves it, which starts a new segment.
    setSuspendedSnapshot(durableAgent);
    const resumed = await durableAgent.resume(
      runId,
      { approved: true },
      {
        onFinish: () => {
          finished.push('resumed');
        },
      },
    );
    try {
      const resumedEntry = globalRunRegistry.get(runId);
      expect(resumedEntry?.abortController).toBeDefined();

      streamed.cleanup();
      expect(globalRunRegistry.get(runId)).toBe(resumedEntry);

      await publishStreamEvent(durableAgent, runId, {
        type: AgentStreamEventTypes.FINISH,
        data: { output: { text: 'Done.', steps: [] }, stepResult: { reason: 'stop' } },
      });
      await vi.waitFor(() => expect(finished).toEqual(['resumed']));
      expect(globalRunRegistry.get(runId)).toBeUndefined();
    } finally {
      resumed.cleanup();
      sendSpy.mockRestore();
    }
  });

  it("cleanup() on an earlier resume() handle leaves the next resume's registry entry alone", async () => {
    const durableAgent = makeIsolatedAgent('stale-resume-cleanup');
    setSuspendedSnapshot(durableAgent);
    const sendSpy = stubInngestSend();
    const runId = 'stale-resume-cleanup-run';
    const finished: string[] = [];

    // The run parks, is approved, parks again on a second approval, and is approved again.
    const firstResume = await durableAgent.resume(runId, { approved: true });
    const secondResume = await durableAgent.resume(
      runId,
      { approved: true },
      {
        onFinish: () => {
          finished.push('second');
        },
      },
    );
    try {
      const secondEntry = globalRunRegistry.get(runId);
      expect(secondEntry?.abortController).toBeDefined();

      firstResume.cleanup();
      expect(globalRunRegistry.get(runId)).toBe(secondEntry);

      await publishStreamEvent(durableAgent, runId, {
        type: AgentStreamEventTypes.FINISH,
        data: { output: { text: 'Done.', steps: [] }, stepResult: { reason: 'stop' } },
      });
      await vi.waitFor(() => expect(finished).toEqual(['second']));
      expect(globalRunRegistry.get(runId)).toBeUndefined();
    } finally {
      firstResume.cleanup();
      secondResume.cleanup();
      sendSpy.mockRestore();
    }
  });

  it.each([
    { closeOnSuspend: false, continuation: 'across-suspension' },
    { closeOnSuspend: true, continuation: undefined },
  ])(
    'registers a replacement thread run when resume() cannot continue and closeOnSuspend=$closeOnSuspend',
    async ({ closeOnSuspend, continuation }) => {
      const durableAgent = makeIsolatedAgent(`resume-thread-replacement-${closeOnSuspend}`);
      setSuspendedSnapshot(durableAgent);
      const sendSpy = stubInngestSend();
      const continueSpy = vi.spyOn(agentThreadStreamRuntime, 'continueRun').mockReturnValue(false);
      const registerSpy = vi.spyOn(agentThreadStreamRuntime, 'registerRun').mockResolvedValue(undefined);
      const runId = `resume-thread-replacement-${closeOnSuspend}-run`;

      const result = await durableAgent.resume(
        runId,
        { approved: true },
        {
          closeOnSuspend,
          threadId: 'thread-1',
          resourceId: 'user-1',
        },
      );
      try {
        expect(registerSpy).toHaveBeenCalledWith(
          durableAgent,
          result.output,
          expect.objectContaining({
            runId,
            closeOnSuspend,
            memory: { thread: 'thread-1', resource: 'user-1' },
          }),
          durableAgent.agent.getPubSub(),
          expect.objectContaining({ continuation, stepOwner: expect.any(Function) }),
        );
      } finally {
        result.cleanup();
        registerSpy.mockRestore();
        continueSpy.mockRestore();
        sendSpy.mockRestore();
      }
    },
  );

  it.each([false, true])(
    'publishes resumed completion once when events beat the dispatch acknowledgement and closeOnSuspend=%s',
    async closeOnSuspend => {
      const durableAgent = makeIsolatedAgent(`resume-thread-dispatch-race-${closeOnSuspend}`);
      const threadPubsub = new EventEmitterPubSub();
      const publishSpy = vi.spyOn(threadPubsub, 'publish');
      durableAgent.agent.__setPubSub(threadPubsub);
      setSuspendedSnapshot(durableAgent);
      const runId = `resume-thread-dispatch-race-${closeOnSuspend}-run`;
      const threadId = 'thread-1';
      const resourceId = 'user-1';
      let resolveEventsPublished!: () => void;
      const eventsPublished = new Promise<void>(resolve => {
        resolveEventsPublished = resolve;
      });
      const sendSpy = vi.spyOn(inngest as any, 'send').mockImplementation(async () => {
        await publishStreamEvent(durableAgent, runId, {
          type: AgentStreamEventTypes.CHUNK,
          data: { type: 'text-delta', payload: { id: 'resumed-text', text: 'Done.' } },
        });
        await publishStreamEvent(durableAgent, runId, {
          type: AgentStreamEventTypes.FINISH,
          data: { output: { text: 'Done.', steps: [] }, stepResult: { reason: 'stop' } },
        });
        resolveEventsPublished();
        await new Promise(resolve => setTimeout(resolve, 0));
      });

      const initial = createDurableAgentStream({
        pubsub: durableAgent.pubsub,
        runId,
        messageId: 'initial-message',
        model: { modelId: 'mock', provider: 'mock', version: 'v3' },
        closeOnSuspend,
      });
      await initial.ready;
      let releaseCompletion!: () => void;
      const completionGate = new Promise<void>(resolve => {
        releaseCompletion = resolve;
      });
      const waitUntilFinished = initial.output._waitUntilFinished.bind(initial.output);
      const completionSpy = closeOnSuspend
        ? undefined
        : vi.spyOn(initial.output, '_waitUntilFinished').mockImplementation(async () => {
            await waitUntilFinished();
            await completionGate;
          });
      await agentThreadStreamRuntime.registerRun(
        durableAgent,
        initial.output,
        { memory: { thread: threadId, resource: resourceId }, closeOnSuspend },
        durableAgent.agent.getPubSub(),
        closeOnSuspend ? undefined : { continuation: 'across-suspension' },
      );
      const subscription = await agentThreadStreamRuntime.subscribeToThread(
        durableAgent,
        { threadId, resourceId },
        durableAgent.agent.getPubSub(),
      );
      const parts: any[] = [];
      const reading = (async () => {
        for await (const part of subscription.stream) parts.push(part);
      })();
      let resumed: Awaited<ReturnType<typeof durableAgent.resume>> | undefined;

      try {
        await publishStreamEvent(durableAgent, runId, {
          type: AgentStreamEventTypes.CHUNK,
          data: {
            type: 'tool-call-approval',
            runId,
            from: 'AGENT',
            payload: { toolCallId: 'call-1', toolName: 'read_page', args: {} },
          },
        });
        await publishStreamEvent(durableAgent, runId, {
          type: AgentStreamEventTypes.SUSPENDED,
          data: { suspendedPaths: { 'agentic-loop': ['agentic-loop'] } },
        });
        await vi.waitFor(() => expect(parts.some(part => part.type === 'tool-call-approval')).toBe(true));

        const resumePromise = durableAgent.resume(runId, { approved: true }, { closeOnSuspend, threadId, resourceId });
        await eventsPublished;
        resumed = await resumePromise;
        releaseCompletion();
        await new Promise(resolve => setTimeout(resolve, 50));

        expect(publishSpy.mock.calls.filter(([, event]) => event.type === 'run-registered')).toHaveLength(
          closeOnSuspend ? 2 : 1,
        );
        await vi.waitFor(() => expect(parts.filter(part => part.type === 'finish')).toHaveLength(1));
        expect(parts.filter(part => part.type === 'text-delta').map(part => part.payload.text)).toEqual(['Done.']);
        expect(parts.filter(part => part.type === 'finish')).toHaveLength(1);
      } finally {
        releaseCompletion();
        subscription.unsubscribe();
        await reading;
        initial.cleanup();
        resumed?.cleanup();
        globalRunRegistry.delete(runId);
        completionSpy?.mockRestore();
        sendSpy.mockRestore();
      }
    },
  );

  it('threads widened execution options through prepare() into workflow input', async () => {
    // Slice 1: prove the widened option surface actually flows to
    // prepareForDurableExecution. We use prepare() instead of stream() because
    // it returns workflowInput synchronously without needing to mock the
    // workflow trigger, and prepare() shares the preparation path with
    // stream() / generate().
    const durableAgent = createInngestAgent({ agent: makeAgent('parity-prepare'), inngest });

    const result = await durableAgent.prepare([{ role: 'user', content: 'hi' }], {
      maxSteps: 7,
      disableBackgroundTasks: true,
      actor: { id: 'actor-1', type: 'user' } as any,
      tracingOptions: { metadata: { feature: 'parity' } } as any,
    });

    const opts = result.workflowInput.options;
    expect(opts.maxSteps).toBe(7);
    expect(opts.disableBackgroundTasks).toBe(true);
    expect(opts.actor).toEqual({ id: 'actor-1', type: 'user' });
    expect(opts.tracingOptions).toEqual({ metadata: { feature: 'parity' } });
  });

  it('exposes result.abort and flips the registry abortSignal', async () => {
    // Slice 2: stream() must own an AbortController, expose it via
    // result.abort, and surface its signal on the run-registry entry so the
    // durable LLM step (when co-located) can short-circuit.
    const durableAgent = makeIsolatedAgent('parity-abort');
    const sendSpy = stubInngestSend();

    const result = await durableAgent.stream([{ role: 'user', content: 'hi' }]);
    try {
      expect(typeof result.abort).toBe('function');
      const entry = globalRunRegistry.get(result.runId);
      expect(entry?.abortSignal).toBeInstanceOf(AbortSignal);
      expect(entry?.abortSignal?.aborted).toBe(false);

      result.abort('user-cancelled');

      expect(entry?.abortSignal?.aborted).toBe(true);
    } finally {
      result.cleanup();
      sendSpy.mockRestore();
    }
  });

  it('forwards an external abortSignal onto the internal controller', async () => {
    // External signal must be wired through so either source (caller's
    // signal or result.abort) flips the registry-tracked AbortSignal that
    // workflow steps observe.
    const durableAgent = makeIsolatedAgent('parity-abort-external');
    const sendSpy = stubInngestSend();

    const external = new AbortController();
    const result = await durableAgent.stream([{ role: 'user', content: 'hi' }], {
      abortSignal: external.signal,
    });
    try {
      const entry = globalRunRegistry.get(result.runId);
      expect(entry?.abortSignal?.aborted).toBe(false);

      external.abort(new Error('external-cancel'));

      // The forwarded controller is flipped synchronously by the abort
      // event listener installed in stream().
      expect(entry?.abortSignal?.aborted).toBe(true);
    } finally {
      result.cleanup();
      sendSpy.mockRestore();
    }
  });

  it('tracks the workflow trigger promise on globalRunRegistry.workflowExecution', async () => {
    // generate()/resumeGenerate() rely on awaiting workflowExecution after a
    // suspend to make sure the snapshot has landed before they return. This
    // covers the registration side of that contract.
    const durableAgent = makeIsolatedAgent('parity-workflow-exec');
    const sendSpy = stubInngestSend();

    const result = await durableAgent.stream([{ role: 'user', content: 'hi' }]);
    try {
      // The `ready.then(() => triggerWorkflow(...))` chain attaches the
      // workflowExecution promise on the next microtask after `ready` settles.
      // Poll the registry until the promise lands instead of sleeping a fixed
      // amount of time, so this stays deterministic across machine speeds.
      const deadline = Date.now() + 1_000;
      let entry = globalRunRegistry.get(result.runId);
      while (!entry?.workflowExecution && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 0));
        entry = globalRunRegistry.get(result.runId);
      }
      expect(entry?.workflowExecution).toBeInstanceOf(Promise);
      // The promise should settle once inngest.send resolves (stubbed to
      // undefined). Awaiting it shouldn't throw.
      await expect(entry?.workflowExecution).resolves.toBeUndefined();
      expect(sendSpy).toHaveBeenCalled();
    } finally {
      result.cleanup();
      sendSpy.mockRestore();
    }
  });

  it('forwards requestContext entries into the workflow trigger event', async () => {
    const durableAgent = makeIsolatedAgent('parity-request-context-trigger');
    const sendSpy = stubInngestSend();
    const requestContext = new RequestContext();
    requestContext.set('userId', 'user-1');
    requestContext.set('organizationId', 'org-1');

    const result = await durableAgent.stream([{ role: 'user', content: 'hi' }], {
      requestContext,
    });
    try {
      const deadline = Date.now() + 1_000;
      let entry = globalRunRegistry.get(result.runId);
      while (!entry?.workflowExecution && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 0));
        entry = globalRunRegistry.get(result.runId);
      }
      await expect(entry?.workflowExecution).resolves.toBeUndefined();

      expect(sendSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            requestContext: expect.objectContaining({
              userId: 'user-1',
              organizationId: 'org-1',
            }),
          }),
        }),
      );
    } finally {
      result.cleanup();
      sendSpy.mockRestore();
    }
  });

  it('forwards persisted requestContext entries into the workflow resume event', async () => {
    const durableAgent = makeIsolatedAgent('parity-request-context-resume');
    const sendSpy = stubInngestSend();
    const runId = 'request-context-resume-run';
    const loadWorkflowSnapshot = vi.fn().mockResolvedValue({
      value: { retainedState: true },
      context: {},
      status: 'suspended',
      suspendedPaths: { 'agentic-loop': ['agentic-loop'] },
      requestContext: {
        userId: 'user-1',
        organizationId: 'org-1',
      },
      tracingContext: {
        traceId: 'trace-1',
        spanId: 'span-1',
      },
    });
    const mastra = {
      getStorage: () => ({
        getStore: async () => ({ loadWorkflowSnapshot }),
      }),
    };
    (durableAgent as any).__setMastra(mastra);

    const requestContext = new RequestContext();
    requestContext.set('organizationId', 'org-2');
    requestContext.set('requestId', 'request-1');

    const result = await durableAgent.resume(runId, { answer: 'approved' }, { requestContext });
    try {
      const deadline = Date.now() + 1_000;
      let entry = globalRunRegistry.get(runId);
      while (!entry?.workflowExecution && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 0));
        entry = globalRunRegistry.get(runId);
      }
      await expect(entry?.workflowExecution).resolves.toBeUndefined();

      expect(loadWorkflowSnapshot).toHaveBeenCalledWith({
        workflowName: InngestDurableStepIds.AGENTIC_LOOP,
        runId,
      });
      expect(sendSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            requestContext: {
              userId: 'user-1',
              organizationId: 'org-2',
              requestId: 'request-1',
              // The segment-span carrier every resume adds (#30812); no spans opened here.
              mastra__durableSegments: { [runId]: null },
              [DURABLE_CONTEXT_SEGMENT_KEY]: expect.any(String),
            },
            tracingOptions: {
              traceId: 'trace-1',
              parentSpanId: 'span-1',
            },
          }),
        }),
      );
      const sentEvent = sendSpy.mock.calls[0]?.[0];
      expect(sentEvent?.data).not.toHaveProperty('initialState');
      expect(sentEvent?.data).not.toHaveProperty('stepResults');
      expect(sentEvent?.data.resume).not.toHaveProperty('stepResults');
    } finally {
      result.cleanup();
      sendSpy.mockRestore();
    }
  });

  it('resume() fails when its cached history boundary cannot be read', async () => {
    const durableAgent = makeIsolatedAgent('resume-stream-boundary-failure');
    setSuspendedSnapshot(durableAgent);
    const runId = 'resume-stream-boundary-failure-run';
    const historyError = new Error('history unavailable');
    const originalGetHistory = durableAgent.pubsub.getHistory.bind(durableAgent.pubsub);
    const historySpy = vi
      .spyOn(durableAgent.pubsub, 'getHistory')
      .mockRejectedValueOnce(historyError)
      .mockImplementation(originalGetHistory);
    const sendSpy = stubInngestSend();
    let result: Awaited<ReturnType<typeof durableAgent.resume>> | undefined;

    try {
      try {
        result = await durableAgent.resume(runId, { approved: true });
        expect.fail('resume should fail when its stream boundary cannot be read');
      } catch (error) {
        expect(error).toBe(historyError);
      }

      expect(sendSpy).not.toHaveBeenCalled();
      expect(globalRunRegistry.has(runId)).toBe(false);
    } finally {
      result?.cleanup();
      globalRunRegistry.delete(runId);
      historySpy.mockRestore();
      sendSpy.mockRestore();
    }
  });

  it('does not dispatch when suspended tool history is missing, and can resume after it appears', async () => {
    const durableAgent = makeIsolatedAgent('resume-tool-history-retry');
    const runId = 'resume-tool-history-retry-run';
    const outerSnapshot = {
      status: 'suspended',
      suspendedPaths: { [InngestDurableStepIds.AGENTIC_EXECUTION]: ['durable-tool-call'] },
      resumeLabels: { 'purchase-1': { stepId: InngestDurableStepIds.AGENTIC_EXECUTION } },
      context: {
        [InngestDurableStepIds.AGENTIC_EXECUTION]: {
          suspendPayload: { __workflow_meta: { runId: 'nested-tool-history-run' } },
        },
      },
    };
    let nestedSnapshot: any = null;
    const loadWorkflowSnapshot = vi.fn(async ({ workflowName, runId: snapshotRunId }) => {
      if (workflowName === InngestDurableStepIds.AGENTIC_LOOP) return outerSnapshot;
      expect(workflowName).toBe(InngestDurableStepIds.AGENTIC_EXECUTION);
      expect(snapshotRunId).toBe('nested-tool-history-run');
      return nestedSnapshot;
    });
    (durableAgent as any).__setMastra({
      getStorage: () => ({ getStore: async () => ({ loadWorkflowSnapshot }) }),
    });
    const sendSpy = stubInngestSend();
    try {
      vi.useFakeTimers();
      const pending = durableAgent.resume(runId, { approved: true }, { toolCallId: 'purchase-1' });
      const failure = expect(pending).rejects.toThrow(
        'Cannot resume run resume-tool-history-retry-run: the nested iteration snapshot does not contain suspended tool calls purchase-1.',
      );
      await vi.advanceTimersByTimeAsync(10_100);
      await failure;
      expect(sendSpy).not.toHaveBeenCalled();
      expect(globalRunRegistry.has(runId)).toBe(false);

      const pendingUntilIdle = durableAgent.resume(
        runId,
        { approved: true },
        { toolCallId: 'purchase-1', untilIdle: true },
      );
      const untilIdleFailure = expect(pendingUntilIdle).rejects.toThrow(
        'the nested iteration snapshot does not contain suspended tool calls purchase-1.',
      );
      await vi.advanceTimersByTimeAsync(10_100);
      await untilIdleFailure;
      expect(sendSpy).not.toHaveBeenCalled();
      expect(globalRunRegistry.has(runId)).toBe(false);
      vi.useRealTimers();

      nestedSnapshot = {
        status: 'suspended',
        resumeLabels: { 'purchase-1': { stepId: 'durable-tool-call' } },
        context: {
          input: { accumulatedSteps: [{ toolCalls: [{ toolCallId: 'lookup-1', toolName: 'lookup', args: {} }] }] },
        },
      };
      await expect(durableAgent.resume(runId, { approved: true }, { toolCallId: 'purchase-1' })).rejects.toThrow(
        'Cannot resume run resume-tool-history-retry-run: the nested iteration snapshot does not contain completed LLM tool calls.',
      );
      expect(sendSpy).not.toHaveBeenCalled();
      expect(globalRunRegistry.has(runId)).toBe(false);

      nestedSnapshot.context['durable-llm-execution'] = {
        status: 'success',
        output: { toolCalls: [{ toolCallId: 'purchase-1', toolName: 'purchase', args: {} }] },
      };
      const resumed = await durableAgent.resume(runId, { approved: true }, { toolCallId: 'purchase-1' });
      try {
        expect(sendSpy).toHaveBeenCalledTimes(1);
        await publishStreamEvent(durableAgent, runId, {
          type: AgentStreamEventTypes.FINISH,
          data: { output: { text: 'Purchased item A.', steps: [] }, stepResult: { reason: 'stop' } },
        });
        expect((await resumed.output.toolCalls).map(call => call.payload.toolCallId)).toEqual([
          'lookup-1',
          'purchase-1',
        ]);
      } finally {
        resumed.cleanup();
      }
    } finally {
      vi.useRealTimers();
      globalRunRegistry.delete(runId);
      sendSpy.mockRestore();
    }
  });

  it('resume() starts after cached history', async () => {
    const durableAgent = makeIsolatedAgent('resume-stream-boundary');
    setSuspendedSnapshot(durableAgent);
    const runId = 'resume-stream-boundary-run';
    const originalToolCall = {
      type: 'tool-call',
      payload: { toolCallId: 'original-call', toolName: 'save_note', args: { note: 'old' } },
    };
    const originalSuspension = {
      type: 'tool-call-suspended',
      payload: { toolCallId: 'original-call', toolName: 'save_note' },
    };
    await publishStreamEvent(durableAgent, runId, { type: AgentStreamEventTypes.CHUNK, data: originalToolCall });
    await publishStreamEvent(durableAgent, runId, { type: AgentStreamEventTypes.CHUNK, data: originalSuspension });
    await publishStreamEvent(durableAgent, runId, {
      type: AgentStreamEventTypes.SUSPENDED,
      data: { suspendedPaths: { 'agentic-loop': ['agentic-loop'] } },
    });

    const resumedChunks = [
      {
        type: 'tool-result',
        payload: { toolCallId: 'original-call', toolName: 'save_note', result: { saved: true } },
      },
      { type: 'text-start', payload: { id: 'resumed-text' } },
      { type: 'text-delta', payload: { id: 'resumed-text', text: 'Done.' } },
      { type: 'text-end', payload: { id: 'resumed-text' } },
    ];
    const sendSpy = vi.spyOn(inngest as any, 'send').mockImplementation(async () => {
      for (const chunk of resumedChunks) {
        await publishStreamEvent(durableAgent, runId, { type: AgentStreamEventTypes.CHUNK, data: chunk });
      }
      await publishStreamEvent(durableAgent, runId, {
        type: AgentStreamEventTypes.FINISH,
        data: {
          output: { text: 'Done.', steps: [{ toolResults: [resumedChunks[0].payload], toolCalls: [] }] },
          stepResult: { reason: 'stop' },
        },
      });
    });

    const result = await durableAgent.resume(runId, { approved: true });
    try {
      const received = [];
      for await (const chunk of result.fullStream) received.push(chunk);

      expect(received.map(withoutLogIndex)).toEqual([...resumedChunks, expect.objectContaining({ type: 'finish' })]);
      const receivedWithoutIndex = received.map(withoutLogIndex);
      expect(receivedWithoutIndex).not.toContainEqual(originalToolCall);
      expect(receivedWithoutIndex).not.toContainEqual(originalSuspension);
    } finally {
      result.cleanup();
      globalRunRegistry.delete(runId);
      sendSpy.mockRestore();
    }
  });

  it('resumeGenerate() returns the resumed result instead of the cached suspension', async () => {
    const durableAgent = makeIsolatedAgent('resume-generate-boundary');
    setSuspendedSnapshot(durableAgent);
    const runId = 'resume-generate-boundary-run';
    const originalToolCall = {
      type: 'tool-call',
      payload: { toolCallId: 'original-call', toolName: 'save_note', args: { note: 'old' } },
    };
    await publishStreamEvent(durableAgent, runId, { type: AgentStreamEventTypes.CHUNK, data: originalToolCall });
    await publishStreamEvent(durableAgent, runId, {
      type: AgentStreamEventTypes.CHUNK,
      data: {
        type: 'tool-call-suspended',
        payload: { toolCallId: 'original-call', toolName: 'save_note' },
      },
    });
    await publishStreamEvent(durableAgent, runId, {
      type: AgentStreamEventTypes.SUSPENDED,
      data: { suspendedPaths: { 'agentic-loop': ['agentic-loop'] } },
    });

    const resumedToolResult = {
      toolCallId: 'original-call',
      toolName: 'save_note',
      result: { saved: true },
    };
    const sendSpy = vi.spyOn(inngest as any, 'send').mockImplementation(async () => {
      await publishStreamEvent(durableAgent, runId, {
        type: AgentStreamEventTypes.CHUNK,
        data: { type: 'tool-result', payload: resumedToolResult },
      });
      await publishStreamEvent(durableAgent, runId, {
        type: AgentStreamEventTypes.CHUNK,
        data: { type: 'text-start', payload: { id: 'resumed-text' } },
      });
      await publishStreamEvent(durableAgent, runId, {
        type: AgentStreamEventTypes.CHUNK,
        data: { type: 'text-delta', payload: { id: 'resumed-text', text: 'Done.' } },
      });
      await publishStreamEvent(durableAgent, runId, {
        type: AgentStreamEventTypes.CHUNK,
        data: { type: 'text-end', payload: { id: 'resumed-text' } },
      });
      await publishStreamEvent(durableAgent, runId, {
        type: AgentStreamEventTypes.CHUNK,
        data: {
          type: 'step-finish',
          payload: {
            output: {
              steps: [],
              usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
            },
            stepResult: { reason: 'stop', warnings: [] },
            metadata: {},
          },
        },
      });
      await publishStreamEvent(durableAgent, runId, {
        type: AgentStreamEventTypes.FINISH,
        data: {
          output: {
            text: 'Done.',
            steps: [{ toolResults: [resumedToolResult], toolCalls: [] }],
            usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          },
          stepResult: { reason: 'stop' },
        },
      });
    });

    try {
      // Agent signature: resumeGenerate(resumeData, { runId }).
      const result = await durableAgent.resumeGenerate({ approved: true }, { runId });

      expect(result.finishReason).toBe('stop');
      expect(result.text).toBe('Done.');
      expect(result.toolResults.map(withoutLogIndex)).toEqual([{ type: 'tool-result', payload: resumedToolResult }]);
      expect(result.toolCalls).toEqual([]);
    } finally {
      globalRunRegistry.delete(runId);
      sendSpy.mockRestore();
    }
  });

  describe('pre-approval text restore (#27504)', () => {
    // These tests only control storage write ordering, which a model fixture can't
    // reach, so no model is involved: the resumed stream is driven over pubsub.
    const outerSnapshot = {
      value: {},
      context: {},
      status: 'suspended',
      suspendedPaths: { 'agentic-loop': ['agentic-loop'] },
      resumeLabels: { 'approval-call': { stepId: 'agentic-loop' } },
    };
    // The previous iteration's snapshot: written before the approval tool call suspended.
    const staleIteration = {
      context: { 'durable-llm-execution': { status: 'running' } },
      resumeLabels: {},
    };
    const suspendedIteration = {
      context: {
        input: { accumulatedSteps: [] },
        'durable-llm-execution': { status: 'success', output: { text: 'Checking. ' } },
      },
      resumeLabels: { 'approval-call': { stepId: 'tool-call' } },
    };

    function setLaggingStore(durableAgent: ReturnType<typeof makeIsolatedAgent>, staleReads: number) {
      let iterationReads = 0;
      const load = vi.fn(async ({ workflowName }: { workflowName: string }) => {
        if (workflowName === InngestDurableStepIds.AGENTIC_LOOP) return outerSnapshot;
        return iterationReads++ < staleReads ? staleIteration : suspendedIteration;
      });
      (durableAgent as any).__setMastra({
        getStorage: () => ({ getStore: async () => ({ loadWorkflowSnapshot: load }) }),
      });
      return load;
    }

    it('restores pre-approval text from the suspended iteration snapshot, not an earlier one', async () => {
      const durableAgent = makeIsolatedAgent('resume-lagging-iteration');
      const load = setLaggingStore(durableAgent, 3);
      const runId = 'resume-lagging-iteration-run';
      const sendSpy = vi.spyOn(inngest as any, 'send').mockImplementation(async () => {
        for (const data of [
          { type: 'text-start', payload: { id: 'resumed-text' } },
          { type: 'text-delta', payload: { id: 'resumed-text', text: 'Done.' } },
          { type: 'text-end', payload: { id: 'resumed-text' } },
          {
            type: 'step-finish',
            payload: {
              output: { steps: [], usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
              stepResult: { reason: 'stop', warnings: [] },
              metadata: {},
            },
          },
        ]) {
          await publishStreamEvent(durableAgent, runId, { type: AgentStreamEventTypes.CHUNK, data });
        }
        await publishStreamEvent(durableAgent, runId, {
          type: AgentStreamEventTypes.FINISH,
          data: {
            output: { text: 'Done.', steps: [], usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
            stepResult: { reason: 'stop' },
          },
        });
      });

      try {
        const result = await durableAgent.resumeGenerate({ approved: true }, {
          runId,
          toolCallId: 'approval-call',
        } as any);
        expect(result.text).toBe('Checking. Done.');
        const iterationReads = load.mock.calls.filter(
          ([args]) => args.workflowName === InngestDurableStepIds.AGENTIC_EXECUTION,
        );
        expect(iterationReads).toHaveLength(4);
      } finally {
        globalRunRegistry.delete(runId);
        sendSpy.mockRestore();
      }
    });
  });

  it('forwards the per-call actor signal into the workflow trigger event', async () => {
    // `actor` reaches FGA checks and tool execution by riding on the event
    // payload the execution engine reads. The durable-agent wrapper used to
    // accept the option and drop it, unlike InngestRun's start path.
    const durableAgent = makeIsolatedAgent('parity-actor-trigger');
    const sendSpy = stubInngestSend();
    const actor = { actorKind: 'system', sourceWorkflow: 'nightly-workflow' };

    const result = await durableAgent.stream([{ role: 'user', content: 'hi' }], { actor: actor as any });
    try {
      const deadline = Date.now() + 1_000;
      let entry = globalRunRegistry.get(result.runId);
      while (!entry?.workflowExecution && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 0));
        entry = globalRunRegistry.get(result.runId);
      }
      await expect(entry?.workflowExecution).resolves.toBeUndefined();

      expect(sendSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ actor }),
        }),
      );
    } finally {
      result.cleanup();
      sendSpy.mockRestore();
    }
  });

  it('forwards a re-supplied actor on resume and never reads one from the snapshot', async () => {
    // Matches InngestRun._resumeAndSendEvent: `actor` is a per-call trust
    // signal, so it comes from the caller every time and a value sitting in
    // the persisted snapshot must not leak into the event.
    const durableAgent = makeIsolatedAgent('parity-actor-resume');
    const sendSpy = stubInngestSend();
    const runId = 'actor-resume-run';
    const loadWorkflowSnapshot = vi.fn().mockResolvedValue({
      value: {},
      context: {},
      status: 'suspended',
      suspendedPaths: { 'agentic-loop': ['agentic-loop'] },
      // A stale actor persisted in storage must be ignored.
      actor: { actorKind: 'system', sourceWorkflow: 'stale-workflow' },
    });
    (durableAgent as any).__setMastra({
      getStorage: () => ({ getStore: async () => ({ loadWorkflowSnapshot }) }),
    });

    const actor = { actorKind: 'system', sourceWorkflow: 'fresh-workflow' };
    const result = await durableAgent.resume(runId, { answer: 'approved' }, { actor: actor as any });
    try {
      const deadline = Date.now() + 1_000;
      let entry = globalRunRegistry.get(runId);
      while (!entry?.workflowExecution && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 0));
        entry = globalRunRegistry.get(runId);
      }
      await expect(entry?.workflowExecution).resolves.toBeUndefined();

      const sentEvent = sendSpy.mock.calls[0]?.[0] as any;
      expect(sentEvent?.data.actor).toEqual(actor);
    } finally {
      result.cleanup();
      sendSpy.mockRestore();
    }
  });

  // The agentic loop suspends each tool call under `resumeLabels[toolCallId]`.
  // These cover resume() honouring that label instead of guessing a target from
  // the run's suspended paths, which is ambiguous once two tools are parked.
  describe('resume targeting by toolCallId', () => {
    function makeAgentWithSnapshot(id: string, snapshot: any) {
      const durableAgent = makeIsolatedAgent(id);
      const loadWorkflowSnapshot = vi.fn(async ({ workflowName }) =>
        workflowName === InngestDurableStepIds.AGENTIC_EXECUTION
          ? {
              resumeLabels: snapshot.resumeLabels,
              context: {
                input: { accumulatedSteps: [] },
                'durable-llm-execution': { status: 'success', output: { toolCalls: [] } },
              },
            }
          : snapshot,
      );
      (durableAgent as any).__setMastra({
        getStorage: () => ({ getStore: async () => ({ loadWorkflowSnapshot }) }),
      });
      return durableAgent;
    }

    // A tool call suspends inside the nested tool-execution workflow, so the outer
    // agentic-loop step records the leaf under `__workflow_meta.path`.
    const nestedSuspension = {
      status: 'suspended',
      suspendPayload: { __workflow_meta: { runId: 'nested-run', path: ['ask-human'] } },
    };

    const twoSuspendedSteps = {
      value: {},
      context: {
        'agentic-loop': nestedSuspension,
        'other-step': { status: 'suspended', suspendPayload: {} },
      },
      status: 'suspended',
      suspendedPaths: { 'agentic-loop': [0], 'other-step': [1] },
      resumeLabels: {
        'tool-call-a': { stepId: 'agentic-loop' },
        'tool-call-b': { stepId: 'other-step' },
      },
    };

    it('targets the step the named tool call is parked on, down to the nested leaf', async () => {
      const durableAgent = makeAgentWithSnapshot('resume-by-tool-call-id', twoSuspendedSteps);
      const sendSpy = stubInngestSend();
      const runId = 'resume-by-tool-call-id-run';

      const result = await durableAgent.resume(runId, { answer: 'yes' }, { toolCallId: 'tool-call-a' });
      try {
        expect(sendSpy).toHaveBeenCalledTimes(1);
        const sentEvent = sendSpy.mock.calls[0]?.[0];
        // Without the nested leaf appended the engine only knows the outer step and has
        // to guess which suspension inside it to resume.
        expect(sentEvent?.data.resume.steps).toEqual(['agentic-loop', 'ask-human']);
        expect(sentEvent?.data.resume.resumePath).toEqual([0]);
        expect(sentEvent?.data.resume.resumePayload).toEqual({ answer: 'yes' });
      } finally {
        result.cleanup();
        sendSpy.mockRestore();
      }
    });

    it('rejects an unknown toolCallId instead of resuming the wrong leaf', async () => {
      // An unknown id waits for the snapshot window (the label may still be landing,
      // #25158) before rejecting.
      vi.useFakeTimers();
      const durableAgent = makeAgentWithSnapshot('resume-unknown-tool-call-id', twoSuspendedSteps);
      const sendSpy = stubInngestSend();

      try {
        const assertion = expect(
          durableAgent.resume('resume-unknown-run', { answer: 'yes' }, { toolCallId: 'tool-call-z' }),
        ).rejects.toThrow(/no suspended tool call with id "tool-call-z"/);
        await vi.advanceTimersByTimeAsync(11_000);
        await assertion;
        expect(sendSpy).not.toHaveBeenCalled();
        expect(globalRunRegistry.get('resume-unknown-run')).toBeUndefined();
      } finally {
        vi.useRealTimers();
        sendSpy.mockRestore();
      }
    });

    it("leaves the parked run's tools untouched when the resume rejects on missing suspended history", async () => {
      // The warm-resume tool rebuild binds tools to this caller's request context.
      // A resume that rejects must not leave them on the parked run (#25960).
      vi.useFakeTimers();
      const durableAgent = makeIsolatedAgent('resume-rejects-before-rebuild');
      (durableAgent as any).__setMastra({
        getStorage: () => ({
          getStore: async () => ({
            loadWorkflowSnapshot: vi.fn(async ({ workflowName }) =>
              workflowName === InngestDurableStepIds.AGENTIC_EXECUTION
                ? null
                : {
                    value: {},
                    context: { 'agentic-loop': nestedSuspension },
                    status: 'suspended',
                    suspendedPaths: { 'agentic-loop': [0] },
                    resumeLabels: { 'tool-call-a': { stepId: 'agentic-loop' } },
                  },
            ),
          }),
        }),
      });
      const runId = 'resume-rejects-before-rebuild-run';
      const tools = { lookup: { id: 'lookup' } };
      globalRunRegistry.set(runId, { tools, model: undefined } as any);
      const sendSpy = stubInngestSend();

      try {
        const assertion = expect(
          durableAgent.resume(runId, { answer: 'yes' }, { requestContext: new RequestContext([['caller', 'second']]) }),
        ).rejects.toThrow(/does not contain suspended tool calls tool-call-a/);
        await vi.advanceTimersByTimeAsync(11_000);
        await assertion;
        expect(sendSpy).not.toHaveBeenCalled();
        const entry = globalRunRegistry.get(runId) as any;
        expect(entry.tools).toBe(tools);
      } finally {
        vi.useRealTimers();
        globalRunRegistry.delete(runId);
        sendSpy.mockRestore();
      }
    });

    it('waits for a named tool call label that lands after the previous suspended snapshot (#25158)', async () => {
      const staleSnapshot = {
        value: {},
        context: {},
        status: 'suspended',
        suspendedPaths: { 'agentic-loop': [0] },
        resumeLabels: { 'tool-call-a': { stepId: 'agentic-loop' } },
      };
      const freshSnapshot = { ...staleSnapshot, resumeLabels: { 'tool-call-b': { stepId: 'agentic-loop' } } };
      const durableAgent = makeIsolatedAgent('resume-label-lands-late');
      const loadSpy = vi.fn(async ({ workflowName }) =>
        workflowName === InngestDurableStepIds.AGENTIC_EXECUTION
          ? {
              resumeLabels: freshSnapshot.resumeLabels,
              context: {
                input: { accumulatedSteps: [] },
                'durable-llm-execution': { status: 'success', output: { toolCalls: [] } },
              },
            }
          : loadSpy.mock.calls.filter(([args]) => args.workflowName === InngestDurableStepIds.AGENTIC_LOOP).length === 1
            ? staleSnapshot
            : freshSnapshot,
      );
      (durableAgent as any).__setMastra({
        getStorage: () => ({ getStore: async () => ({ loadWorkflowSnapshot: loadSpy }) }),
      });
      const sendSpy = stubInngestSend();
      const runId = 'resume-label-lands-late-run';

      const result = await durableAgent.resume(runId, { answer: 'yes' }, { toolCallId: 'tool-call-b' });
      try {
        expect(loadSpy.mock.calls.length).toBeGreaterThan(1);
        expect(sendSpy).toHaveBeenCalledTimes(1);
        expect(sendSpy.mock.calls[0]?.[0]?.data.resume.steps).toEqual(['agentic-loop']);
      } finally {
        result.cleanup();
        sendSpy.mockRestore();
      }
    });

    describe('a same-process resume', () => {
      // Tools are built per caller: `approve` for everyone, `<who>_only` for that caller alone.
      function makeCallerToolsAgent(id: string) {
        const callerAgent = new Agent({
          id,
          name: id,
          instructions: 'Test',
          model: createMockModel() as any,
          tools: ({ requestContext }) => {
            const who = (requestContext.get('who') as string | undefined) ?? 'anonymous';
            if (who === 'unbuildable') throw new Error('tools unavailable');
            const tool = (name: string) =>
              createTool({
                id: name,
                description: `built for ${who}`,
                inputSchema: z.object({}),
                requireApproval: true,
                execute: async () => ({ who }),
              });
            return { approve: tool('approve'), [`${who}_only`]: tool(`${who}_only`) };
          },
        });
        const durableAgent = createInngestAgent({ agent: callerAgent, inngest });
        (durableAgent.pubsub as any).inner = new EventEmitterPubSub();
        const loadWorkflowSnapshot = vi.fn(async ({ workflowName }) =>
          workflowName === InngestDurableStepIds.AGENTIC_EXECUTION
            ? {
                resumeLabels: twoSuspendedSteps.resumeLabels,
                context: {
                  input: { accumulatedSteps: [] },
                  'durable-llm-execution': { status: 'success', output: { toolCalls: [] } },
                },
              }
            : twoSuspendedSteps,
        );
        (durableAgent as any).__setMastra({
          getStorage: () => ({ getStore: async () => ({ loadWorkflowSnapshot }) }),
        });
        return durableAgent;
      }

      // The run parked holding the starting caller's tools, as `stream()` leaves them.
      function parkStartingCallerTools(runId: string) {
        const startingTools = {
          approve: { id: 'approve', description: 'built for alice' },
          alice_only: { id: 'alice_only', description: 'built for alice' },
        };
        globalRunRegistry.set(runId, {
          tools: startingTools,
          baseTools: startingTools,
          toolsSegment: 'segment-1',
          model: undefined,
        } as any);
        return startingTools;
      }

      const describeTools = (tools: Record<string, any> | undefined) =>
        Object.fromEntries(Object.entries(tools ?? {}).map(([name, tool]) => [name, tool.description]));

      it("rebuilds the paused step's tools for the resuming caller and drops the starting caller's", async () => {
        const durableAgent = makeCallerToolsAgent('resume-rebuilds-for-caller');
        const runId = 'resume-rebuilds-for-caller-run';
        parkStartingCallerTools(runId);
        const sendSpy = stubInngestSend();

        const result = await durableAgent.resume(
          runId,
          { approved: true },
          { toolCallId: 'tool-call-a', requestContext: new RequestContext([['who', 'bob']]) },
        );
        try {
          const entry = globalRunRegistry.get(runId) as any;
          expect(describeTools(entry.tools)).toEqual({ approve: 'built for bob' });
          expect(describeTools(entry.baseTools)).toEqual({ approve: 'built for bob', bob_only: 'built for bob' });
          // This process's later steps adopt these tools instead of rebuilding them.
          expect(entry.toolsSegment).toBeUndefined();
        } finally {
          result.cleanup();
          globalRunRegistry.delete(runId);
          sendSpy.mockRestore();
        }
      });

      it('rebuilds the tools when the resume passes no request context', async () => {
        const durableAgent = makeCallerToolsAgent('resume-rebuilds-without-context');
        const runId = 'resume-rebuilds-without-context-run';
        parkStartingCallerTools(runId);
        const sendSpy = stubInngestSend();

        const result = await durableAgent.resume(runId, { approved: true }, { toolCallId: 'tool-call-a' });
        try {
          const entry = globalRunRegistry.get(runId) as any;
          expect(describeTools(entry.tools)).toEqual({ approve: 'built for anonymous' });
        } finally {
          result.cleanup();
          globalRunRegistry.delete(runId);
          sendSpy.mockRestore();
        }
      });

      it('rejects the resume and leaves the run parked when the tools cannot be built', async () => {
        const durableAgent = makeCallerToolsAgent('resume-tools-unbuildable');
        const runId = 'resume-tools-unbuildable-run';
        const startingTools = parkStartingCallerTools(runId);
        const sendSpy = stubInngestSend();

        try {
          await expect(
            durableAgent.resume(
              runId,
              { approved: true },
              { toolCallId: 'tool-call-a', requestContext: new RequestContext([['who', 'unbuildable']]) },
            ),
          ).rejects.toThrow(/tools unavailable/);
          expect(sendSpy).not.toHaveBeenCalled();
          expect((globalRunRegistry.get(runId) as any).tools).toBe(startingTools);
        } finally {
          globalRunRegistry.delete(runId);
          sendSpy.mockRestore();
        }
      });
    });

    it('rejects an ambiguous resume when multiple tool calls are suspended', async () => {
      const durableAgent = makeAgentWithSnapshot('resume-ambiguous', twoSuspendedSteps);
      const sendSpy = stubInngestSend();

      await expect(durableAgent.resume('resume-ambiguous-run', { answer: 'yes' })).rejects.toThrow(
        /more than one suspension is parked/,
      );
      expect(sendSpy).not.toHaveBeenCalled();

      sendSpy.mockRestore();
    });

    it('still infers the single suspended step when no toolCallId is given', async () => {
      const durableAgent = makeAgentWithSnapshot('resume-single-inferred', {
        value: {},
        context: {},
        status: 'suspended',
        suspendedPaths: { 'agentic-loop': [0] },
        resumeLabels: { 'tool-call-a': { stepId: 'agentic-loop' } },
      });
      const sendSpy = stubInngestSend();
      const runId = 'resume-single-inferred-run';

      const result = await durableAgent.resume(runId, { answer: 'yes' });
      try {
        const sentEvent = sendSpy.mock.calls[0]?.[0];
        expect(sentEvent?.data.resume.steps).toEqual(['agentic-loop']);
      } finally {
        result.cleanup();
        sendSpy.mockRestore();
      }
    });

    it('rejects a resume that adds scopes without closing the parked run stream', async () => {
      const durableAgent = makeAgentWithSnapshot('resume-scope-conflict', {
        value: {},
        context: { 'agentic-loop': nestedSuspension },
        status: 'suspended',
        suspendedPaths: { 'agentic-loop': [0] },
        resumeLabels: {},
        requestContext: { mastra__scopes: ['org:a'] },
      });
      const sendSpy = stubInngestSend();
      const publishSpy = vi.spyOn(durableAgent.pubsub, 'publish');
      const runId = 'resume-scope-conflict-run';

      try {
        await expect(
          durableAgent.resume(
            runId,
            { approved: true },
            { requestContext: new RequestContext([['mastra__scopes', ['org:b']]]) },
          ),
        ).rejects.toMatchObject({ id: 'AGENT_SCOPES_CONFLICT' });
        expect(sendSpy).not.toHaveBeenCalled();
        const errorEvents = publishSpy.mock.calls.filter(([, event]: any[]) => event?.type === 'error');
        expect(errorEvents).toEqual([]);
        expect(globalRunRegistry.get(runId)).toBeUndefined();
      } finally {
        publishSpy.mockRestore();
        sendSpy.mockRestore();
      }
    });

    it('rejects resume() when dispatching the resume event fails', async () => {
      // Dispatch used to be fire-and-forget: resume() resolved while the run
      // stayed parked, and the failure only ever showed up as a stream error.
      const durableAgent = makeAgentWithSnapshot('resume-dispatch-failure', {
        value: {},
        context: {},
        status: 'suspended',
        suspendedPaths: { 'agentic-loop': [0] },
        resumeLabels: {},
      });
      const runId = 'resume-dispatch-failure-run';
      const sendSpy = vi.spyOn(inngest as any, 'send').mockRejectedValue(new Error('inngest unavailable'));
      const continueSpy = vi.spyOn(agentThreadStreamRuntime, 'continueRun');
      const registerSpy = vi.spyOn(agentThreadStreamRuntime, 'registerRun');

      try {
        await expect(durableAgent.resume(runId, { answer: 'yes' })).rejects.toThrow('inngest unavailable');
        // A run that was never resumed must not hold on to its registry entry,
        // otherwise a retry of the same runId is blocked.
        expect(globalRunRegistry.get(runId)).toBeUndefined();
        expect(continueSpy).not.toHaveBeenCalled();
        expect(registerSpy).not.toHaveBeenCalled();
      } finally {
        registerSpy.mockRestore();
        continueSpy.mockRestore();
        sendSpy.mockRestore();
      }
    });

    it('rejects resume() instead of starting a fresh run when the run never becomes suspended', async () => {
      // #24749: a missing suspended snapshot used to dispatch a start event whose input
      // was the resume payload, crashing the loop with "reading 'threadId'".
      vi.useFakeTimers();
      const durableAgent = makeAgentWithSnapshot('resume-not-suspended', { value: {}, context: {}, status: 'running' });
      const sendSpy = stubInngestSend();
      const runId = 'resume-not-suspended-run';

      try {
        const pending = durableAgent.resume(runId, { answer: 'yes' });
        const assertion = expect(pending).rejects.toThrow(
          `Cannot resume run ${runId}: it is not suspended (status: running).`,
        );
        await vi.advanceTimersByTimeAsync(11_000);
        await assertion;
        expect(sendSpy).not.toHaveBeenCalled();
        expect(globalRunRegistry.get(runId)).toBeUndefined();
      } finally {
        vi.useRealTimers();
        sendSpy.mockRestore();
      }
    });

    it('rejects resume() on a finished run without re-running the suspended tool', async () => {
      // #24796: finished runs used to keep their stale suspended snapshot, so a
      // second resume re-executed the (previously declined) tool.
      vi.useFakeTimers();
      const durableAgent = makeAgentWithSnapshot('resume-finished', {
        value: {},
        context: {},
        status: 'success',
        suspendedPaths: { 'agentic-loop': [0] },
        resumeLabels: {},
      });
      const sendSpy = stubInngestSend();
      const runId = 'resume-finished-run';

      try {
        const pending = durableAgent.resume(runId, { approved: true });
        const assertion = expect(pending).rejects.toThrow(
          `Cannot resume run ${runId}: it is not suspended (status: success).`,
        );
        await vi.advanceTimersByTimeAsync(11_000);
        await assertion;
        expect(sendSpy).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
        sendSpy.mockRestore();
      }
    });

    it('approveToolCall on a forked agent dispatches the Inngest resume event', async () => {
      const durableAgent = makeAgentWithSnapshot('resume-forked-approve', {
        value: {},
        context: {},
        status: 'suspended',
        suspendedPaths: { 'agentic-loop': [0] },
        resumeLabels: {},
      });
      const fork = (durableAgent as any).__fork();
      // The fork re-wraps the original InngestPubSub; isolate it like makeIsolatedAgent does.
      (fork.pubsub as any).inner = new EventEmitterPubSub();
      const sendSpy = stubInngestSend();
      const runId = 'resume-forked-approve-run';

      await fork.approveToolCall({ runId });
      try {
        expect(sendSpy).toHaveBeenCalledTimes(1);
        const sentEvent = sendSpy.mock.calls[0]?.[0];
        expect(sentEvent?.data.resume.steps).toEqual(['agentic-loop']);
        expect(sentEvent?.data.resume.resumePayload).toEqual({ approved: true });
      } finally {
        globalRunRegistry.get(runId)?.cleanup?.();
        sendSpy.mockRestore();
      }
    });
  });

  it('wakes an idle thread from sendSignal() through the durable stream, not the wrapped agent', async () => {
    // sendSignal() is forwarded to the wrapped Agent by the Proxy. The thread
    // runtime starts idle threads with `agent.stream()`, so without the
    // runtime-agent hook the woken turn would bypass Inngest entirely.
    const durableAgent = makeIsolatedAgent('signal-wake-durable');
    const wrappedStream = vi.spyOn(durableAgent.agent, 'stream');
    const durableStream = vi.fn(async () => {
      throw new Error('STOP_AT_DURABLE_STREAM');
    });
    durableAgent.stream = durableStream as any;

    const result = durableAgent.sendSignal(
      { type: 'user-message', contents: 'wake up' },
      { resourceId: 'signal-wake-resource', threadId: 'signal-wake-thread' },
    );

    await expect(result.accepted).rejects.toThrow('STOP_AT_DURABLE_STREAM');
    expect(durableStream).toHaveBeenCalledTimes(1);
    expect(durableStream.mock.calls[0]?.[0]).toBe(result.signal);
    expect(durableStream.mock.calls[0]?.[1]).toMatchObject({
      untilIdle: true,
      memory: { resource: 'signal-wake-resource', thread: 'signal-wake-thread' },
    });
    expect(wrappedStream).not.toHaveBeenCalled();
  });

  it('wakes an idle thread from sendNotificationSignal() through the durable stream', async () => {
    // The notification inbox is the documented ingress for external events.
    // An urgent notification on an idle thread must start the durable run.
    const durableAgent = makeIsolatedAgent('notification-wake-durable');
    const wrappedStream = vi.spyOn(durableAgent.agent, 'stream');
    const durableStream = vi.fn(async () => {
      throw new Error('STOP_AT_DURABLE_STREAM');
    });
    durableAgent.stream = durableStream as any;
    // Registering with Mastra gives the wrapped agent the notifications storage domain.
    new Mastra({
      agents: { notificationWake: durableAgent as any },
      storage: new InMemoryStore(),
      logger: false,
    });

    const result = await durableAgent.sendNotificationSignal(
      { source: 'test', kind: 'event', priority: 'urgent', summary: 'Start an idle turn' },
      { resourceId: 'notification-wake-resource', threadId: 'notification-wake-thread' },
    );

    expect(result.decision.action).toBe('deliver');
    expect(result.record.lastDeliveryError).toBe('STOP_AT_DURABLE_STREAM');
    expect(durableStream).toHaveBeenCalledTimes(1);
    expect(durableStream.mock.calls[0]?.[1]).toMatchObject({ untilIdle: true });
    expect(wrappedStream).not.toHaveBeenCalled();
  });

  it('registers durable runs with the thread-stream runtime so thread APIs can find them', async () => {
    // Mirrors DurableAgent: a thread-bound durable run is visible to
    // getActiveThreadRunId()/sendSignal() while it runs, under the wrapper's
    // identity, and clears the thread once the stream finishes.
    const durableAgent = makeIsolatedAgent('thread-runtime-registration');
    const sendSpy = stubInngestSend();
    const target = { resourceId: 'registration-resource', threadId: 'registration-thread' };

    const result = await durableAgent.stream([{ role: 'user', content: 'hi' }], {
      memory: { resource: target.resourceId, thread: target.threadId },
    });
    try {
      expect(durableAgent.getActiveThreadRunId(target)).toBe(result.runId);
    } finally {
      result.cleanup();
      sendSpy.mockRestore();
    }
  });

  it('exposes generate() and resumeGenerate() with durable signatures', () => {
    // Slice 5 surface check. The Proxy used to forward both methods to the
    // underlying Agent; after parity work generate() must be the durable
    // implementation defined on the InngestAgent factory, and
    // resumeGenerate() must exist as well (regardless of test environment
    // limitations).
    const durableAgent = createInngestAgent({ agent: makeAgent('parity-generate-surface'), inngest });
    expect(typeof durableAgent.generate).toBe('function');
    expect(typeof durableAgent.resumeGenerate).toBe('function');
    // The Proxy forwarded the underlying Agent's generate signature; the
    // durable replacement is the function defined on the inngestAgent object
    // itself, so it should NOT be the agent's bound generate.
    expect(durableAgent.generate).not.toBe((durableAgent.agent as any).generate);
  });

  it("reports a run whose start event can't be sent to the Agent's and Mastra's run hooks", async () => {
    // The run never reaches a worker, so the calling process is the only one that can report it.
    const reports: { level: string; event: any }[] = [];
    const agent = new Agent({
      id: 'dispatch-failure-hooks',
      name: 'dispatch-failure-hooks',
      instructions: 'Test',
      model: createMockModel() as any,
      runHooks: { onError: event => void reports.push({ level: 'agent', event }) },
    });
    const durableAgent = createInngestAgent({ agent, inngest });
    (durableAgent.pubsub as any).inner = new EventEmitterPubSub();
    (durableAgent as any).__setMastra({
      __getRunHooks: () => ({ onError: (event: any) => void reports.push({ level: 'mastra', event }) }),
    });
    const sendSpy = vi.spyOn(inngest as any, 'send').mockRejectedValue(new Error('inngest unavailable'));

    const result = await durableAgent.stream([{ role: 'user', content: 'hi' }], {
      memory: { thread: 'thread-dispatch', resource: 'user-1' },
      requestContext: new RequestContext([['tenant', 'acme']]),
    });
    try {
      await vi.waitFor(() => expect(reports).toHaveLength(2));
      expect(reports.map(report => report.level)).toEqual(['mastra', 'agent']);
      for (const { event } of reports) {
        expect(event).toMatchObject({
          eventId: `${result.runId}:error`,
          agentId: 'dispatch-failure-hooks',
          runId: result.runId,
          threadId: 'thread-dispatch',
          resourceId: 'user-1',
          error: { message: 'inngest unavailable' },
        });
        expect(event.requestContext.get('tenant')).toBe('acme');
      }
    } finally {
      result.cleanup();
      sendSpy.mockRestore();
    }
  });

  it("fails the caller's stream without waiting for a run hook that hasn't settled", async () => {
    let releaseHook = () => {};
    const hookStarted = vi.fn();
    const agent = new Agent({
      id: 'dispatch-failure-slow-hook',
      name: 'dispatch-failure-slow-hook',
      instructions: 'Test',
      model: createMockModel() as any,
      runHooks: {
        onError: () => {
          hookStarted();
          return new Promise<void>(resolve => (releaseHook = resolve));
        },
      },
    });
    const durableAgent = createInngestAgent({ agent, inngest });
    (durableAgent.pubsub as any).inner = new EventEmitterPubSub();
    const sendSpy = vi.spyOn(inngest as any, 'send').mockRejectedValue(new Error('inngest unavailable'));
    const onError = vi.fn();

    const result = await durableAgent.stream([{ role: 'user', content: 'hi' }], { onError });
    try {
      await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
      expect(onError.mock.calls[0][0].error).toMatchObject({ message: 'inngest unavailable' });
      await vi.waitFor(() => expect(hookStarted).toHaveBeenCalledTimes(1));
    } finally {
      releaseHook();
      result.cleanup();
      sendSpy.mockRestore();
    }
  });

  it("runs the run hooks without waiting for a caller's onError that hasn't settled", async () => {
    let releaseOnError = () => {};
    const hookCalled = vi.fn((_event: { error: unknown }) => {});
    const agent = new Agent({
      id: 'dispatch-failure-slow-on-error',
      name: 'dispatch-failure-slow-on-error',
      instructions: 'Test',
      model: createMockModel() as any,
      runHooks: { onError: hookCalled },
    });
    const durableAgent = createInngestAgent({ agent, inngest });
    (durableAgent.pubsub as any).inner = new EventEmitterPubSub();
    const sendSpy = vi.spyOn(inngest as any, 'send').mockRejectedValue(new Error('inngest unavailable'));
    const onError = vi.fn(() => new Promise<void>(resolve => (releaseOnError = resolve)));

    const result = await durableAgent.stream([{ role: 'user', content: 'hi' }], { onError });
    try {
      await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(hookCalled).toHaveBeenCalledTimes(1));
      expect(hookCalled.mock.calls[0][0].error).toMatchObject({ message: 'inngest unavailable' });
    } finally {
      releaseOnError();
      result.cleanup();
      sendSpy.mockRestore();
    }
  });

  it("calls the Agent's defaultOptions onError once for a run whose start event can't be sent", async () => {
    const onError = vi.fn((_event: { error: unknown; eventId: string }) => {});
    const agent = new Agent({
      id: 'dispatch-failure-default-on-error',
      name: 'dispatch-failure-default-on-error',
      instructions: 'Test',
      model: createMockModel() as any,
      defaultOptions: { onError },
    });
    const durableAgent = createInngestAgent({ agent, inngest });
    (durableAgent.pubsub as any).inner = new EventEmitterPubSub();
    const sendSpy = vi.spyOn(inngest as any, 'send').mockRejectedValue(new Error('inngest unavailable'));

    const result = await durableAgent.stream([{ role: 'user', content: 'hi' }]);
    try {
      await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
      expect(onError.mock.calls[0][0]).toMatchObject({
        error: { message: 'inngest unavailable' },
        eventId: `${result.runId}:error`,
      });
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(onError).toHaveBeenCalledTimes(1);
    } finally {
      result.cleanup();
      sendSpy.mockRestore();
    }
  });

  describe('a resumed run Inngest cancels or fails', () => {
    // Inngest ends the resumed segment without reaching finalize, so the release function is the only one that
    // reports it. It runs on whichever worker Inngest picks, which knows the run only from its snapshot.
    async function parkResumedSegment(
      id: string,
      { scopes, hold }: { scopes?: { started: string[]; parked: string[] }; hold?: Promise<void> } = {},
    ) {
      const reports: { hook: string; event: any }[] = [];
      const storage = new InMemoryStore();
      const durableAgent = createInngestAgent({
        agent: new Agent({
          id,
          name: id,
          instructions: 'Test',
          model: createMockModel() as any,
          runHooks: {
            onAbort: async event => {
              reports.push({ hook: 'onAbort', event });
              await hold;
            },
            onError: async event => {
              reports.push({ hook: 'onError', event });
              await hold;
            },
          },
        }),
        inngest,
      });
      (durableAgent.pubsub as any).inner = new EventEmitterPubSub();
      new Mastra({ agents: { [id]: durableAgent as any }, storage, logger: false });

      const runId = `${id}-run`;
      const store = (await storage.getStore('workflows'))!;
      const nestedRunId = `${id}-iteration`;
      const started = scopes && { version: 1, scopes: scopes.started };
      if (scopes) {
        // The iteration's tool call parked with the scopes it narrowed the run to.
        await store.persistWorkflowSnapshot({
          workflowName: InngestDurableStepIds.AGENTIC_EXECUTION,
          runId: nestedRunId,
          snapshot: {
            runId: nestedRunId,
            status: 'suspended',
            value: {},
            context: {
              input: { state: { scopeGrant: started } },
              [DurableStepIds.TOOL_CALL]: {
                status: 'suspended',
                suspendPayload: { scopeGrant: { version: 1, scopes: scopes.parked } },
              },
            },
            activePaths: [],
            activeStepsPath: {},
            serializedStepGraph: [],
            suspendedPaths: {},
            resumeLabels: {},
            waitingPaths: {},
            timestamp: Date.now(),
          } as any,
        });
      }
      await store.persistWorkflowSnapshot({
        workflowName: InngestDurableStepIds.AGENTIC_LOOP,
        runId,
        snapshot: {
          runId,
          status: 'running',
          value: {},
          context: {
            input: {
              __workflowKind: 'durable-agent',
              runId,
              agentId: id,
              requestContextEntries: { tenant: 'acme', mastra__user: { id: 'starter' } },
              state: { threadId: `${id}-thread`, resourceId: 'user-1', ...(started ? { scopeGrant: started } : {}) },
            },
            ...(scopes
              ? {
                  [InngestDurableStepIds.AGENTIC_EXECUTION]: {
                    status: 'suspended',
                    suspendPayload: { __workflow_meta: { runId: nestedRunId } },
                  },
                }
              : {}),
          },
          activePaths: [],
          activeStepsPath: {},
          serializedStepGraph: [],
          suspendedPaths: {},
          resumeLabels: {},
          waitingPaths: {},
          timestamp: Date.now(),
        } as any,
      });
      const claimed = await store.claimRunOwnership({
        runId: resumeClaimKey(runId),
        ownerId: 'resume',
        leaseMs: 60_000,
      });
      if (!claimed.acquired) throw new Error('could not claim the resume');
      const claim = { runId: resumeClaimKey(runId), generation: claimed.record.generation, ownerId: 'resume' };

      const [loop] = durableAgent.getDurableWorkflows() as any[];
      const release = loop.getFunctions().find((fn: any) => fn.id().endsWith('.resume-claim-release'));
      // The resume event carries the request context of the caller that resumed the run.
      const end = (eventName: 'inngest/function.cancelled' | 'inngest/function.failed') =>
        release.fn({
          event: {
            name: eventName,
            data: {
              event: {
                name: `workflow.${InngestDurableStepIds.AGENTIC_LOOP}`,
                data: { runId, resume: { claim }, requestContext: { mastra__user: { id: 'resumer' } } },
              },
              error: { message: 'step timed out' },
            },
          },
        });
      return { reports, runId, id, store, claim, end, durableAgent };
    }

    async function endResumedSegment(
      id: string,
      eventName: 'inngest/function.cancelled' | 'inngest/function.failed',
      options?: Parameters<typeof parkResumedSegment>[1],
    ) {
      const segment = await parkResumedSegment(id, options);
      await segment.end(eventName);
      return segment;
    }

    it('reports a cancelled one to onAbort', async () => {
      const { reports, runId, id } = await endResumedSegment('release-cancelled', 'inngest/function.cancelled');
      expect(reports.map(report => report.hook)).toEqual(['onAbort']);
      expect(reports[0]!.event).toMatchObject({
        eventId: `${runId}:abort`,
        agentId: id,
        runId,
        threadId: `${id}-thread`,
        resourceId: 'user-1',
      });
      expect(reports[0]!.event.requestContext.get('tenant')).toBe('acme');
      expect(reports[0]!.event.requestContext.get('mastra__user')).toEqual({ id: 'resumer' });
    });

    it.each(['inngest/function.cancelled', 'inngest/function.failed'] as const)(
      'reports %s with the scopes its checkpoints narrowed the run to',
      async eventName => {
        const { reports } = await endResumedSegment(`release-scopes-${eventName.split('.')[1]}`, eventName, {
          scopes: { started: ['org:a', 'org:b'], parked: ['org:a'] },
        });
        expect(reports).toHaveLength(1);
        expect(reports[0]!.event.requestContext.get('mastra__scopes')).toEqual(['org:a']);
      },
    );

    it('reports it once its snapshot can be read, keeping its claim until then', async () => {
      const { reports, runId, store, claim, end } = await parkResumedSegment('release-unreadable');
      const load = vi.spyOn(store, 'loadWorkflowSnapshot').mockRejectedValueOnce(new Error('storage unavailable'));

      await expect(end('inngest/function.cancelled')).rejects.toThrow('storage unavailable');
      expect(reports).toEqual([]);
      expect((await store.getRunOwnership({ runId: claim.runId }))?.ownerId).toBe('resume');

      // Inngest runs the function again.
      await end('inngest/function.cancelled');
      expect(load).toHaveBeenCalledTimes(2);
      expect(reports.map(report => report.hook)).toEqual(['onAbort']);
      expect(reports[0]!.event).toMatchObject({ eventId: `${runId}:abort`, runId });
    });

    it.each([
      ['inngest/function.cancelled', 'onAbort'],
      ['inngest/function.failed', 'onError'],
    ] as const)('publishes the end of a run %s before its slow %s hook settles', async (eventName, hook) => {
      let settleHook!: () => void;
      const hold = new Promise<void>(resolve => (settleHook = resolve));
      const { reports, runId, store, claim, end, durableAgent } = await parkResumedSegment(`release-slow-${hook}`, {
        hold,
      });
      const publish = vi.spyOn(durableAgent.pubsub, 'publish');
      let ended = false;
      const ending = end(eventName).then(() => (ended = true));
      try {
        await vi.waitFor(() => expect(publish.mock.calls.some(([topic]) => topic.includes(runId))).toBe(true));
        expect(reports.map(report => report.hook)).toEqual([hook]);
        await new Promise(resolve => setTimeout(resolve, 50));
        // The claim stays held while the hook runs, so a later resume can't start before it settles.
        expect(ended).toBe(false);
        expect((await store.getRunOwnership({ runId: claim.runId }))?.ownerId).toBe('resume');
      } finally {
        settleHook();
        publish.mockRestore();
      }
      await ending;
    });

    it('reports a failed one to onError', async () => {
      const { reports, runId, id } = await endResumedSegment('release-failed', 'inngest/function.failed');
      expect(reports.map(report => report.hook)).toEqual(['onError']);
      expect(reports[0]!.event).toMatchObject({
        eventId: `${runId}:error`,
        agentId: id,
        threadId: `${id}-thread`,
        error: { message: 'step timed out' },
      });
    });
  });

  describe('structuredOutput (issue #25148)', () => {
    const citySchema = z.object({ city: z.string(), country: z.string() });

    async function publishJsonTextRun(durableAgent: ReturnType<typeof makeIsolatedAgent>, runId: string) {
      const json = JSON.stringify({ city: 'Paris', country: 'France' });
      const chunks = [
        { type: 'text-start', payload: { id: 'text-1' } },
        { type: 'text-delta', payload: { id: 'text-1', text: json } },
        { type: 'text-end', payload: { id: 'text-1' } },
        {
          type: 'step-finish',
          payload: {
            output: { steps: [], usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
            stepResult: { reason: 'stop', warnings: [] },
            metadata: {},
          },
        },
      ];
      for (const data of chunks) {
        await publishStreamEvent(durableAgent, runId, { type: AgentStreamEventTypes.CHUNK, data });
      }
      await publishStreamEvent(durableAgent, runId, {
        type: AgentStreamEventTypes.FINISH,
        data: {
          output: { text: json, steps: [], usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
          stepResult: { reason: 'stop' },
        },
      });
    }

    it('generate() populates object from the model JSON text', async () => {
      const durableAgent = makeIsolatedAgent('structured-generate');
      const sendSpy = vi.spyOn(inngest as any, 'send').mockImplementation(async (event: any) => {
        await publishJsonTextRun(durableAgent, event.data.runId);
      });

      try {
        const result = await durableAgent.generate([{ role: 'user', content: 'Paris?' }], {
          structuredOutput: { schema: citySchema },
        });

        expect(result.text).toBe('{"city":"Paris","country":"France"}');
        expect(result.object).toEqual({ city: 'Paris', country: 'France' });
      } finally {
        sendSpy.mockRestore();
      }
    });

    it('resumeGenerate() populates object using the in-process registry entry', async () => {
      const durableAgent = makeIsolatedAgent('structured-resume-generate');
      setSuspendedSnapshot(durableAgent);
      const runId = 'structured-resume-generate-run';
      globalRunRegistry.set(runId, {
        tools: {},
        model: undefined as any,
        structuredOutput: { schema: citySchema },
      } as any);
      await publishStreamEvent(durableAgent, runId, {
        type: AgentStreamEventTypes.SUSPENDED,
        data: { suspendedPaths: { 'agentic-loop': ['agentic-loop'] } },
      });
      const sendSpy = vi.spyOn(inngest as any, 'send').mockImplementation(async () => {
        await publishJsonTextRun(durableAgent, runId);
      });

      try {
        const result = await durableAgent.resumeGenerate(runId, { approved: true });

        expect(result.object).toEqual({ city: 'Paris', country: 'France' });
      } finally {
        globalRunRegistry.delete(runId);
        sendSpy.mockRestore();
      }
    });
  });
});

// ---------------------------------------------------------------------------
// Observability tracing (regression for #19841)
//
// The Inngest wrapper used to call prepareForDurableExecution() without a
// `mastra` instance, so the preparation phase could not open its AGENT_RUN root
// and every span it parents (input processors, memory recall) was dropped or
// orphaned into whatever trace the caller happened to supply. The wrapper then
// minted a *second* AGENT_RUN of its own, producing two traces per run.
//
// These tests drive the driver-side preparation path with a recording
// observability instance and assert a single root with correctly parented
// children.
// ---------------------------------------------------------------------------
describe('InngestAgent observability tracing', () => {
  const inngest = new Inngest({
    id: 'observability-tests',
    baseUrl: `http://localhost:${INNGEST_PORT}`,
  });

  function createRecordingObservability() {
    const spans: any[] = [];
    let idCounter = 0;

    function makeSpan(opts: any, parent?: any): any {
      idCounter += 1;
      const span: any = {
        id: `span-${idCounter}`,
        traceId: parent?.traceId ?? `trace-${idCounter}`,
        type: opts?.type,
        name: opts?.name,
        input: opts?.input,
        parent,
        end: vi.fn(),
        error: vi.fn(),
        update: vi.fn(),
        findParent: (spanType: string) => {
          let current = span.parent;
          while (current) {
            if (current.type === spanType) return current;
            current = current.parent;
          }
          return undefined;
        },
        createChildSpan: (childOpts: any) => makeSpan(childOpts, span),
        createEventSpan: (childOpts: any) => makeSpan(childOpts, span),
        executeInContext: async (fn: () => Promise<any>) => fn(),
        executeInContextSync: (fn: () => any) => fn(),
        createTracker: () => ({
          getTracingContext: () => ({ currentSpan: span }),
          reportGenerationError: vi.fn(),
          endGeneration: vi.fn(),
          updateGeneration: vi.fn(),
          wrapStream: <T>(stream: T) => stream,
          startStep: vi.fn(),
          startInference: vi.fn(),
          updateStep: vi.fn(),
          setStepIndex: vi.fn(),
          setDeferStepClose: vi.fn(),
          setInferenceContext: vi.fn(),
          exportCurrentStep: vi.fn(),
          getPendingStepFinishPayload: vi.fn(),
        }),
        exportSpan: () => ({ id: span.id, traceId: span.traceId, type: span.type }),
        getParentSpanId: () => parent?.id,
        getCorrelationContext: vi.fn(),
        observabilityInstance: {},
      };
      spans.push(span);
      return span;
    }

    const mastra = {
      observability: {
        getSelectedInstance: () => ({
          startSpan: (opts: any) => makeSpan(opts),
        }),
      },
    };

    return {
      mastra,
      spans,
      spansOfType: (type: string) => spans.filter(span => span.type === type),
    };
  }

  function makeTracedAgent(id: string, inputProcessors: any[] = []) {
    const agent = new Agent({
      id,
      name: id,
      instructions: 'Test',
      model: createMockModel() as any,
      ...(inputProcessors.length > 0 ? { inputProcessors } : {}),
    });
    const durableAgent = createInngestAgent({ agent, inngest });
    (durableAgent.pubsub as any).inner = new EventEmitterPubSub();
    return durableAgent;
  }

  it('opens exactly one AGENT_RUN span per durable run', async () => {
    // The wrapper used to mint its own AGENT_RUN on top of preparation's, so a
    // single run reported two roots on two different traces.
    const durableAgent = makeTracedAgent('tracing-single-root');
    const recording = createRecordingObservability();
    (durableAgent as any).__setMastra(recording.mastra);
    const sendSpy = vi.spyOn(inngest as any, 'send').mockResolvedValue(undefined as any);

    const result = await durableAgent.stream([{ role: 'user', content: 'hi' }]);
    try {
      const agentRuns = recording.spansOfType('agent_run');
      expect(agentRuns).toHaveLength(1);
      expect(agentRuns[0].parent).toBeUndefined();

      // Every span produced by the run shares the root's traceId.
      const traceIds = new Set(recording.spans.map(span => span.traceId));
      expect(traceIds).toEqual(new Set([agentRuns[0].traceId]));
    } finally {
      result.cleanup();
      sendSpy.mockRestore();
    }
  });

  it('ends the spans opened at prepare with the dispatch failure when the start event cannot be sent', async () => {
    // Nothing else ends them: the run never reaches a worker, and cleanup only drops the registry entry.
    const durableAgent = makeTracedAgent('tracing-dispatch-failure');
    const recording = createRecordingObservability();
    (durableAgent as any).__setMastra(recording.mastra);
    const sendSpy = vi.spyOn(inngest as any, 'send').mockRejectedValue(new Error('inngest unavailable'));

    const result = await durableAgent.stream([{ role: 'user', content: 'hi' }]);
    try {
      const [agentRun] = recording.spansOfType('agent_run');
      const [generation] = recording.spansOfType('model_generation');
      await vi.waitFor(() => expect(agentRun.error).toHaveBeenCalled());
      for (const span of [agentRun, generation]) {
        expect(span.error).toHaveBeenCalledWith(
          expect.objectContaining({
            error: expect.objectContaining({ message: 'inngest unavailable' }),
            outcome: 'error',
            stopReason: 'runtime_error',
            endSpan: true,
          }),
        );
      }
    } finally {
      result.cleanup();
      sendSpy.mockRestore();
    }
  });

  it('parents preparation-phase input processor spans to the AGENT_RUN root', async () => {
    const durableAgent = makeTracedAgent('tracing-input-proc', [
      { id: 'test-input-processor', processInput: async ({ messageList }: any) => messageList },
    ]);
    const recording = createRecordingObservability();
    (durableAgent as any).__setMastra(recording.mastra);
    const sendSpy = vi.spyOn(inngest as any, 'send').mockResolvedValue(undefined as any);

    const result = await durableAgent.stream([{ role: 'user', content: 'hi' }]);
    try {
      const agentRun = recording.spansOfType('agent_run')[0];
      expect(agentRun).toBeDefined();

      const processorSpan = recording
        .spansOfType('processor_run')
        .find(span => span.name === 'input processor: test-input-processor');
      expect(processorSpan).toBeDefined();
      // Used to be a parentless root on its own trace.
      expect(processorSpan.findParent('agent_run')).toBe(agentRun);
      expect(processorSpan.traceId).toBe(agentRun.traceId);
    } finally {
      result.cleanup();
      sendSpy.mockRestore();
    }
  });

  it('records the caller messages as AGENT_RUN input, not serialized message-list state', async () => {
    const durableAgent = makeTracedAgent('tracing-span-input');
    const recording = createRecordingObservability();
    (durableAgent as any).__setMastra(recording.mastra);
    const sendSpy = vi.spyOn(inngest as any, 'send').mockResolvedValue(undefined as any);

    const result = await durableAgent.stream([{ role: 'user', content: 'hi' }]);
    try {
      const agentRun = recording.spansOfType('agent_run')[0];
      expect(agentRun.input).toEqual([{ role: 'user', content: 'hi' }]);
      // messageListState is the internal serialized shape the wrapper used to record.
      expect(agentRun.input).not.toHaveProperty('messageListState');
    } finally {
      result.cleanup();
      sendSpy.mockRestore();
    }
  });

  it('exports preparation spans onto workflowInput from prepare()', async () => {
    const durableAgent = makeTracedAgent('tracing-prepare');
    const recording = createRecordingObservability();
    (durableAgent as any).__setMastra(recording.mastra);

    const prepared = await durableAgent.prepare([{ role: 'user', content: 'hi' }]);

    const agentRun = recording.spansOfType('agent_run')[0];
    expect(agentRun).toBeDefined();
    expect(prepared.workflowInput.agentSpanData).toMatchObject({
      id: agentRun.id,
      traceId: agentRun.traceId,
    });
  });
});

describe('createInngestAgent shouldPersistSnapshot handling (#23915)', () => {
  const inngest = new Inngest({
    id: 'create-inngest-agent-persistence-policy',
    baseUrl: `http://localhost:${INNGEST_PORT}`,
  });

  function makeAgent(id: string) {
    return new Agent({
      id,
      name: id,
      instructions: 'Test',
      model: createMockModel() as any,
    });
  }

  it('warns and ignores a user-provided shouldPersistSnapshot', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const durableAgent = createInngestAgent({
        agent: makeAgent('persistence-warn'),
        inngest,
        shouldPersistSnapshot: () => true,
      });

      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('ignoring the shouldPersistSnapshot option'));

      // The option must not leak into the workflows: the pinned policy stays in
      // effect on every durable workflow (Inngest's replay owns durability;
      // Mastra persists suspended snapshots for HITL resume and terminal ones so
      // finished runs are not resumable — #24796). Probe the complete
      // WorkflowRunStatus matrix so no status can silently start persisting.
      const persisted = new Set(['suspended', 'success', 'failed', 'canceled', 'bailed', 'tripwire']);
      const allStatuses = [
        'running',
        'success',
        'failed',
        'tripwire',
        'suspended',
        'waiting',
        'pending',
        'canceled',
        'bailed',
        'paused',
        'skipped',
      ] as const;
      const workflows = durableAgent.getDurableWorkflows();
      expect(workflows.length).toBeGreaterThan(0);
      for (const workflow of workflows) {
        const predicate = (workflow as any).options.shouldPersistSnapshot;
        for (const workflowStatus of allStatuses) {
          expect(predicate({ stepResults: {}, workflowStatus })).toBe(persisted.has(workflowStatus));
        }
      }
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('does not warn when shouldPersistSnapshot is not set', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      createInngestAgent({ agent: makeAgent('persistence-no-warn'), inngest });

      const persistenceWarnings = warnSpy.mock.calls.filter(
        call => typeof call[0] === 'string' && call[0].includes('shouldPersistSnapshot'),
      );
      expect(persistenceWarnings).toHaveLength(0);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// #24736: __fork, resumeStream and tool approval must stay on the durable path
// ---------------------------------------------------------------------------
describe('InngestAgent fork and resume overrides (#24736)', () => {
  const inngest = new Inngest({
    id: 'fork-resume-tests',
    baseUrl: `http://localhost:${INNGEST_PORT}`,
  });

  function makeDurable(id: string) {
    const agent = new Agent({ id, name: id, instructions: 'Original', model: createMockModel() as any });
    return createInngestAgent({ agent, inngest });
  }

  function spyResume(durableAgent: ReturnType<typeof makeDurable>) {
    const output = { marker: 'output' };
    const resumeSpy = vi.spyOn(durableAgent, 'resume').mockResolvedValue({ output } as any);
    const resumeGenerateSpy = vi.spyOn(durableAgent, 'resumeGenerate').mockResolvedValue({ text: 'done' } as any);
    return { output, resumeSpy, resumeGenerateSpy };
  }

  function closeOnSuspendSet(options: object) {
    return (options as any).closeOnSuspend === true;
  }

  it('resumeStream routes through resume() with close-on-suspend', async () => {
    const durableAgent = makeDurable('resume-stream-route');
    const { output, resumeSpy } = spyResume(durableAgent);

    const result = await durableAgent.resumeStream({ approved: true }, { runId: 'r1', maxSteps: 3, untilIdle: true });

    expect(result).toBe(output);
    expect(resumeSpy).toHaveBeenCalledTimes(1);
    const [runId, data, opts] = resumeSpy.mock.calls[0]!;
    expect(runId).toBe('r1');
    expect(data).toEqual({ approved: true });
    expect(opts).toMatchObject({ maxSteps: 3, untilIdle: true });
    expect(opts).not.toHaveProperty('runId');
    expect(closeOnSuspendSet(opts as object)).toBe(true);
  });

  it('resumeStream forwards an external abortSignal to resume()', async () => {
    const durableAgent = makeDurable('resume-stream-abort-signal');
    const { output, resumeSpy } = spyResume(durableAgent);
    const abortSignal = new AbortController().signal;

    const result = await durableAgent.resumeStream({ approved: true }, { runId: 'r1', abortSignal });

    expect(result).toBe(output);
    expect(resumeSpy.mock.calls[0]![2]).toMatchObject({ abortSignal });
  });

  it('resumeStream throws without a runId', async () => {
    const durableAgent = makeDurable('resume-stream-no-run');
    await expect(durableAgent.resumeStream({ approved: true })).rejects.toThrow(/requires a runId/);
  });

  // #25159: the /stream-until-idle routes call these deprecated shims; they must
  // not fall through the Proxy to the wrapped Agent's in-process idle loop.
  it('streamUntilIdle routes through durable stream() with untilIdle', async () => {
    const durableAgent = makeDurable('stream-until-idle-route');
    const result = { marker: 'result' };
    const streamSpy = vi.spyOn(durableAgent, 'stream').mockResolvedValue(result as any);
    const wrappedSpy = vi.spyOn(durableAgent.agent, 'streamUntilIdle');

    expect(durableAgent.streamUntilIdle).not.toBe(durableAgent.agent.streamUntilIdle);

    await expect(durableAgent.streamUntilIdle('hi', { runId: 'caller-run-id', maxSteps: 2 })).resolves.toBe(result);
    await durableAgent.streamUntilIdle('hi', { runId: 'caller-run-id-2', maxSteps: 2, maxIdleMs: 1234 });

    expect(streamSpy).toHaveBeenNthCalledWith(1, 'hi', {
      runId: 'caller-run-id',
      maxSteps: 2,
      untilIdle: true,
    });
    expect(streamSpy).toHaveBeenNthCalledWith(2, 'hi', {
      runId: 'caller-run-id-2',
      maxSteps: 2,
      untilIdle: { maxIdleMs: 1234 },
    });
    expect(wrappedSpy).not.toHaveBeenCalled();
  });

  it('resumeStreamUntilIdle routes through durable resume() with untilIdle', async () => {
    const durableAgent = makeDurable('resume-stream-until-idle-route');
    const { output, resumeSpy } = spyResume(durableAgent);
    const wrappedSpy = vi.spyOn(durableAgent.agent, 'resumeStreamUntilIdle');

    const result = await durableAgent.resumeStreamUntilIdle(
      { approved: true },
      { runId: 'r1', toolCallId: 't1', maxIdleMs: 50 },
    );

    expect(result).toBe(output);
    const [runId, data, opts] = resumeSpy.mock.calls[0]!;
    expect(runId).toBe('r1');
    expect(data).toEqual({ approved: true });
    expect(opts).toMatchObject({ toolCallId: 't1', untilIdle: { maxIdleMs: 50 } });
    expect(opts).not.toHaveProperty('runId');
    expect(opts).not.toHaveProperty('maxIdleMs');
    expect(wrappedSpy).not.toHaveBeenCalled();

    await durableAgent.resumeStreamUntilIdle({ approved: true }, { runId: 'r2' });
    expect(resumeSpy.mock.calls[1]![2]).toMatchObject({ untilIdle: true });
  });

  it('resumeStreamUntilIdle throws without a runId', async () => {
    const durableAgent = makeDurable('resume-stream-until-idle-no-run');
    await expect(durableAgent.resumeStreamUntilIdle({ approved: true })).rejects.toThrow(/requires a runId/);
  });

  it('approveToolCall / declineToolCall resume the durable run', async () => {
    const durableAgent = makeDurable('approve-decline-route');
    const { resumeSpy } = spyResume(durableAgent);

    await durableAgent.approveToolCall({ runId: 'r1', toolCallId: 't1' });
    await durableAgent.declineToolCall({ runId: 'r2', toolCallId: 't2', reason: 'nope' });

    expect(resumeSpy.mock.calls[0]![0]).toBe('r1');
    expect(resumeSpy.mock.calls[0]![1]).toEqual({ approved: true });
    expect(resumeSpy.mock.calls[0]![2]).toMatchObject({ toolCallId: 't1' });
    expect(resumeSpy.mock.calls[1]![0]).toBe('r2');
    expect(resumeSpy.mock.calls[1]![1]).toEqual({ approved: false, reason: 'nope' });
    expect(resumeSpy.mock.calls[1]![2]).not.toHaveProperty('reason');
  });

  it('sendToolApproval resumes an explicit run through the durable path', async () => {
    const durableAgent = makeDurable('send-tool-approval-explicit');
    const { resumeSpy } = spyResume(durableAgent);
    const wrappedSpy = vi.spyOn(Agent.prototype, 'resumeStream');
    const listSpy = vi.spyOn(Agent.prototype, 'listSuspendedRuns').mockResolvedValue({
      runs: [
        { runId: 'r1', threadId: 'th', resourceId: 'res', toolCalls: [{ toolCallId: 't1', requiresApproval: true }] },
        { runId: 'r2', threadId: 'th', resourceId: 'res', toolCalls: [{ requiresApproval: true }] },
      ],
      total: 2,
    } as any);

    const approved = await durableAgent.sendToolApproval({
      threadId: 'th',
      resourceId: 'res',
      runId: 'r1',
      toolCallId: 't1',
      approved: true,
    });
    await durableAgent.sendToolApproval({
      threadId: 'th',
      resourceId: 'res',
      runId: 'r2',
      approved: false,
      declineContext: { reason: 'nope', approved: true } as { reason: string },
    });

    expect(approved).toEqual({ accepted: true, runId: 'r1', toolCallId: 't1' });
    expect(resumeSpy.mock.calls[0]![0]).toBe('r1');
    expect(resumeSpy.mock.calls[0]![1]).toEqual({ approved: true });
    expect(resumeSpy.mock.calls[0]![2]).toMatchObject({
      toolCallId: 't1',
      memory: { thread: 'th', resource: 'res' },
    });
    expect(resumeSpy.mock.calls[1]![1]).toEqual({ approved: false, reason: 'nope' });
    expect(wrappedSpy).not.toHaveBeenCalled();
    wrappedSpy.mockRestore();
    listSpy.mockRestore();
  });

  it.each([
    {
      name: 'merges approval into custom data for an approval suspension',
      approved: true,
      requiresApproval: true,
      expectedResumeData: { approved: true, note: 'hello' },
    },
    {
      name: 'keeps the decline decision authoritative when merging context into custom data',
      approved: false,
      declineContext: { reason: 'not allowed', approved: true } as { reason: string },
      requiresApproval: true,
      expectedResumeData: { approved: false, reason: 'not allowed', note: 'hello' },
    },
    {
      name: 'leaves custom data unchanged for an ordinary suspension',
      approved: true,
      requiresApproval: false,
      expectedResumeData: { note: 'hello' },
    },
  ])('$name', async ({ approved, declineContext, requiresApproval, expectedResumeData }) => {
    const durableAgent = makeDurable('send-tool-approval-custom-data');
    const { resumeSpy } = spyResume(durableAgent);
    const listSpy = vi.spyOn(Agent.prototype, 'listSuspendedRuns').mockResolvedValue({
      runs: [{ runId: 'r1', threadId: 'th', resourceId: 'res', toolCalls: [{ toolCallId: 't1', requiresApproval }] }],
      total: 1,
    } as any);

    await durableAgent.sendToolApproval({
      threadId: 'th',
      resourceId: 'res',
      runId: 'r1',
      toolCallId: 't1',
      approved,
      declineContext,
      resumeData: { note: 'hello' },
    });

    expect(resumeSpy).toHaveBeenCalledWith(
      'r1',
      expectedResumeData,
      expect.objectContaining({ toolCallId: 't1', memory: { thread: 'th', resource: 'res' } }),
    );
    listSpy.mockRestore();
  });

  it('uses in-memory approval metadata before the suspended run is persisted', async () => {
    const durableAgent = makeDurable('send-tool-approval-in-memory');
    const { resumeSpy } = spyResume(durableAgent);
    const suspensionSpy = vi
      .spyOn(agentThreadStreamRuntime, 'getResumableThreadRunSuspension')
      .mockReturnValue({ toolCallId: 't1', kind: 'approval' });
    const listSpy = vi.spyOn(Agent.prototype, 'listSuspendedRuns').mockResolvedValue({ runs: [], total: 0 });

    await durableAgent.sendToolApproval({
      threadId: 'th',
      resourceId: 'res',
      runId: 'r1',
      toolCallId: 't1',
      approved: true,
      resumeData: { note: 'hello' },
    });

    expect(resumeSpy).toHaveBeenCalledWith(
      'r1',
      { approved: true, note: 'hello' },
      expect.objectContaining({ toolCallId: 't1', memory: { thread: 'th', resource: 'res' } }),
    );
    expect(listSpy).not.toHaveBeenCalled();
    suspensionSpy.mockRestore();
    listSpy.mockRestore();
  });

  it('waits for approval metadata to be persisted before resuming', async () => {
    vi.useFakeTimers();
    const durableAgent = makeDurable('send-tool-approval-persisted');
    const { resumeSpy } = spyResume(durableAgent);
    const suspensionSpy = vi
      .spyOn(agentThreadStreamRuntime, 'getResumableThreadRunSuspension')
      .mockReturnValue(undefined);
    const listSpy = vi
      .spyOn(Agent.prototype, 'listSuspendedRuns')
      .mockResolvedValueOnce({ runs: [], total: 0 })
      .mockResolvedValue({
        runs: [
          { runId: 'r1', threadId: 'th', resourceId: 'res', toolCalls: [{ toolCallId: 't1', requiresApproval: true }] },
        ],
        total: 1,
      } as any);

    const resultPromise = durableAgent.sendToolApproval({
      threadId: 'th',
      resourceId: 'res',
      runId: 'r1',
      toolCallId: 't1',
      approved: true,
      resumeData: { note: 'hello' },
    });
    await vi.advanceTimersByTimeAsync(100);
    await resultPromise;

    expect(resumeSpy).toHaveBeenCalledWith(
      'r1',
      { approved: true, note: 'hello' },
      expect.objectContaining({ toolCallId: 't1', memory: { thread: 'th', resource: 'res' } }),
    );
    suspensionSpy.mockRestore();
    listSpy.mockRestore();
    vi.useRealTimers();
  });

  it('rejects when the approval target is not resolved before the snapshot deadline', async () => {
    vi.useFakeTimers();
    const durableAgent = makeDurable('send-tool-approval-unresolved');
    const { resumeSpy } = spyResume(durableAgent);
    const suspensionSpy = vi
      .spyOn(agentThreadStreamRuntime, 'getResumableThreadRunSuspension')
      .mockReturnValue(undefined);
    const listSpy = vi.spyOn(Agent.prototype, 'listSuspendedRuns').mockResolvedValue({ runs: [], total: 0 });

    const assertion = expect(
      durableAgent.sendToolApproval({
        threadId: 'th',
        resourceId: 'res',
        runId: 'r1',
        toolCallId: 't1',
        approved: true,
        resumeData: { note: 'hello' },
      }),
    ).rejects.toMatchObject({ id: 'AGENT_SEND_STREAM_RESUME_NO_SUSPENDED_THREAD_RUN' });
    await vi.advanceTimersByTimeAsync(11_000);
    await assertion;

    expect(resumeSpy).not.toHaveBeenCalled();
    suspensionSpy.mockRestore();
    listSpy.mockRestore();
    vi.useRealTimers();
  });

  it('resumes without target resolution when suspended-run storage is unavailable', async () => {
    const durableAgent = makeDurable('send-tool-approval-no-storage');
    const { resumeSpy } = spyResume(durableAgent);
    const suspensionSpy = vi
      .spyOn(agentThreadStreamRuntime, 'getResumableThreadRunSuspension')
      .mockReturnValue(undefined);
    const listSpy = vi.spyOn(Agent.prototype, 'listSuspendedRuns').mockRejectedValue(
      new MastraError({
        id: 'AGENT_LIST_SUSPENDED_RUNS_NO_STORAGE',
        domain: ErrorDomain.AGENT,
        category: ErrorCategory.USER,
        text: 'no storage',
      }),
    );

    await durableAgent.sendToolApproval({
      threadId: 'th',
      resourceId: 'res',
      runId: 'r1',
      toolCallId: 't1',
      approved: true,
    });

    expect(resumeSpy).toHaveBeenCalledWith(
      'r1',
      { approved: true },
      expect.objectContaining({ toolCallId: 't1', memory: { thread: 'th', resource: 'res' } }),
    );
    expect(listSpy).toHaveBeenCalledTimes(1);
    suspensionSpy.mockRestore();
    listSpy.mockRestore();
  });

  it('sendToolApproval rejects custom data that cannot carry an approval decision', async () => {
    const durableAgent = makeDurable('send-tool-approval-invalid-data');
    const { resumeSpy } = spyResume(durableAgent);
    const listSpy = vi.spyOn(Agent.prototype, 'listSuspendedRuns').mockResolvedValue({
      runs: [
        { runId: 'r1', threadId: 'th', resourceId: 'res', toolCalls: [{ toolCallId: 't1', requiresApproval: true }] },
      ],
      total: 1,
    } as any);

    await expect(
      durableAgent.sendToolApproval({
        threadId: 'th',
        resourceId: 'res',
        runId: 'r1',
        toolCallId: 't1',
        approved: true,
        resumeData: 'hello',
      }),
    ).rejects.toMatchObject({ id: 'AGENT_SEND_TOOL_APPROVAL_INVALID_RESUME_DATA' });
    expect(resumeSpy).not.toHaveBeenCalled();
    listSpy.mockRestore();
  });

  it('sendToolApproval discovers the suspended durable run by toolCallId', async () => {
    const durableAgent = makeDurable('send-tool-approval-discover');
    const { resumeSpy } = spyResume(durableAgent);
    const listSpy = vi.spyOn(Agent.prototype, 'listSuspendedRuns').mockResolvedValue({
      runs: [
        { runId: 'other', toolCalls: [{ toolCallId: 'x' }] },
        { runId: 'suspended', toolCalls: [{ toolCallId: 't1' }] },
      ],
    } as any);

    const result = await durableAgent.sendToolApproval({
      threadId: 'th',
      resourceId: 'res',
      toolCallId: 't1',
      approved: true,
    });

    expect(result.runId).toBe('suspended');
    expect(resumeSpy.mock.calls[0]![0]).toBe('suspended');

    listSpy.mockResolvedValue({ runs: [] } as any);
    await expect(
      durableAgent.sendToolApproval({ threadId: 'th', resourceId: 'res', toolCallId: 't1', approved: true }),
    ).rejects.toThrow(/could not find an active or suspended run/);

    listSpy.mockResolvedValue({
      runs: [
        { runId: 'a', toolCalls: [{ toolCallId: 't1' }] },
        { runId: 'b', toolCalls: [{ toolCallId: 't1' }] },
      ],
    } as any);
    await expect(
      durableAgent.sendToolApproval({ threadId: 'th', resourceId: 'res', toolCallId: 't1', approved: true }),
    ).rejects.toMatchObject({ id: 'AGENT_SEND_TOOL_APPROVAL_AMBIGUOUS_SUSPENDED_RUNS', details: { runIds: 'a, b' } });

    listSpy.mockRejectedValue(
      new MastraError({
        id: 'AGENT_LIST_SUSPENDED_RUNS_NO_STORAGE',
        domain: ErrorDomain.AGENT,
        category: ErrorCategory.USER,
        text: 'no storage',
      }),
    );
    await expect(
      durableAgent.sendToolApproval({ threadId: 'th', resourceId: 'res', toolCallId: 't1', approved: true }),
    ).rejects.toMatchObject({ id: 'AGENT_SEND_TOOL_APPROVAL_NO_ACTIVE_THREAD_RUN' });
    listSpy.mockRestore();
  });

  it('sendToolApproval with messages continues through the durable stream()', async () => {
    const durableAgent = makeDurable('send-tool-approval-messages');
    const continueSpy = vi
      .spyOn(agentThreadStreamRuntime, 'continueWithMessages')
      .mockReturnValue({ accepted: true, runId: 'cont' });

    const result = await durableAgent.sendToolApproval({
      threadId: 'th',
      resourceId: 'res',
      toolCallId: 't1',
      approved: true,
      messages: 'follow up',
    });

    expect(result).toEqual({ accepted: true, runId: 'cont', toolCallId: 't1' });
    expect(continueSpy.mock.calls[0]![0]).toBe(durableAgent);
    expect(continueSpy.mock.calls[0]![2]).toMatchObject({ threadId: 'th', resourceId: 'res' });
    continueSpy.mockRestore();
  });

  it('sendToolApproval deep-merges streamOptions with execution options', async () => {
    const durableAgent = makeDurable('send-tool-approval-merge');
    const { resumeSpy } = spyResume(durableAgent);
    const listSpy = vi.spyOn(Agent.prototype, 'listSuspendedRuns').mockResolvedValue({
      runs: [
        { runId: 'r1', threadId: 'th', resourceId: 'res', toolCalls: [{ toolCallId: 't1', requiresApproval: true }] },
      ],
      total: 1,
    } as any);

    await durableAgent.sendToolApproval({
      threadId: 'th',
      resourceId: 'res',
      runId: 'r1',
      toolCallId: 't1',
      approved: true,
      streamOptions: { memory: { thread: 'th', resource: 'res', options: { lastMessages: 5 } } },
      memory: { thread: 'th', resource: 'res' },
    } as any);

    expect(resumeSpy.mock.calls[0]![2]).toMatchObject({ memory: { options: { lastMessages: 5 } } });
    listSpy.mockRestore();
  });

  it('approveToolCallGenerate / declineToolCallGenerate route through resumeGenerate()', async () => {
    const durableAgent = makeDurable('approve-decline-generate');
    const { resumeGenerateSpy } = spyResume(durableAgent);

    await durableAgent.approveToolCallGenerate({ runId: 'r1', toolCallId: 't1' });
    await durableAgent.declineToolCallGenerate({ runId: 'r2', reason: 'no' });

    expect(resumeGenerateSpy).toHaveBeenNthCalledWith(1, { approved: true }, { toolCallId: 't1', runId: 'r1' });
    expect(resumeGenerateSpy).toHaveBeenNthCalledWith(2, { approved: false, reason: 'no' }, { runId: 'r2' });
  });

  it('__fork returns an independent InngestAgent', () => {
    const durableAgent = makeDurable('fork-identity');
    const fork = durableAgent.__fork();

    expect(isInngestAgent(fork)).toBe(true);
    expect(fork).not.toBe(durableAgent);
    expect(fork.id).toBe(durableAgent.id);
    expect(fork.agent).not.toBe(durableAgent.agent);

    fork.__updateInstructions('Overridden');
    expect(fork.agent.getInstructions()).toBe('Overridden');
    expect(durableAgent.agent.getInstructions()).toBe('Original');
  });

  it('__fork keeps the registered Mastra instance and dispatches streams to Inngest', async () => {
    const durableAgent = makeDurable('fork-dispatch');
    const mastra = new Mastra({ agents: { forkDispatch: durableAgent as any }, logger: false });
    void mastra;

    const fork = durableAgent.__fork();
    (fork.pubsub as any).inner = new EventEmitterPubSub();
    const sendSpy = vi.spyOn(inngest as any, 'send').mockResolvedValue(undefined as any);
    const doStream = (fork.agent as any).model?.doStream;

    const result = await fork.stream([{ role: 'user', content: 'hi' }]);
    try {
      const deadline = Date.now() + 1_000;
      while (!sendSpy.mock.calls.length && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 0));
      }
      expect(sendSpy).toHaveBeenCalled();
      if (doStream) expect(doStream).not.toHaveBeenCalled();
    } finally {
      result.cleanup();
      sendSpy.mockRestore();
    }
  });
});

describe('thread and run abort (#25156)', () => {
  const inngest = new Inngest({
    id: 'create-inngest-agent-abort',
    baseUrl: `http://localhost:${INNGEST_PORT}`,
  });

  function makeDurable(id: string) {
    const durableAgent = createInngestAgent({
      agent: new Agent({ id, name: id, instructions: 'Test', model: createMockModel() as any }),
      inngest,
    });
    // Keep publishes in-process; the Inngest realtime transport is not under test.
    (durableAgent.pubsub as any).inner = new EventEmitterPubSub();
    return durableAgent;
  }

  function abortRequestsFor(publish: ReturnType<typeof vi.spyOn>, runId: string) {
    return publish.mock.calls.filter(
      ([topic, event]: any[]) =>
        topic === AGENT_CONTROL_TOPIC(runId) &&
        event?.type === AgentControlEventTypes.ABORT_REQUEST &&
        event.runId === runId,
    );
  }

  async function startThreadRun(durableAgent: ReturnType<typeof makeDurable>, threadId: string, resourceId: string) {
    const sendSpy = vi.spyOn(inngest as any, 'send').mockResolvedValue(undefined as any);
    const result = await durableAgent.stream([{ role: 'user', content: 'hi' }], {
      memory: { thread: threadId, resource: resourceId },
    } as any);
    const deadline = Date.now() + 1_000;
    while (!durableAgent.getActiveThreadRunId({ threadId, resourceId }) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    return { result, sendSpy };
  }

  it('abortThreadStream stops the active Inngest run and asks the worker to abort it', async () => {
    const durableAgent = makeDurable('abort-thread');
    const publish = vi.spyOn(durableAgent.pubsub, 'publish');
    const threadId = 'abort-thread-t';
    const resourceId = 'abort-thread-r';
    const { result, sendSpy } = await startThreadRun(durableAgent, threadId, resourceId);

    try {
      const runId = durableAgent.getActiveThreadRunId({ threadId, resourceId });
      expect(runId).toBe(result.runId);
      const controller = globalRunRegistry.get(result.runId)?.abortController;
      expect(controller?.signal.aborted).toBe(false);

      expect(durableAgent.abortThreadStream({ threadId, resourceId })).toBe(true);

      expect(controller?.signal.aborted).toBe(true);
      await vi.waitFor(() => expect(abortRequestsFor(publish, result.runId)).toHaveLength(1));
    } finally {
      result.cleanup();
      sendSpy.mockRestore();
    }
  });

  // The server's thread-abort route calls this entry point (#28310).
  it('the thread-abort route entry point stops the active Inngest run and asks the worker to abort it', async () => {
    const durableAgent = makeDurable('abort-thread-route');
    const publish = vi.spyOn(durableAgent.pubsub, 'publish');
    const threadId = 'abort-thread-route-t';
    const resourceId = 'abort-thread-route-r';
    const { result, sendSpy } = await startThreadRun(durableAgent, threadId, resourceId);

    try {
      const controller = globalRunRegistry.get(result.runId)?.abortController;
      expect(controller?.signal.aborted).toBe(false);

      await expect(durableAgent.__abortThreadStreamAcrossProcesses({ threadId, resourceId })).resolves.toBe(true);

      expect(controller?.signal.aborted).toBe(true);
      await vi.waitFor(() => expect(abortRequestsFor(publish, result.runId)).toHaveLength(1));
    } finally {
      result.cleanup();
      sendSpy.mockRestore();
    }
  });

  // A server that never saw the run finds it through the thread lease (#28310).
  it('the thread-abort route asks the Inngest worker to stop the thread lease owner on a server that never saw the run', async () => {
    const durableAgent = makeDurable('abort-thread-cold');
    const publish = vi.spyOn(durableAgent.pubsub, 'publish');
    const leaseOwner = vi
      .spyOn(agentThreadStreamRuntime, 'getThreadLeaseOwnerRunId')
      .mockResolvedValue('run-on-another-server');
    try {
      await expect(
        durableAgent.__abortThreadStreamAcrossProcesses({ threadId: 'cold-t', resourceId: 'cold-r' }),
      ).resolves.toBe(true);
      expect(abortRequestsFor(publish, 'run-on-another-server')).toHaveLength(1);
    } finally {
      leaseOwner.mockRestore();
    }
  });

  it('the thread-abort route leaves the lease owner alone when expectedRunId names another run', async () => {
    const durableAgent = makeDurable('abort-thread-cold-stale');
    const publish = vi.spyOn(durableAgent.pubsub, 'publish');
    const leaseOwner = vi
      .spyOn(agentThreadStreamRuntime, 'getThreadLeaseOwnerRunId')
      .mockResolvedValue('run-on-another-server');
    try {
      await expect(
        durableAgent.__abortThreadStreamAcrossProcesses({
          threadId: 'cold-t',
          resourceId: 'cold-r',
          expectedRunId: 'an-earlier-run',
        }),
      ).resolves.toBe(false);
      expect(abortRequestsFor(publish, 'run-on-another-server')).toHaveLength(0);
    } finally {
      leaseOwner.mockRestore();
    }
  });

  it('abortThreadStream publishes nothing when expectedRunId does not match the active run', async () => {
    const durableAgent = makeDurable('abort-thread-stale');
    const publish = vi.spyOn(durableAgent.pubsub, 'publish');
    const threadId = 'abort-thread-stale-t';
    const resourceId = 'abort-thread-stale-r';
    const { result, sendSpy } = await startThreadRun(durableAgent, threadId, resourceId);

    try {
      expect(durableAgent.abortThreadStream({ threadId, resourceId, expectedRunId: 'some-other-run' })).toBe(false);
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(abortRequestsFor(publish, result.runId)).toHaveLength(0);
      expect(globalRunRegistry.get(result.runId)?.abortController?.signal.aborted).toBe(false);
    } finally {
      result.cleanup();
      sendSpy.mockRestore();
    }
  });

  it('abortThreadStream returns false and publishes nothing for a thread without an active run', async () => {
    const durableAgent = makeDurable('abort-thread-idle');
    const publish = vi.spyOn(durableAgent.pubsub, 'publish');

    expect(durableAgent.abortThreadStream({ threadId: 'idle-t', resourceId: 'idle-r' })).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(publish.mock.calls.filter(([topic]: any[]) => String(topic).startsWith('agent.control.'))).toHaveLength(0);
  });

  // #26538: the step worker may be another process, so an external abortSignal
  // must publish the abort request just like result.abort().
  it('an external abortSignal asks the worker to abort the run', async () => {
    const durableAgent = makeDurable('abort-external-signal');
    const publish = vi.spyOn(durableAgent.pubsub, 'publish');
    const sendSpy = vi.spyOn(inngest as any, 'send').mockResolvedValue(undefined as any);
    const external = new AbortController();
    const result = await durableAgent.stream([{ role: 'user', content: 'hi' }], { abortSignal: external.signal });

    try {
      expect(abortRequestsFor(publish, result.runId)).toHaveLength(0);
      external.abort(new Error('external-cancel'));
      expect(globalRunRegistry.get(result.runId)?.abortSignal?.aborted).toBe(true);
      await vi.waitFor(() => expect(abortRequestsFor(publish, result.runId)).toHaveLength(1));
    } finally {
      result.cleanup();
      sendSpy.mockRestore();
    }
  });

  it('abortRunStream asks the worker to abort a run this process does not know', async () => {
    const durableAgent = makeDurable('abort-run-remote');
    const publish = vi.spyOn(durableAgent.pubsub, 'publish');
    const runId = 'abort-run-remote-run';

    expect(typeof durableAgent.abortRunStream(runId)).toBe('boolean');
    await vi.waitFor(() => expect(abortRequestsFor(publish, runId)).toHaveLength(1));
  });

  it('abortRunStream flips the local controller of a run started here and reports it aborted', async () => {
    const durableAgent = makeDurable('abort-run-local');
    const publish = vi.spyOn(durableAgent.pubsub, 'publish');
    const { result, sendSpy } = await startThreadRun(durableAgent, 'abort-run-local-t', 'abort-run-local-r');

    try {
      const controller = globalRunRegistry.get(result.runId)?.abortController;
      expect(durableAgent.abortRunStream(result.runId)).toBe(true);
      expect(controller?.signal.aborted).toBe(true);
      await vi.waitFor(() => expect(abortRequestsFor(publish, result.runId)).toHaveLength(1));
    } finally {
      result.cleanup();
      sendSpy.mockRestore();
    }
  });

  it("abortRunStream never aborts another Mastra instance's run with the same runId", async () => {
    const durableAgent = makeDurable('abort-run-other-app');
    new Mastra({ agents: { mine: durableAgent as any }, storage: new InMemoryStore(), logger: false });
    const runId = 'abort-run-other-app-run';
    const otherController = new AbortController();
    globalRunRegistry.set(runId, { mastra: new Mastra({ logger: false }), abortController: otherController } as any);

    try {
      expect(durableAgent.abortRunStream(runId)).toBe(false);
      expect(otherController.signal.aborted).toBe(false);
    } finally {
      globalRunRegistry.delete(runId);
    }
  });

  it('does not throw when publishing the abort request fails', async () => {
    const durableAgent = makeDurable('abort-run-publish-fails');
    vi.spyOn(durableAgent.pubsub, 'publish').mockRejectedValue(new Error('transport down'));

    expect(() => durableAgent.abortRunStream('abort-run-publish-fails-run')).not.toThrow();
    await new Promise(resolve => setTimeout(resolve, 10));
  });
});

describe('background task finished while untilIdle is open (#29785)', () => {
  const inngest = new Inngest({
    id: 'create-inngest-agent-bg-notify',
    baseUrl: `http://localhost:${INNGEST_PORT}`,
  });

  function makeRegistered(id: string) {
    const storage = new InMemoryStore();
    const durableAgent = createInngestAgent({
      agent: new Agent({
        id,
        name: id,
        instructions: 'Test',
        model: createMockModel() as any,
        memory: new Memory({ storage }),
      }),
      inngest,
    });
    (durableAgent.pubsub as any).inner = new EventEmitterPubSub();
    const mastra = new Mastra({
      agents: { [id]: durableAgent as any },
      storage,
      backgroundTasks: { enabled: true },
      logger: false,
    });
    // The durable tool-call step resolves the owner like this before notifying it.
    const owner = Object.values(mastra.listAgents()).find(a => a.id === id) as any;
    return { durableAgent, owner };
  }

  function finishedTask(threadId: string, resourceId: string) {
    return {
      threadId,
      resourceId,
      taskId: 'task-1',
      toolCallId: 'call-1',
      toolName: 'brew',
      status: 'completed' as const,
    };
  }

  it('does not wake the thread when an untilIdle stream is open for it', async () => {
    const { durableAgent, owner } = makeRegistered('bg-notify-open');
    const sendSpy = vi.spyOn(inngest as any, 'send').mockResolvedValue(undefined as any);
    const signalSpy = vi.spyOn(durableAgent.agent, 'sendSignal');
    const threadId = 'bg-notify-open-t';
    const resourceId = 'bg-notify-open-r';

    const result = await durableAgent.stream([{ role: 'user', content: 'hi' }], {
      untilIdle: true,
      memory: { thread: threadId, resource: resourceId },
    } as any);
    try {
      await vi.waitFor(() => expect(owner.__untilIdleHandlesBackgroundTask(threadId, resourceId, 'probe')).toBe(true));

      await owner.__notifyBackgroundTaskFinished(finishedTask(threadId, resourceId));

      expect(signalSpy).not.toHaveBeenCalled();
    } finally {
      (result as any).cleanup?.();
      durableAgent.abortThreadStream({ threadId, resourceId, localOnly: true } as any);
      sendSpy.mockRestore();
    }
  });

  it('still wakes the thread when no untilIdle stream is open', async () => {
    const { durableAgent, owner } = makeRegistered('bg-notify-idle');
    const signalSpy = vi.spyOn(durableAgent.agent, 'sendSignal').mockReturnValue({
      signal: { id: 'sig-1' },
      accepted: Promise.resolve({ action: 'woke' }),
    } as any);

    expect(owner.__untilIdleHandlesBackgroundTask('bg-notify-idle-t', 'bg-notify-idle-r', 'task-1')).toBe(false);
    await owner.__notifyBackgroundTaskFinished(finishedTask('bg-notify-idle-t', 'bg-notify-idle-r'));

    expect(signalSpy).toHaveBeenCalledTimes(1);
    expect(signalSpy.mock.calls[0]?.[0]).toMatchObject({ type: 'notification', tagName: 'background-task' });
    expect(signalSpy.mock.calls[0]?.[1]).toMatchObject({
      threadId: 'bg-notify-idle-t',
      resourceId: 'bg-notify-idle-r',
    });
  });
});
