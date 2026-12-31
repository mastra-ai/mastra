/**
 * Tests for `DurableAgent.recover(runId)` — the single-run streamable
 * counterpart to `recoverActiveRuns()` (issue #19056 follow-up).
 *
 * These pin down the recover-single-run contract: rebuild the run's
 * non-serializable state from the persisted workflow snapshot, re-subscribe
 * to the pubsub topic, and re-drive the workflow in the background so
 * callers get a live stream + can attach via `observe()`.
 *
 * The durable workflow is stubbed so we can drive terminals deterministically
 * without spinning up the full agentic loop. Snapshot cleanup is validated
 * end-to-end against the in-memory workflow storage.
 */

import type { LanguageModelV2 } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import type { PubSub } from '../../../events/pubsub';
import { noopLogger } from '../../../logger/noop-logger';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import type { ObservabilityEntrypoint, ObservabilityInstance } from '../../../observability';
import { InMemoryStore } from '../../../storage';
import { createTool } from '../../../tools';
import type { WorkflowRunState, WorkflowRunStatus } from '../../../workflows/types';
import { Agent } from '../../agent';
import { agentThreadStreamRuntime } from '../../thread-stream-runtime';
import { AGENT_STREAM_TOPIC, AgentStreamEventTypes, DurableStepIds } from '../constants';
import { createDurableAgent } from '../create-durable-agent';
import { createEventedAgent } from '../create-evented-agent';
import type { DurableAgent } from '../durable-agent';
import { DefaultAgentExecutionEngine } from '../execution-engine';
import {
  EXECUTION_LEASE_RENEW_INTERVAL_MS,
  EXECUTION_LEASE_TTL_MS,
  EXECUTION_SUPERSEDED_ERROR_ID,
  ExecutionFence,
  RUN_ACTIVE_ERROR_ID,
} from '../execution-fence';
import { globalRunRegistry } from '../run-registry';
import { emitChunkEvent, emitFinishEvent } from '../stream-adapter';
import type { SerializableModelListEntry } from '../types';
import { serializeModelList } from '../utils/serialize-state';
import { MAP_FINAL_OUTPUT_STEP_ID } from '../workflows/durable-loop-builder';

/** Builds the persisted workflow state used to exercise durable recovery paths. */
function makeSnapshot(
  runId: string,
  status: WorkflowRunStatus,
  agentId: string,
  requestContextEntries: Record<string, unknown> = { userId: 'u-1' },
  modelList?: SerializableModelListEntry[],
): WorkflowRunState {
  return {
    runId,
    status,
    value: {},
    context: {
      input: {
        __workflowKind: 'durable-agent',
        runId,
        agentId,
        messageListState: { memoryInfo: { threadId: 't', resourceId: 'r' } },
        requestContextEntries,
        modelConfig: { provider: 'mock', modelId: 'mock-v1' },
        ...(modelList ? { modelList } : {}),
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
  } as WorkflowRunState;
}

function makeMockModel(modelId?: string): LanguageModelV2 {
  return new MockLanguageModelV2({
    ...(modelId ? { modelId } : {}),
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: 'text-delta', textDelta: 'ok' },
        { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1 } },
      ]),
      rawCall: { rawPrompt: null, rawSettings: {} },
    }),
  }) as unknown as LanguageModelV2;
}

function createDurableWithStore(
  agentId: string,
  store = new InMemoryStore(),
  pubsub?: PubSub,
  /** Auto-cleanup grace period; tests that drain the timer pass a short one. */
  cleanupTimeoutMs?: number,
) {
  const baseAgent = new Agent({
    id: agentId,
    name: agentId,
    instructions: 'x',
    model: makeMockModel(),
  });
  const agent = createDurableAgent({
    agent: baseAgent,
    pubsub,
    ...(pubsub ? { cache: false } : {}),
    ...(cleanupTimeoutMs === undefined ? {} : { cleanupTimeoutMs }),
  });
  void new Mastra({
    agents: { [agentId]: agent as any },
    storage: store,
    ...(pubsub ? { pubsub } : {}),
  });
  return { agent, store };
}

/** Persists matching outer and inner workflow snapshots for a recoverable run. */
async function seed(
  store: InMemoryStore,
  runId: string,
  status: WorkflowRunStatus,
  agentId: string,
  requestContextEntries?: Record<string, unknown>,
  modelList?: SerializableModelListEntry[],
) {
  const workflows = (await store.getStore('workflows'))!;
  await workflows.persistWorkflowSnapshot({
    workflowName: DurableStepIds.AGENTIC_LOOP,
    runId,
    resourceId: 'r',
    snapshot: makeSnapshot(runId, status, agentId, requestContextEntries, modelList),
  });
  await workflows.persistWorkflowSnapshot({
    workflowName: DurableStepIds.AGENTIC_EXECUTION,
    runId,
    resourceId: 'r',
    snapshot: makeSnapshot(runId, status, agentId, requestContextEntries, modelList),
  });
}

/**
 * Stub the durable workflow so `restart()` is observable without spinning up
 * the full agentic loop. Returns handles so tests can inspect the call and
 * drive terminals deterministically.
 */
function stubWorkflow(agent: DurableAgent, terminalStatus: WorkflowRunStatus) {
  const deleteWorkflowRunById = vi.fn(async () => {});
  const restart = vi.fn(async () => ({ status: terminalStatus }));
  const createRun = vi.fn(async ({ runId }: { runId: string }) => ({ restart, runId }));
  const fakeWorkflow = { createRun, restart, deleteWorkflowRunById };
  vi.spyOn(agent, 'getWorkflow').mockReturnValue(fakeWorkflow as any);
  return { deleteWorkflowRunById, createRun, restart };
}

async function readSnapshot(store: InMemoryStore, workflowName: string, runId: string) {
  const workflows = (await store.getStore('workflows'))!;
  return workflows.getWorkflowRunById({ runId, workflowName });
}

async function readThreadRun(stream: AsyncIterable<any>) {
  let runId: string | undefined;
  let text = '';
  for await (const part of stream) {
    runId ??= part.runId;
    if (part.type === 'text-delta') text += part.payload.text;
    if (part.type === 'finish' || part.type === 'error' || part.type === 'abort') {
      return { runId, text, terminal: part.type };
    }
  }
  throw new Error('Thread subscription ended without a terminal event');
}

describe('Durable snapshot ownership across storage reads', () => {
  it.each(['recover', 'saved context'] as const)(
    '%s rejects a snapshot belonging to the previous identity',
    async reader => {
      const store = new InMemoryStore();
      const workflows = (await store.getStore('workflows'))!;
      await seed(store, 'changed-owner', 'running', 'agent-A');
      const identity = { id: 'agent-A', name: 'Agent A' };
      const engine = new DefaultAgentExecutionEngine(identity.id);

      // Both readers must check ownership after the asynchronous storage read.
      if (reader === 'recover') {
        const result = engine.loadRecoverableSnapshot(workflows, 'changed-owner', identity);
        identity.id = 'agent-B';
        await expect(result).rejects.toMatchObject({ id: 'DURABLE_AGENT_RECOVER_AGENT_MISMATCH' });
      } else {
        const result = engine.loadSuspendedRequestContextValue(workflows, 'changed-owner', identity, 'userId');
        identity.id = 'agent-B';
        expect(await result).toBeUndefined();
      }
    },
  );

  it.each(['recover', 'saved context'] as const)(
    '%s accepts a snapshot belonging to the current identity',
    async reader => {
      const store = new InMemoryStore();
      const workflows = (await store.getStore('workflows'))!;
      await seed(store, 'current-owner', 'running', 'agent-B');
      const identity = { id: 'agent-A', name: 'Agent A' };
      const engine = new DefaultAgentExecutionEngine(identity.id);

      if (reader === 'recover') {
        const result = engine.loadRecoverableSnapshot(workflows, 'current-owner', identity);
        identity.id = 'agent-B';
        expect((await result).workflowInput.agentId).toBe('agent-B');
      } else {
        const result = engine.loadSuspendedRequestContextValue(workflows, 'current-owner', identity, 'userId');
        identity.id = 'agent-B';
        expect(await result).toBe('u-1');
      }
    },
  );

  it('reports the current name when a snapshot is missing', async () => {
    const store = new InMemoryStore();
    const workflows = (await store.getStore('workflows'))!;
    const identity = { id: 'agent-A', name: 'Agent A' };
    const engine = new DefaultAgentExecutionEngine(identity.id);
    const result = engine.loadRecoverableSnapshot(workflows, 'missing', identity);
    identity.name = 'Renamed agent';
    await expect(result).rejects.toMatchObject({ details: { agentName: 'Renamed agent' } });
  });
});

describe('DurableAgent.recover(runId)', () => {
  let agent: DurableAgent;
  let store: InMemoryStore;

  beforeEach(() => {
    ({ agent, store } = createDurableWithStore('agent-A'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('rehydrates the run registry with memory + messageList so terminal steps can flush', async () => {
    await seed(store, 'run-1', 'running', 'agent-A');
    stubWorkflow(agent, 'success');

    const { cleanup } = await agent.recover('run-1');

    const entry = globalRunRegistry.get('run-1');
    expect(entry).toBeDefined();
    expect(entry?.agentId).toBe(agent.id);
    expect(agent.runRegistry.get('run-1')?.agentId).toBe(agent.id);
    expect(entry?.messageList).toBeDefined();
    expect(entry?.requestContext?.get?.('userId')).toBe('u-1');

    // The workflow settlement promise is parked on the registry entry so
    // recoverActiveRuns() can await it. Bulk callers rely on this contract.
    expect(entry?.workflowExecution).toBeInstanceOf(Promise);

    await entry?.workflowExecution;
    cleanup();
  });

  it('logs recovery history failures to the logger installed while the lookup was pending', async () => {
    const pubsub = new EventEmitterPubSub();
    const recovery = createDurableWithStore('logger-recovery', new InMemoryStore(), pubsub);
    const previousWarn = vi.fn();
    const currentWarn = vi.fn();
    const mastra = new Mastra({
      agents: { agent: recovery.agent as any },
      storage: recovery.store,
      pubsub,
      logger: { ...noopLogger, warn: previousWarn },
    });
    const runId = 'run-logger-recovery';
    await seed(recovery.store, runId, 'running', recovery.agent.id);
    const workflows = (await recovery.store.getStore('workflows'))!;
    const snapshot = makeSnapshot(runId, 'running', recovery.agent.id);
    snapshot.context.input.iterationCount = 0;
    await workflows.persistWorkflowSnapshot({
      workflowName: DurableStepIds.AGENTIC_EXECUTION,
      runId,
      resourceId: 'r',
      snapshot,
    });
    stubWorkflow(recovery.agent, 'success');
    const lookupStarted = Promise.withResolvers<void>();
    const history = Promise.withResolvers<never>();
    vi.spyOn(pubsub, 'getHistory').mockImplementationOnce(() => {
      lookupStarted.resolve();
      return history.promise;
    });
    const recovering = recovery.agent.recover(runId);
    await lookupStarted.promise;
    mastra.setLogger({ logger: { ...noopLogger, warn: currentWarn } });
    const error = new Error('history unavailable');
    history.reject(error);
    const recovered = await recovering;
    await globalRunRegistry.get(runId)?.workflowExecution;
    recovered.cleanup();

    const warning = `[DurableAgent] recover(${runId}) couldn't locate the uncheckpointed stream tail`;
    expect(currentWarn).toHaveBeenCalledWith(warning, { error });
    expect(previousWarn).not.toHaveBeenCalledWith(warning, { error });
  });

  it('restores the agent tools so the recovered model step is offered them (#25890)', async () => {
    const lookup = createTool({ id: 'lookup', description: 'lookup', execute: async () => ({ ok: true }) });
    const baseAgent = new Agent({
      id: 'agent-T',
      name: 'agent-T',
      instructions: 'x',
      model: makeMockModel(),
      tools: { lookup },
    });
    const toolAgent = createDurableAgent({ agent: baseAgent });
    const toolStore = new InMemoryStore();
    void new Mastra({ agents: { 'agent-T': toolAgent as any }, storage: toolStore });
    await seed(toolStore, 'run-tools', 'running', 'agent-T');
    stubWorkflow(toolAgent, 'success');

    const { cleanup } = await toolAgent.recover('run-tools');

    expect(Object.keys(globalRunRegistry.get('run-tools')?.tools ?? {})).toContain('lookup');

    await globalRunRegistry.get('run-tools')?.workflowExecution;
    cleanup();
  });

  it('marks a recovered run with call-time toolsets as a placeholder so tools are rebuilt and checked', async () => {
    const workflows = (await store.getStore('workflows'))!;
    for (const workflowName of [DurableStepIds.AGENTIC_LOOP, DurableStepIds.AGENTIC_EXECUTION]) {
      const snapshot = makeSnapshot('run-toolsets', 'running', 'agent-A');
      (snapshot.context.input as any).options = { toolsetToolNames: ['shout'] };
      await workflows.persistWorkflowSnapshot({ workflowName, runId: 'run-toolsets', resourceId: 'r', snapshot });
    }
    stubWorkflow(agent, 'success');

    const withToolsets = await agent.recover('run-toolsets');
    expect(globalRunRegistry.get('run-toolsets')?.isPlaceholder).toBe(true);
    await globalRunRegistry.get('run-toolsets')?.workflowExecution;
    withToolsets.cleanup();

    const control = createDurableWithStore('agent-A');
    await seed(control.store, 'run-no-toolsets', 'running', 'agent-A');
    stubWorkflow(control.agent, 'success');
    const withoutToolsets = await control.agent.recover('run-no-toolsets');
    expect(globalRunRegistry.get('run-no-toolsets')?.isPlaceholder).toBe(false);
    await globalRunRegistry.get('run-no-toolsets')?.workflowExecution;
    withoutToolsets.cleanup();
  });

  it('rehydrates signal draining for signals delivered after recovery', async () => {
    const runId = 'run-recovered-signal';
    await seed(store, runId, 'running', 'agent-A');
    stubWorkflow(agent, 'success');

    const recovered = await agent.recover(runId);
    const signalResult = agent.sendSignal(
      { type: 'user-message', contents: 'after restart' },
      { runId, resourceId: 'r', threadId: 't' },
    );

    await expect(signalResult.accepted).resolves.toEqual({ action: 'deliver', runId });
    const drainPendingSignals = globalRunRegistry.get(runId)?.drainPendingSignals;
    expect(drainPendingSignals).toBeTypeOf('function');
    expect(drainPendingSignals?.('pending')).toEqual([
      expect.objectContaining({ type: 'user', contents: 'after restart' }),
    ]);

    await globalRunRegistry.get(runId)?.workflowExecution;
    recovered.cleanup();
  });

  // A run started where its signals stay in memory, recovered by a process whose evented agent would store them.
  it('keeps signals of a recovered run where the run started keeping them', async () => {
    const eventedStore = new InMemoryStore();
    const evented = createEventedAgent({
      agent: new Agent({
        id: 'agent-E',
        name: 'agent-E',
        instructions: 'x',
        model: makeMockModel(),
        memory: new MockMemory({ storage: eventedStore }),
      }),
      pubsub: new EventEmitterPubSub(),
    });
    void new Mastra({ agents: { 'agent-E': evented as any }, storage: eventedStore, logger: false });
    const runId = 'run-recovered-map-signal';
    // The seeded run input carries no `signalsStored`, as a run that keeps its signals in memory.
    await seed(eventedStore, runId, 'running', 'agent-E');
    // A run on a thread starts only once its thread is saved, so its thread exists when it is recovered.
    await eventedStore.stores.memory!.saveThread({
      thread: { id: 't', resourceId: 'r', title: 't', createdAt: new Date(), updatedAt: new Date() },
    });
    stubWorkflow(evented as unknown as DurableAgent, 'success');

    const recovered = await evented.recover(runId);
    const signalResult = evented.sendSignal(
      { type: 'user-message', contents: 'after restart' },
      { runId, resourceId: 'r', threadId: 't' },
    );

    await expect(signalResult.accepted).resolves.toEqual({ action: 'deliver', runId });
    expect(globalRunRegistry.get(runId)?.drainPendingSignals?.('pending')).toEqual([
      expect.objectContaining({ type: 'user', contents: 'after restart' }),
    ]);
    expect(await eventedStore.stores.memory!.listPendingSignals({ threadId: 't' })).toEqual([]);

    await globalRunRegistry.get(runId)?.workflowExecution;
    recovered.cleanup();
  });

  it("replaces a snapshotted parent memory context with the recovered run's persisted context", async () => {
    const runId = 'run-recovered-context';
    const recoveredContexts: unknown[] = [];
    const baseAgent = new Agent({
      id: 'agent-recovered-context',
      name: 'Recovered Context Agent',
      instructions: 'x',
      model: makeMockModel(),
      outputProcessors: ({ requestContext }) => {
        recoveredContexts.push(requestContext.get('MastraMemory'));
        return [];
      },
    });
    const recoveryStore = new InMemoryStore();
    const recoveryAgent = createDurableAgent({ agent: baseAgent });
    new Mastra({ agents: { recoveredContext: recoveryAgent as any }, storage: recoveryStore, logger: false });
    await seed(recoveryStore, runId, 'running', recoveryAgent.id, {
      userId: 'u-1',
      MastraMemory: { thread: { id: 'parent-thread' }, resourceId: 'parent-resource' },
    });

    stubWorkflow(recoveryAgent, 'success');

    const recovered = await recoveryAgent.recover(runId);
    await globalRunRegistry.get(runId)?.workflowExecution;

    expect(recoveredContexts).toContainEqual({
      thread: { id: 't' },
      resourceId: 'r',
      memoryConfig: undefined,
    });
    recovered.cleanup();
  });

  it('re-reads the authoritative snapshot after acquiring recovery ownership', async () => {
    const runId = 'run-fresh-snapshot';
    await seed(store, runId, 'running', 'agent-A');
    const workflows = (await store.getStore('workflows'))!;
    const getWorkflowRunById = workflows.getWorkflowRunById.bind(workflows);
    let loopSnapshotReads = 0;
    vi.spyOn(workflows, 'getWorkflowRunById').mockImplementation(async args => {
      const persisted = await getWorkflowRunById(args);
      if (args.workflowName !== DurableStepIds.AGENTIC_LOOP || !persisted || ++loopSnapshotReads !== 2) {
        return persisted;
      }
      const claimedSnapshot = makeSnapshot(runId, 'running', 'agent-A');
      (claimedSnapshot.context.input as any).requestContextEntries = { userId: 'u-2' };
      return { ...persisted, snapshot: claimedSnapshot };
    });
    stubWorkflow(agent, 'success');

    const recovered = await agent.recover(runId);
    const entry = globalRunRegistry.get(runId);

    expect(loopSnapshotReads).toBe(2);
    expect(entry?.requestContext?.get?.('userId')).toBe('u-2');
    await entry?.workflowExecution;
    recovered.cleanup();
  });

  it('re-subscribes to the pubsub topic and returns a live fullStream', async () => {
    await seed(store, 'run-stream', 'running', 'agent-A');
    stubWorkflow(agent, 'success');

    const result = await agent.recover('run-stream');
    expect(result.runId).toBe('run-stream');
    expect(result.threadId).toBe('t');
    expect(result.resourceId).toBe('r');
    expect(result.fullStream).toBeDefined();
    expect(typeof result.abort).toBe('function');

    // Drain the stream without asserting on chunks — the stub does not
    // publish any events. Cleanup detaches the pubsub subscription so the
    // stream terminates immediately.
    await globalRunRegistry.get('run-stream')?.workflowExecution;
    result.cleanup();
  });

  it('announces a recovered run to a fresh thread subscriber before replaying output', async () => {
    const runId = 'run-thread-reconnect';
    await seed(store, runId, 'running', 'agent-A');

    const restart = vi.fn(async () => {
      await emitChunkEvent(agent.pubsub, runId, {
        type: 'text-delta',
        runId,
        from: 'AGENT',
        payload: { text: 'recovered output' },
      } as any);
      await emitFinishEvent(agent.pubsub, runId, {
        output: { text: 'recovered output', steps: [] },
        stepResult: { reason: 'stop' },
      } as any);
      return { status: 'success' as const };
    });
    const createRun = vi.fn(async () => ({ restart, runId }));
    const deleteWorkflowRunById = vi.fn(async () => {});
    vi.spyOn(agent, 'getWorkflow').mockReturnValue({ createRun, restart, deleteWorkflowRunById } as any);

    const subscription = await agent.subscribeToThread({ threadId: 't', resourceId: 'r' });
    const threadRun = readThreadRun(subscription.stream);
    const recovered = await agent.recover(runId);

    await expect(threadRun).resolves.toEqual({
      runId,
      text: 'recovered output',
      terminal: 'finish',
    });

    await globalRunRegistry.get(runId)?.workflowExecution;
    recovered.cleanup();
    subscription.unsubscribe();
  });

  // COR-1308: the persisted structured output schema is plain JSON Schema, so
  // recovery has to rebuild the live option or the object result is dropped.
  it('restores structured output so a recovered run still returns its object', async () => {
    const runId = 'run-recovered-structured-output';
    await seed(store, runId, 'running', 'agent-A');
    const workflows = (await store.getStore('workflows'))!;
    for (const workflowName of [DurableStepIds.AGENTIC_LOOP, DurableStepIds.AGENTIC_EXECUTION]) {
      const snapshot = makeSnapshot(runId, 'running', 'agent-A');
      (snapshot.context.input as any).options = {
        structuredOutput: {
          schema: {
            type: 'object',
            properties: { name: { type: 'string' }, age: { type: 'number' } },
            required: ['name', 'age'],
            additionalProperties: false,
          },
        },
      };
      await workflows.persistWorkflowSnapshot({ workflowName, runId, resourceId: 'r', snapshot });
    }

    const restart = vi.fn(async () => {
      await emitChunkEvent(agent.pubsub, runId, {
        type: 'text-delta',
        runId,
        from: 'AGENT',
        payload: { id: 'text-1', text: '{"name":"Ada","age":36}' },
      } as any);
      await emitFinishEvent(agent.pubsub, runId, {
        output: { text: '{"name":"Ada","age":36}', steps: [] },
        stepResult: { reason: 'stop' },
      } as any);
      return { status: 'success' as const };
    });
    const createRun = vi.fn(async () => ({ restart, runId }));
    const deleteWorkflowRunById = vi.fn(async () => {});
    vi.spyOn(agent, 'getWorkflow').mockReturnValue({ createRun, restart, deleteWorkflowRunById } as any);

    const recovered = await agent.recover(runId);

    await expect(recovered.output.object).resolves.toEqual({ name: 'Ada', age: 36 });
    await globalRunRegistry.get(runId)?.workflowExecution;
    recovered.cleanup();
  });

  it('keeps the recovered broadcast when the run suspends and resumes again', async () => {
    const runId = 'recovered-continuation';
    await seed(store, runId, 'running', 'agent-A');
    const publish = vi.spyOn(agent.getPubSub(), 'publish');
    const restart = vi.fn(async () => {
      await emitChunkEvent(agent.pubsub, runId, {
        type: 'tool-call-suspended',
        runId,
        from: 'AGENT',
        payload: { toolCallId: 'call-1', toolName: 'read_page', args: {}, suspendPayload: {} },
      } as any);
      return { status: 'suspended' as const };
    });
    const resume = vi.fn(async () => {
      await emitChunkEvent(agent.pubsub, runId, {
        type: 'text-delta',
        runId,
        from: 'AGENT',
        payload: { text: 'one recovered answer' },
      } as any);
      await emitFinishEvent(agent.pubsub, runId, {
        output: { text: 'one recovered answer', steps: [] },
        stepResult: { reason: 'stop' },
      } as any);
      return { status: 'success' as const };
    });
    vi.spyOn(agent, 'getWorkflow').mockReturnValue({
      createRun: vi.fn(async () => ({ restart, resume, runId })),
      deleteWorkflowRunById: vi.fn(async () => {}),
    } as any);
    const subscription = await agent.subscribeToThread({ threadId: 't', resourceId: 'r' });
    const parts: any[] = [];
    const reading = (async () => {
      for await (const part of subscription.stream) parts.push(part);
    })();
    const recovered = await agent.recover(runId);
    await globalRunRegistry.get(runId)?.workflowExecution;
    await vi.waitFor(() => expect(parts.some(part => part.type === 'tool-call-suspended')).toBe(true));
    const resumed = await agent.resume(runId, {}, { toolCallId: 'call-1' });
    await vi.waitFor(() => expect(parts.some(part => part.type === 'finish')).toBe(true));
    expect(publish.mock.calls.filter(([, event]) => event.type === 'run-registered')).toHaveLength(1);
    expect(parts.filter(part => part.type === 'text-delta').map(part => part.payload.text)).toEqual([
      'one recovered answer',
    ]);
    expect(resume).toHaveBeenCalledOnce();
    subscription.unsubscribe();
    await reading;
    resumed.cleanup();
    recovered.cleanup();
  });

  describe('closeOnSuspend (#26463)', () => {
    const mockSuspendingRestart = (runId: string) => {
      const restart = vi.fn(async () => {
        await emitChunkEvent(agent.pubsub, runId, {
          type: 'tool-call-approval',
          runId,
          from: 'AGENT',
          payload: { toolCallId: 'call-1', toolName: 'issue-refund', args: {} },
        } as any);
        return { status: 'suspended' as const };
      });
      vi.spyOn(agent, 'getWorkflow').mockReturnValue({
        createRun: vi.fn(async () => ({ restart, runId })),
        deleteWorkflowRunById: vi.fn(async () => {}),
      } as any);
    };

    it('closes the recovered fullStream when the run suspends', async () => {
      const runId = 'recover-close-on-suspend';
      await seed(store, runId, 'running', 'agent-A');
      mockSuspendingRestart(runId);
      const deleteSnapshots = vi.spyOn(agent, 'deleteRunSnapshots');

      const recovered = await agent.recover(runId, { closeOnSuspend: true });
      const types: string[] = [];
      for await (const chunk of recovered.fullStream) types.push(chunk.type);

      expect(types).toContain('tool-call-approval');
      expect(deleteSnapshots).not.toHaveBeenCalled();
      recovered.cleanup();
    });

    it('keeps the recovered fullStream open across suspension by default', async () => {
      const runId = 'recover-default-open';
      await seed(store, runId, 'running', 'agent-A');
      mockSuspendingRestart(runId);

      const recovered = await agent.recover(runId);
      const reader = recovered.fullStream.getReader();
      const types: string[] = [];
      const drained = (async () => {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return 'closed';
          types.push(value.type);
        }
      })();
      await globalRunRegistry.get(runId)?.workflowExecution;
      await vi.waitFor(() => expect(types).toContain('tool-call-approval'));
      const outcome = await Promise.race([drained, new Promise(r => setTimeout(() => r('open'), 200))]);
      expect(outcome).toBe('open');
      reader.releaseLock();
      recovered.cleanup();
    });
  });

  it('refuses a concurrent recover() of a run this process is already recovering', async () => {
    const runId = 'run-concurrent-recovery';
    const sharedStore = new InMemoryStore();
    const sharedPubsub = new EventEmitterPubSub();
    const { agent: firstAgent } = createDurableWithStore('agent-race', sharedStore, sharedPubsub);
    const { agent: secondAgent } = createDurableWithStore('agent-race', sharedStore, sharedPubsub);
    await seed(sharedStore, runId, 'running', 'agent-race');

    let markRestartStarted!: () => void;
    const restartStarted = new Promise<void>(resolve => {
      markRestartStarted = resolve;
    });
    let releaseRestart!: () => void;
    const restartGate = new Promise<void>(resolve => {
      releaseRestart = resolve;
    });
    const firstRestart = vi.fn(async () => {
      markRestartStarted();
      await restartGate;
      return { status: 'suspended' as const };
    });
    const firstCreateRun = vi.fn(async () => ({ restart: firstRestart, runId }));
    vi.spyOn(firstAgent, 'getWorkflow').mockReturnValue({ createRun: firstCreateRun } as any);
    const secondWorkflow = stubWorkflow(secondAgent, 'success');
    const registerRun = vi.spyOn(agentThreadStreamRuntime, 'registerRun');
    let firstRecovery: Awaited<ReturnType<typeof firstAgent.recover>> | undefined;

    try {
      firstRecovery = await firstAgent.recover(runId);
      await restartStarted;

      await expect(secondAgent.recover(runId)).rejects.toMatchObject({
        id: 'DURABLE_AGENT_RECOVER_ALREADY_IN_PROGRESS',
      });
      expect(registerRun).toHaveBeenCalledTimes(1);
      expect(firstCreateRun).toHaveBeenCalledTimes(1);
      expect(secondWorkflow.createRun).not.toHaveBeenCalled();

      releaseRestart();
      await globalRunRegistry.get(runId)?.workflowExecution;
      firstRecovery.cleanup();
      firstRecovery = undefined;

      const secondRecovery = await secondAgent.recover(runId);
      await globalRunRegistry.get(runId)?.workflowExecution;
      expect(secondWorkflow.createRun).toHaveBeenCalledTimes(1);
      expect(registerRun).toHaveBeenCalledTimes(2);
      secondRecovery.cleanup();
    } finally {
      releaseRestart();
      await globalRunRegistry.get(runId)?.workflowExecution?.catch(() => {});
      firstRecovery?.cleanup();
      registerRun.mockRestore();
    }
  });

  it('fails closed without a ghost registration when another run owns the thread lease', async () => {
    const runId = 'run-thread-lease-conflict';
    const conflictStore = new InMemoryStore();
    const conflictPubsub = new EventEmitterPubSub();
    const { agent: conflictAgent } = createDurableWithStore('agent-thread-conflict', conflictStore, conflictPubsub);
    const publish = vi.spyOn(conflictPubsub, 'publish');
    await seed(conflictStore, runId, 'running', 'agent-thread-conflict');
    const workflow = stubWorkflow(conflictAgent, 'success');
    const threadKey = ['r', 't'].join('\u0000');
    await conflictPubsub.acquireLease(threadKey, 'other-run', 30_000);

    try {
      await expect(conflictAgent.recover(runId)).rejects.toThrow('thread lease is held by other-run');
      expect(workflow.createRun).not.toHaveBeenCalled();
      expect(globalRunRegistry.get(runId)).toBeUndefined();
      expect(conflictAgent.runRegistry.get(runId)).toBeUndefined();
      expect(agentThreadStreamRuntime.getThreadState({ threadId: 't', resourceId: 'r' }, conflictPubsub)).toBe('idle');
      expect(
        publish.mock.calls.filter(
          ([topic, event]) => topic === AGENT_STREAM_TOPIC(runId) && event.type === AgentStreamEventTypes.ERROR,
        ),
      ).toHaveLength(0);
      await expect(conflictPubsub.acquireLease(threadKey, 'probe-run', 30_000)).resolves.toMatchObject({
        acquired: false,
        owner: 'other-run',
      });
    } finally {
      await conflictPubsub.releaseLease(threadKey, 'other-run');
    }
  });

  it('refuses a suspended run without claiming it, and releases the claim when the run suspends during the claim', async () => {
    const runId = 'run-suspended';
    const workflows = (await store.getStore('workflows'))!;
    const publish = vi.spyOn(agent.getPubSub(), 'publish');
    await seed(store, runId, 'suspended', 'agent-A');
    const workflow = stubWorkflow(agent, 'success');

    await expect(agent.recover(runId)).rejects.toMatchObject({ id: 'DURABLE_AGENT_RECOVER_RUN_SUSPENDED' });
    expect(await workflows.getRunOwnership({ runId })).toBeNull();

    // The run suspends after recover() read it but before the claim lands.
    await seed(store, runId, 'running', 'agent-A');
    const claim = workflows.claimRunOwnership.bind(workflows);
    vi.spyOn(workflows, 'claimRunOwnership').mockImplementationOnce(async input => {
      await seed(store, runId, 'suspended', 'agent-A');
      return claim(input);
    });

    await expect(agent.recover(runId)).rejects.toMatchObject({ id: 'DURABLE_AGENT_RECOVER_RUN_SUSPENDED' });
    expect(workflow.createRun).not.toHaveBeenCalled();
    expect(globalRunRegistry.get(runId)).toBeUndefined();
    expect(ExecutionFence.getLocalActive(runId)).toBeUndefined();
    expect((await workflows.getRunOwnership({ runId }))?.live).toBe(false);
    // Nothing is left behind that would make the next recover() see the run as live or in progress.
    await expect(agent.recover(runId)).rejects.toMatchObject({ id: 'DURABLE_AGENT_RECOVER_RUN_SUSPENDED' });
    expect(
      publish.mock.calls.filter(
        ([topic, event]) => topic === AGENT_STREAM_TOPIC(runId) && event.type === AgentStreamEventTypes.ERROR,
      ),
    ).toHaveLength(0);
  });

  it('stays silent when the snapshot disappears during the recovery claim', async () => {
    const runId = 'run-snapshot-disappears';
    const workflows = (await store.getStore('workflows'))!;
    const publish = vi.spyOn(agent.getPubSub(), 'publish');
    await seed(store, runId, 'running', 'agent-A');
    const workflow = stubWorkflow(agent, 'success');
    const claim = workflows.claimRunOwnership.bind(workflows);
    vi.spyOn(workflows, 'claimRunOwnership').mockImplementationOnce(async input => {
      await workflows.deleteWorkflowRunById({ runId, workflowName: DurableStepIds.AGENTIC_LOOP });
      return claim(input);
    });

    await expect(agent.recover(runId)).rejects.toMatchObject({ id: 'DURABLE_AGENT_RECOVER_SNAPSHOT_NOT_FOUND' });

    expect(workflow.createRun).not.toHaveBeenCalled();
    expect(ExecutionFence.getLocalActive(runId)).toBeUndefined();
    expect((await workflows.getRunOwnership({ runId }))?.live).toBe(false);
    expect(
      publish.mock.calls.filter(
        ([topic, event]) => topic === AGENT_STREAM_TOPIC(runId) && event.type === AgentStreamEventTypes.ERROR,
      ),
    ).toHaveLength(0);
  });

  it('stays silent when the run becomes inactive during the recovery claim', async () => {
    const runId = 'run-becomes-inactive';
    const workflows = (await store.getStore('workflows'))!;
    const publish = vi.spyOn(agent.getPubSub(), 'publish');
    await seed(store, runId, 'running', 'agent-A');
    const workflow = stubWorkflow(agent, 'success');
    const claim = workflows.claimRunOwnership.bind(workflows);
    vi.spyOn(workflows, 'claimRunOwnership').mockImplementationOnce(async input => {
      await seed(store, runId, 'canceled', 'agent-A');
      return claim(input);
    });

    await expect(agent.recover(runId)).rejects.toMatchObject({ id: 'DURABLE_AGENT_RECOVER_RUN_NOT_ACTIVE' });

    expect(workflow.createRun).not.toHaveBeenCalled();
    expect(ExecutionFence.getLocalActive(runId)).toBeUndefined();
    expect((await workflows.getRunOwnership({ runId }))?.live).toBe(false);
    expect(
      publish.mock.calls.filter(
        ([topic, event]) => topic === AGENT_STREAM_TOPIC(runId) && event.type === AgentStreamEventTypes.ERROR,
      ),
    ).toHaveLength(0);
  });

  it('does not let an older cleanup remove a newer recovery of the same run', async () => {
    const runId = 'run-cleanup-generation';
    await seed(store, runId, 'running', 'agent-A');
    const firstRestart = vi.fn(async () => ({ status: 'suspended' as const }));
    const secondRestart = vi.fn(async () => ({ status: 'suspended' as const }));
    const createRun = vi
      .fn()
      .mockResolvedValueOnce({ restart: firstRestart, runId })
      .mockResolvedValueOnce({ restart: secondRestart, runId });
    vi.spyOn(agent, 'getWorkflow').mockReturnValue({ createRun } as any);

    const firstRecovery = await agent.recover(runId);
    await globalRunRegistry.get(runId)?.workflowExecution;

    const secondRecovery = await agent.recover(runId);
    const secondEntry = globalRunRegistry.get(runId);
    expect(secondEntry).toBeDefined();

    firstRecovery.cleanup();
    expect(globalRunRegistry.get(runId)).toBe(secondEntry);
    expect(agent.runRegistry.get(runId)).toBe(secondEntry);

    await secondEntry?.workflowExecution;
    expect(firstRestart).toHaveBeenCalledTimes(1);
    expect(secondRestart).toHaveBeenCalledTimes(1);
    secondRecovery.cleanup();
  });

  it('keeps the recovered run going through a transient execution-lease renewal error', async () => {
    vi.useFakeTimers();
    const runId = 'run-renewal-retry';
    const retryStore = new InMemoryStore();
    const retryPubsub = new EventEmitterPubSub();
    const workflows = (await retryStore.getStore('workflows'))!;
    const actualRenew = workflows.renewRunOwnership.bind(workflows);
    let rejectFirstRenewal = true;
    const renewRunOwnership = vi.spyOn(workflows, 'renewRunOwnership').mockImplementation(async input => {
      if (rejectFirstRenewal) {
        rejectFirstRenewal = false;
        throw new Error('temporary storage error');
      }
      return actualRenew(input);
    });
    const { agent: retryAgent } = createDurableWithStore('agent-renewal', retryStore, retryPubsub);
    await seed(retryStore, runId, 'running', 'agent-renewal');

    let markRestartStarted!: () => void;
    const restartStarted = new Promise<void>(resolve => {
      markRestartStarted = resolve;
    });
    let releaseRestart!: () => void;
    const restartGate = new Promise<void>(resolve => {
      releaseRestart = resolve;
    });
    const restart = vi.fn(async () => {
      markRestartStarted();
      await restartGate;
      return { status: 'suspended' as const };
    });
    vi.spyOn(retryAgent, 'getWorkflow').mockReturnValue({
      createRun: vi.fn(async () => ({ restart, runId })),
    } as any);
    let recovery: Awaited<ReturnType<typeof retryAgent.recover>> | undefined;

    try {
      recovery = await retryAgent.recover(runId);
      await restartStarted;
      const fence = ExecutionFence.getLocalActive(runId)!;

      await vi.advanceTimersByTimeAsync(EXECUTION_LEASE_RENEW_INTERVAL_MS);
      expect(renewRunOwnership).toHaveBeenCalledTimes(1);
      expect(fence.isLost()).toBe(false);
      expect(globalRunRegistry.get(runId)?.abortController?.signal.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(EXECUTION_LEASE_RENEW_INTERVAL_MS);
      expect(renewRunOwnership).toHaveBeenCalledTimes(2);
      expect(fence.isLost()).toBe(false);
      expect(globalRunRegistry.get(runId)?.abortController?.signal.aborted).toBe(false);
      expect((await workflows.getRunOwnership({ runId }))?.ownerId).toBe(fence.executionId);
    } finally {
      releaseRestart();
      await globalRunRegistry.get(runId)?.workflowExecution?.catch(() => {});
      recovery?.cleanup();
    }
  });

  it('rolls back before restart when another execution takes the run over during setup', async () => {
    vi.useFakeTimers();
    const runId = 'run-taken-over-in-setup';
    const lossStore = new InMemoryStore();
    const lossPubsub = new EventEmitterPubSub();
    const workflows = (await lossStore.getStore('workflows'))!;
    const publish = vi.spyOn(lossPubsub, 'publish');
    const { agent: lossAgent } = createDurableWithStore('agent-taken-over', lossStore, lossPubsub);
    await seed(lossStore, runId, 'running', 'agent-taken-over');
    const workflow = stubWorkflow(lossAgent, 'success');

    let markRegistrationStarted!: () => void;
    const registrationStarted = new Promise<void>(resolve => {
      markRegistrationStarted = resolve;
    });
    let releaseRegistration!: () => void;
    const registrationGate = new Promise<void>(resolve => {
      releaseRegistration = resolve;
    });
    const registerRun = vi.spyOn(agentThreadStreamRuntime, 'registerRun').mockImplementation(async () => {
      markRegistrationStarted();
      await registrationGate;
      return undefined as any;
    });
    const recovery = lossAgent.recover(runId);

    try {
      await registrationStarted;
      const fence = ExecutionFence.getLocalActive(runId)!;
      const takeover = await workflows.claimRunOwnership({
        runId,
        ownerId: 'foreign-execution',
        leaseMs: EXECUTION_LEASE_TTL_MS,
        force: true,
      });
      expect(takeover.acquired).toBe(true);
      await vi.advanceTimersByTimeAsync(EXECUTION_LEASE_RENEW_INTERVAL_MS);
      expect(fence.isLost()).toBe(true);

      releaseRegistration();
      await expect(recovery).rejects.toMatchObject({ id: EXECUTION_SUPERSEDED_ERROR_ID });
      expect(workflow.createRun).not.toHaveBeenCalled();
      expect(globalRunRegistry.get(runId)).toBeUndefined();
      expect(
        publish.mock.calls.filter(
          ([topic, event]) => topic === AGENT_STREAM_TOPIC(runId) && event.type === AgentStreamEventTypes.ERROR,
        ),
      ).toHaveLength(0);
      // The new owner keeps the run.
      expect(await workflows.getRunOwnership({ runId })).toMatchObject({
        ownerId: 'foreign-execution',
        generation: takeover.record!.generation,
        live: true,
      });

      // The local claim is gone: a later recover() is refused for the live owner, not as a duplicate.
      await expect(lossAgent.recover(runId)).rejects.toMatchObject({
        id: RUN_ACTIVE_ERROR_ID,
        details: { holder: 'foreign-execution' },
      });
      expect(workflow.createRun).not.toHaveBeenCalled();
    } finally {
      releaseRegistration();
      await recovery.catch(() => {});
      registerRun.mockRestore();
    }
  });

  it("reports a recovery that fails during setup to runHooks.onError with the run's context", async () => {
    const runId = 'run-setup-fails';
    const setupStore = new InMemoryStore();
    const setupPubsub = new EventEmitterPubSub();
    const reports: unknown[] = [];
    const baseAgent = new Agent({
      id: 'agent-setup-fails',
      name: 'agent-setup-fails',
      instructions: 'x',
      model: makeMockModel(),
      runHooks: {
        onError: ({ threadId, resourceId, requestContext, error }) =>
          void reports.push({ threadId, resourceId, userId: requestContext.get('userId'), message: error.message }),
      },
    });
    const setupAgent = createDurableAgent({ agent: baseAgent, pubsub: setupPubsub, cache: false });
    void new Mastra({
      logger: false,
      agents: { [baseAgent.id]: setupAgent as any },
      storage: setupStore,
      pubsub: setupPubsub,
    });
    await seed(setupStore, runId, 'running', baseAgent.id);
    const workflow = stubWorkflow(setupAgent, 'success');
    const registerRun = vi
      .spyOn(agentThreadStreamRuntime, 'registerRun')
      .mockRejectedValue(new Error('registration failed'));

    try {
      await expect(setupAgent.recover(runId)).rejects.toThrow('registration failed');
      expect(workflow.createRun).not.toHaveBeenCalled();
      expect(reports).toEqual([{ threadId: 't', resourceId: 'r', userId: 'u-1', message: 'registration failed' }]);
      expect(globalRunRegistry.get(runId)).toBeUndefined();
    } finally {
      registerRun.mockRestore();
    }
  });

  it("reports a recovery that fails before its run is registered to runHooks.onError with the run's context", async () => {
    const runId = 'run-rehydration-fails';
    const setupStore = new InMemoryStore();
    const setupPubsub = new EventEmitterPubSub();
    const reports: unknown[] = [];
    const baseAgent = new Agent({
      id: 'agent-rehydration-fails',
      name: 'agent-rehydration-fails',
      instructions: 'x',
      model: makeMockModel(),
      runHooks: {
        onError: ({ threadId, resourceId, requestContext, error }) =>
          void reports.push({ threadId, resourceId, userId: requestContext.get('userId'), message: error.message }),
      },
    });
    const setupAgent = createDurableAgent({ agent: baseAgent, pubsub: setupPubsub, cache: false });
    void new Mastra({
      logger: false,
      agents: { [baseAgent.id]: setupAgent as any },
      storage: setupStore,
      pubsub: setupPubsub,
    });
    await seed(setupStore, runId, 'running', baseAgent.id);
    const failures = [
      vi
        .spyOn((setupAgent as any).executionEngine, 'loadCheckpointScopeGrant')
        .mockRejectedValueOnce(new Error('rehydration failed')),
      vi.spyOn(setupAgent, 'getWorkflow').mockImplementation(() => {
        throw new Error('workflow lookup failed');
      }),
    ];

    try {
      await expect(setupAgent.recover(runId)).rejects.toThrow('rehydration failed');
      await expect(setupAgent.recover(runId)).rejects.toThrow('workflow lookup failed');
      expect(reports).toEqual([
        { threadId: 't', resourceId: 'r', userId: 'u-1', message: 'rehydration failed' },
        { threadId: 't', resourceId: 'r', userId: 'u-1', message: 'workflow lookup failed' },
      ]);
    } finally {
      for (const failure of failures) failure.mockRestore();
    }
  });

  it('settles recovery promptly when restart ignores the abort after a takeover, and drops its late output', async () => {
    vi.useFakeTimers();
    const runId = 'run-takeover-race';
    const raceStore = new InMemoryStore();
    const racePubsub = new EventEmitterPubSub();
    const workflows = (await raceStore.getStore('workflows'))!;
    const { agent: raceAgent } = createDurableWithStore('agent-takeover-race', raceStore, racePubsub);
    await seed(raceStore, runId, 'running', 'agent-takeover-race');
    let markRestartStarted!: () => void;
    const restartStarted = new Promise<void>(resolve => {
      markRestartStarted = resolve;
    });
    let releaseRestart!: () => void;
    const restartGate = new Promise<void>(resolve => {
      releaseRestart = resolve;
    });
    let resolveLatePublish!: (error: unknown) => void;
    const latePublish = new Promise<unknown>(resolve => {
      resolveLatePublish = resolve;
    });
    let workflowPubsub: PubSub | undefined;
    const restart = vi.fn(async () => {
      markRestartStarted();
      await restartGate;
      try {
        await workflowPubsub!.publish('late-recovery-output', { type: 'late-output', runId, data: {} } as any);
        resolveLatePublish(undefined);
      } catch (error) {
        resolveLatePublish(error);
      }
      return { status: 'suspended' as const };
    });
    vi.spyOn(raceAgent, 'getWorkflow').mockReturnValue({
      createRun: vi.fn(async ({ pubsub }: { pubsub: PubSub }) => {
        workflowPubsub = pubsub;
        return { restart, runId };
      }),
    } as any);
    const lateOutput = vi.fn();
    await racePubsub.subscribe('late-recovery-output', lateOutput);

    let recovered: Awaited<ReturnType<typeof raceAgent.recover>> | undefined;
    try {
      recovered = await raceAgent.recover(runId);
      const entry = globalRunRegistry.get(runId)!;
      const workflowExecution = entry.workflowExecution;
      await restartStarted;
      await workflows.claimRunOwnership({
        runId,
        ownerId: 'foreign-execution',
        leaseMs: EXECUTION_LEASE_TTL_MS,
        force: true,
      });
      await vi.advanceTimersByTimeAsync(EXECUTION_LEASE_RENEW_INTERVAL_MS);

      await expect(workflowExecution).rejects.toMatchObject({ id: EXECUTION_SUPERSEDED_ERROR_ID });
      expect(entry.abortController?.signal.aborted).toBe(true);
      expect(globalRunRegistry.get(runId)).toBeUndefined();
      expect(agentThreadStreamRuntime.getThreadState({ threadId: 't', resourceId: 'r' }, racePubsub)).toBe('idle');
      releaseRestart();
      await expect(latePublish).resolves.toBeUndefined();
      expect(lateOutput).not.toHaveBeenCalled();
      expect((await workflows.getRunOwnership({ runId }))?.ownerId).toBe('foreign-execution');
    } finally {
      releaseRestart();
      recovered?.cleanup();
    }
  });

  it('publishes a terminal error and releases the claim when workflow construction throws synchronously', async () => {
    const runId = 'run-workflow-construction-fail';
    const failureStore = new InMemoryStore();
    const failurePubsub = new EventEmitterPubSub();
    const publish = vi.spyOn(failurePubsub, 'publish');
    const workflows = (await failureStore.getStore('workflows'))!;
    const { agent: failureAgent } = createDurableWithStore('agent-workflow-fail', failureStore, failurePubsub);
    await seed(failureStore, runId, 'running', 'agent-workflow-fail');
    const observed = await failureAgent.observe(runId, { offset: 0 });
    const observedChunks = (async () => {
      const chunks = [];
      for await (const chunk of observed.fullStream) chunks.push(chunk);
      return chunks;
    })();
    const getWorkflow = vi.spyOn(failureAgent, 'getWorkflow').mockImplementation(() => {
      throw new Error('workflow construction failed');
    });

    await expect(failureAgent.recover(runId)).rejects.toThrow('workflow construction failed');
    const chunks = await observedChunks;
    const errors = chunks.filter(chunk => chunk.type === 'error');
    expect(errors).toHaveLength(1);
    expect((errors[0]?.payload as any).error.message).toBe('workflow construction failed');
    expect(
      publish.mock.calls.filter(
        ([topic, event]) => topic === AGENT_STREAM_TOPIC(runId) && event.type === AgentStreamEventTypes.ERROR,
      ),
    ).toHaveLength(1);
    expect(globalRunRegistry.get(runId)).toBeUndefined();
    expect(ExecutionFence.getLocalActive(runId)).toBeUndefined();
    expect((await workflows.getRunOwnership({ runId }))?.live).toBe(false);
    observed.cleanup();

    // Both the run claim and this process's recovery claim are free again.
    getWorkflow.mockRestore();
    const { createRun } = stubWorkflow(failureAgent, 'success');
    const recovered = await failureAgent.recover(runId);
    await globalRunRegistry.get(runId)?.workflowExecution;
    expect(createRun).toHaveBeenCalledTimes(1);
    recovered.cleanup();
  });

  it('publishes a terminal error when the post-claim snapshot reload fails', async () => {
    const runId = 'run-snapshot-reload-fail';
    const failureStore = new InMemoryStore();
    const failurePubsub = new EventEmitterPubSub();
    const publish = vi.spyOn(failurePubsub, 'publish');
    const workflows = (await failureStore.getStore('workflows'))!;
    const { agent: failureAgent } = createDurableWithStore('agent-snapshot-fail', failureStore, failurePubsub);
    await seed(failureStore, runId, 'running', 'agent-snapshot-fail');
    const getWorkflowRunById = workflows.getWorkflowRunById.bind(workflows);
    let snapshotReads = 0;
    vi.spyOn(workflows, 'getWorkflowRunById').mockImplementation(async args => {
      snapshotReads++;
      if (snapshotReads === 2) throw new Error('snapshot reload failed');
      return getWorkflowRunById(args);
    });

    await expect(failureAgent.recover(runId)).rejects.toThrow('snapshot reload failed');

    const errorEvents = publish.mock.calls.filter(
      ([topic, event]) => topic === AGENT_STREAM_TOPIC(runId) && event.type === AgentStreamEventTypes.ERROR,
    );
    expect(errorEvents).toHaveLength(1);
    expect((errorEvents[0]?.[1] as any).data.error.message).toBe('snapshot reload failed');
    expect(ExecutionFence.getLocalActive(runId)).toBeUndefined();
    expect((await workflows.getRunOwnership({ runId }))?.live).toBe(false);
  });

  it('deletes both AGENTIC_LOOP and AGENTIC_EXECUTION snapshot rows on success', async () => {
    await seed(store, 'run-ok', 'running', 'agent-A');
    const { deleteWorkflowRunById } = stubWorkflow(agent, 'success');

    const { cleanup } = await agent.recover('run-ok');
    await globalRunRegistry.get('run-ok')?.workflowExecution;
    cleanup();

    expect(deleteWorkflowRunById).toHaveBeenCalledWith('run-ok');
    expect(await readSnapshot(store, DurableStepIds.AGENTIC_EXECUTION, 'run-ok')).toBeNull();
  });

  it('keeps snapshot rows on suspended terminal so a later resume/recover can find them', async () => {
    await seed(store, 'run-suspend', 'running', 'agent-A');
    const { deleteWorkflowRunById } = stubWorkflow(agent, 'suspended');

    const { cleanup } = await agent.recover('run-suspend');
    await globalRunRegistry.get('run-suspend')?.workflowExecution;
    cleanup();

    expect(deleteWorkflowRunById).not.toHaveBeenCalled();
    expect(await readSnapshot(store, DurableStepIds.AGENTIC_EXECUTION, 'run-suspend')).not.toBeNull();
  });

  it('throws when no persisted snapshot exists for the runId', async () => {
    stubWorkflow(agent, 'success');

    await expect(agent.recover('missing-run')).rejects.toThrow(/no persisted workflow snapshot/i);
  });

  it('throws when the persisted snapshot is not a durable-agent workflow', async () => {
    const workflows = (await store.getStore('workflows'))!;
    await workflows.persistWorkflowSnapshot({
      workflowName: DurableStepIds.AGENTIC_LOOP,
      runId: 'foreign-run',
      resourceId: 'r',
      snapshot: {
        runId: 'foreign-run',
        status: 'running',
        value: {},
        context: { input: { __workflowKind: 'not-a-durable-agent' } as any },
        activePaths: [],
        activeStepsPath: {},
        suspendedPaths: {},
        resumeLabels: {},
        serializedStepGraph: [],
        waitingPaths: {},
        timestamp: Date.now(),
      } as WorkflowRunState,
    });
    stubWorkflow(agent, 'success');

    await expect(agent.recover('foreign-run')).rejects.toThrow(/does not contain a durable-agent workflow input/i);
  });

  it('rejects recover() for a run that was not active, and leaves it resumable', async () => {
    const runId = 'run-suspended-recover';
    await seed(store, runId, 'suspended', 'agent-A');
    const restart = vi.fn(async () => ({ status: 'success' as const }));
    const resume = vi.fn(async () => {
      await emitChunkEvent(agent.pubsub, runId, {
        type: 'text-delta',
        runId,
        from: 'AGENT',
        payload: { id: 'text-1', text: 'resumed once' },
      } as any);
      await emitFinishEvent(agent.pubsub, runId, {
        output: { text: 'resumed once', steps: [] },
        stepResult: { reason: 'stop' },
      } as any);
      return { status: 'success' as const };
    });
    vi.spyOn(agent, 'getWorkflow').mockReturnValue({
      createRun: vi.fn(async () => ({ restart, resume, runId })),
      restart,
      deleteWorkflowRunById: vi.fn(async () => {}),
    } as any);

    // The refusal is up front and actionable: `restart()` would otherwise only
    // report "This workflow run was not active" asynchronously, inside the
    // recovered stream, after `recover()` had already resolved.
    await expect(agent.recover(runId)).rejects.toThrow(
      /run status is "suspended", so the run cannot be recovered[\s\S]*resume\(/,
    );
    expect(restart).not.toHaveBeenCalled();

    // Refusing recovery must not break the legitimate continuation.
    const resumed = await agent.resume(runId, { confirmed: true }, { toolCallId: 'call-1' });
    await vi.waitFor(() => expect(resume).toHaveBeenCalledTimes(1));
    expect(restart).not.toHaveBeenCalled();
    resumed.cleanup();
  });

  it('rehydrates the registry with backgroundTaskManager + backgroundTasksConfig so bg-task-check / tool-call / llm-execution steps can still see background state after recovery', async () => {
    const agentId = 'bg-recover-agent';
    const baseAgent = new Agent({
      id: agentId,
      name: agentId,
      instructions: 'x',
      model: makeMockModel(),
      backgroundTasks: { tools: { research: true } },
    });
    const bgStore = new InMemoryStore();
    const bgAgent = createDurableAgent({ agent: baseAgent });
    const mastra = new Mastra({
      logger: false,
      agents: { [agentId]: bgAgent as any },
      storage: bgStore,
      backgroundTasks: { enabled: true },
    });

    await seed(bgStore, 'run-bg', 'running', agentId);
    stubWorkflow(bgAgent as any, 'success');

    const { cleanup } = await (bgAgent as any).recover('run-bg');

    const entry = globalRunRegistry.get('run-bg');
    expect(entry?.backgroundTaskManager).toBeDefined();
    expect(entry?.backgroundTaskManager).toBe(mastra.backgroundTaskManager);
    expect(entry?.backgroundTasksConfig).toEqual(baseAgent.getBackgroundTasksConfig());

    await entry?.workflowExecution;
    cleanup();
    await mastra.backgroundTaskManager?.shutdown();
  });

  it('reports workflow execution failure via the pubsub error stream', async () => {
    await seed(store, 'run-fail', 'running', 'agent-A');
    const deleteWorkflowRunById = vi.fn(async () => {});
    const restart = vi.fn(async () => {
      throw new Error('workflow blew up');
    });
    const createRun = vi.fn(async ({ runId }: { runId: string }) => ({ restart, runId }));
    vi.spyOn(agent, 'getWorkflow').mockReturnValue({ createRun, restart, deleteWorkflowRunById } as any);

    let seenError: Error | undefined;
    const { cleanup } = await agent.recover('run-fail', {
      onError: ({ error }) => {
        seenError = error instanceof Error ? error : new Error(String(error));
      },
    });

    await globalRunRegistry.get('run-fail')?.workflowExecution?.catch(() => {});
    // Give the pubsub error propagation a tick to reach the onError callback.
    await new Promise(r => setTimeout(r, 10));
    cleanup();

    expect(seenError?.message).toBe('workflow blew up');
  });

  it('publishes a failed workflow result exactly once', async () => {
    const runId = 'run-failed-result';
    const failedStore = new InMemoryStore();
    const failedPubsub = new EventEmitterPubSub();
    const publish = vi.spyOn(failedPubsub, 'publish');
    const { agent: failedAgent } = createDurableWithStore('agent-failed-result', failedStore, failedPubsub);
    await seed(failedStore, runId, 'running', 'agent-failed-result');
    const restart = vi.fn(async () => ({ status: 'failed' as const, error: { message: 'terminal failure' } }));
    const createRun = vi.fn(async () => ({ restart, runId }));
    vi.spyOn(failedAgent, 'getWorkflow').mockReturnValue({
      createRun,
      deleteWorkflowRunById: vi.fn(async () => {}),
    } as any);

    const closeContinuation = vi.spyOn(agentThreadStreamRuntime, 'closeRunContinuation');
    const recovered = await failedAgent.recover(runId);
    await expect(globalRunRegistry.get(runId)?.workflowExecution).rejects.toThrow('terminal failure');

    const errorEvents = publish.mock.calls.filter(
      ([topic, event]) => topic === AGENT_STREAM_TOPIC(runId) && event.type === AgentStreamEventTypes.ERROR,
    );
    expect(errorEvents).toHaveLength(1);
    expect((errorEvents[0]?.[1] as any).data.error.message).toBe('terminal failure');
    recovered.cleanup();

    // Cleanup after a successful setup still revokes the recovered output's
    // continuation (the setup-failure guard above must not skip it).
    expect(closeContinuation).toHaveBeenCalledTimes(1);
    expect(closeContinuation.mock.calls[0]![0]).toBe(recovered.output);
  });

  it('rolls back thread registration when terminal error publication fails', async () => {
    const runId = 'run-terminal-publish-fail';
    const failedStore = new InMemoryStore();
    const failedPubsub = new EventEmitterPubSub();
    const actualPublish = failedPubsub.publish.bind(failedPubsub);
    vi.spyOn(failedPubsub, 'publish').mockImplementation(async (topic, event, options) => {
      if (topic === AGENT_STREAM_TOPIC(runId) && event.type === AgentStreamEventTypes.ERROR) {
        throw new Error('terminal error publication failed');
      }
      return actualPublish(topic, event, options);
    });
    const { agent: failedAgent } = createDurableWithStore('agent-terminal-publish-fail', failedStore, failedPubsub);
    await seed(failedStore, runId, 'running', 'agent-terminal-publish-fail');
    const restart = vi.fn(async () => ({ status: 'failed' as const, error: { message: 'workflow failed' } }));
    vi.spyOn(failedAgent, 'getWorkflow').mockReturnValue({
      createRun: vi.fn(async () => ({ restart, runId })),
      deleteWorkflowRunById: vi.fn(async () => {}),
    } as any);

    const recovered = await failedAgent.recover(runId);
    await expect(globalRunRegistry.get(runId)?.workflowExecution).rejects.toThrow('workflow failed');

    expect(globalRunRegistry.get(runId)).toBeUndefined();
    expect(failedAgent.runRegistry.get(runId)).toBeUndefined();
    expect(agentThreadStreamRuntime.getThreadState({ threadId: 't', resourceId: 'r' }, failedPubsub)).toBe('idle');
    recovered.cleanup();
  });

  it('rejects and rolls back when the recovered stream subscription fails', async () => {
    const runId = 'run-ready-fail';
    const failingStore = new InMemoryStore();
    const failingPubsub = new EventEmitterPubSub();
    const actualSubscribe = failingPubsub.subscribe.bind(failingPubsub);
    vi.spyOn(failingPubsub, 'subscribe').mockImplementation((topic, callback, options) => {
      if (topic === AGENT_STREAM_TOPIC(runId)) {
        return Promise.reject(new Error('pubsub subscription failed'));
      }
      return actualSubscribe(topic, callback, options);
    });
    const { agent: failingAgent } = createDurableWithStore('agent-ready-fail', failingStore, failingPubsub);
    await seed(failingStore, runId, 'running', 'agent-ready-fail');
    const workflow = stubWorkflow(failingAgent, 'success');
    const publish = vi.spyOn(failingPubsub, 'publish');

    await expect(failingAgent.recover(runId)).rejects.toThrow('pubsub subscription failed');
    const errorEvents = publish.mock.calls.filter(
      ([topic, event]) => topic === AGENT_STREAM_TOPIC(runId) && event.type === AgentStreamEventTypes.ERROR,
    );
    expect(errorEvents).toHaveLength(1);
    expect((errorEvents[0]?.[1] as any).data.error.message).toBe('pubsub subscription failed');
    expect(workflow.createRun).not.toHaveBeenCalled();
    expect(globalRunRegistry.get(runId)).toBeUndefined();
    expect(failingAgent.runRegistry.get(runId)).toBeUndefined();
  });

  it('drains the recover auto-cleanup timer when the subscription fails before setup returns', async () => {
    // The failed subscription notifies onError, and recover's onError wrapper
    // arms the auto-cleanup timer. Setup never returns in that case, so the
    // release closure must not touch the recovered stream output it would have
    // produced: with a short grace period an unguarded closure throws a
    // ReferenceError once the timer fires, which Vitest reports as an uncaught
    // error of this file (the regression oracle — no uncaughtException trap).
    const runId = 'run-ready-fail-cleanup';
    const subscribeError = new Error('pubsub subscription failed');
    const failingStore = new InMemoryStore();
    const failingPubsub = new EventEmitterPubSub();
    const actualSubscribe = failingPubsub.subscribe.bind(failingPubsub);
    vi.spyOn(failingPubsub, 'subscribe').mockImplementation((topic, callback, options) => {
      if (topic === AGENT_STREAM_TOPIC(runId)) {
        return Promise.reject(subscribeError);
      }
      return actualSubscribe(topic, callback, options);
    });
    const { agent: failingAgent } = createDurableWithStore('agent-ready-fail-cleanup', failingStore, failingPubsub, 1);
    await seed(failingStore, runId, 'running', 'agent-ready-fail-cleanup');
    const workflow = stubWorkflow(failingAgent, 'success');
    const onError = vi.fn();
    const onFinish = vi.fn();
    const onAbort = vi.fn();

    await expect(failingAgent.recover(runId, { onError, onFinish, onAbort })).rejects.toThrow(
      'pubsub subscription failed',
    );
    // Let the armed auto-cleanup timer fire before asserting.
    await new Promise(resolve => setTimeout(resolve, 25));

    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]![0] as { error: Error }).error).toBe(subscribeError);
    expect(onFinish).not.toHaveBeenCalled();
    expect(onAbort).not.toHaveBeenCalled();
    expect(workflow.createRun).not.toHaveBeenCalled();
    expect(globalRunRegistry.get(runId)).toBeUndefined();
    expect(failingAgent.runRegistry.get(runId)).toBeUndefined();
  });

  it('rehydrates dynamic fallback models with their persisted ids', async () => {
    const runId = 'run-fallback-recovery';

    // Fresh instances on every resolver call, entries without explicit ids:
    // normalizeModelFallbacks assigns `id: mdl.id ?? randomUUID()`, so
    // re-resolution during recovery yields ids that differ from the persisted
    // ones. Recovery must rebind live entries to the persisted ids, not trust
    // re-derived ids.
    let resolveCount = 0;
    const resolvedCalls: Array<{ a: LanguageModelV2; b: LanguageModelV2 }> = [];
    const baseAgent = new Agent({
      id: 'agent-fallback-recovery',
      name: 'Fallback Recovery Agent',
      instructions: 'x',
      model: (() => {
        const call = ++resolveCount;
        const a = makeMockModel(`primary-${call}`);
        const b = makeMockModel(`fallback-${call}`);
        resolvedCalls.push({ a, b });
        return [{ model: makeMockModel(`disabled-${call}`), enabled: false }, { model: a }, { model: b }];
      }) as any,
    });
    const recoveryStore = new InMemoryStore();
    const recoveryAgent = createDurableAgent({ agent: baseAgent });
    new Mastra({ agents: { fallbackRecovery: recoveryAgent as any }, storage: recoveryStore, logger: false });

    // Persist exactly what preparation persists: serializeModelList(getModelList())
    // (preparation.ts createWorkflowInput → serialize-state.ts). Resolver call #1.
    const prepared = await baseAgent.getModelList();
    const persistedModelList = serializeModelList(prepared!);
    const persistedIds = persistedModelList.map(m => m.id);
    expect(persistedIds).toHaveLength(2);
    expect(new Set(persistedIds).size).toBe(2);

    await seed(recoveryStore, runId, 'running', recoveryAgent.id, undefined, persistedModelList);
    stubWorkflow(recoveryAgent, 'success');

    const recovered = await recoveryAgent.recover(runId);
    const entry = globalRunRegistry.get(runId);

    // #22594: recovery restored the primary model but dropped the fallback
    // list from the registry entry, so cross-process fallback resolution saw
    // a "hydrated" entry without a modelList and never rebuilt it.
    expect(entry?.modelList).toBeDefined();

    // Disabled entries stay excluded, mirroring the serializeModelList contract.
    expect(entry!.modelList).toHaveLength(2);
    expect(entry!.modelList!.map(m => m.enabled)).toEqual([true, true]);

    // Persisted ids survive recovery so llm-execution's lookup by id
    // (`resolvedModelList.find(m => m.id === modelEntry.id)`) hits instead of
    // falling back to config-based reconstruction.
    expect(entry!.modelList!.map(m => m.id)).toEqual(persistedIds);

    // The bound models are live instances minted by the resolver during
    // recovery (calls #2+), not config-reconstructed stand-ins and not the
    // stale preparation-time instances from call #1. resolveModelConfig wraps
    // raw V2 models in a fresh AISDKV5LanguageModel, so compare by the
    // per-call unique modelId instead of raw instance identity.
    const recoveryCalls = resolvedCalls.slice(1);
    expect(recoveryCalls.length).toBeGreaterThan(0);
    expect(entry!.modelList![0]!.model.modelId).not.toBe(resolvedCalls[0]!.a.modelId);
    expect(recoveryCalls.some(c => c.a.modelId === entry!.modelList![0]!.model.modelId)).toBe(true);
    expect(recoveryCalls.some(c => c.b.modelId === entry!.modelList![1]!.model.modelId)).toBe(true);

    await entry?.workflowExecution;
    recovered.cleanup();
  });

  it('keeps modelList undefined after recovery for single-model agents', async () => {
    await seed(store, 'run-single-model', 'running', 'agent-A');
    stubWorkflow(agent, 'success');

    const { cleanup } = await agent.recover('run-single-model');
    const entry = globalRunRegistry.get('run-single-model');

    expect(entry?.modelList).toBeUndefined();
    await entry?.workflowExecution;
    cleanup();
  });

  it('degrades gracefully when the model list drifts between prepare and recovery', async () => {
    const runId = 'run-fallback-drift';

    // Prepare-time: two enabled entries (one explicit id, one generated).
    // Recovery-time: only the explicit-id entry remains. Positional binding
    // would silently attach the wrong model to a persisted id, so the drift
    // branch must bind by exact id only and drop the rest.
    let drifted = false;
    let resolveCount = 0;
    const baseAgent = new Agent({
      id: 'agent-fallback-drift',
      name: 'Fallback Drift Agent',
      instructions: 'x',
      model: (() => {
        const call = ++resolveCount;
        return drifted
          ? [{ id: 'stable-model', model: makeMockModel(`stable-${call}`) }]
          : [{ id: 'stable-model', model: makeMockModel(`stable-${call}`) }, { model: makeMockModel(`extra-${call}`) }];
      }) as any,
    });
    const driftStore = new InMemoryStore();
    const driftAgent = createDurableAgent({ agent: baseAgent });
    new Mastra({ agents: { fallbackDrift: driftAgent as any }, storage: driftStore, logger: false });

    const prepared = await baseAgent.getModelList();
    const persistedModelList = serializeModelList(prepared!);
    expect(persistedModelList.map(m => m.id)).toContain('stable-model');
    expect(persistedModelList).toHaveLength(2);

    await seed(driftStore, runId, 'running', driftAgent.id, undefined, persistedModelList);
    stubWorkflow(driftAgent, 'success');

    drifted = true;
    const recovered = await driftAgent.recover(runId);
    const entry = globalRunRegistry.get(runId);

    // Only the exact-id match is bound; the unmatched persisted entry falls
    // through to config-based resolution in llm-execution. Never a
    // positionally mis-bound model under a persisted id.
    expect(entry?.modelList).toBeDefined();
    expect(entry!.modelList!.map(m => m.id)).toEqual(['stable-model']);
    // Bound to a recovery-time live instance, not the stale prepare-time one.
    expect(entry!.modelList![0]!.model.modelId).not.toBe('stable-1');
    expect(entry!.modelList![0]!.model.modelId).toMatch(/^stable-\d+$/);

    await entry?.workflowExecution;
    recovered.cleanup();
  });

  it('rebinds reordered explicit-id fallback models by their persisted ids', async () => {
    const runId = 'run-fallback-reorder';

    // Explicit ids are stable across resolutions, but a resolver may return
    // the same entries in a different order (Map iteration, Promise.all
    // races, remote lists). With equal counts, positional binding would swap
    // the models across the persisted ids; binding must follow identity.
    let reordered = false;
    let resolveCount = 0;
    const baseAgent = new Agent({
      id: 'agent-fallback-reorder',
      name: 'Fallback Reorder Agent',
      instructions: 'x',
      model: (() => {
        const call = ++resolveCount;
        const a = { id: 'exp-a', model: makeMockModel(`model-a-${call}`) };
        const b = { id: 'exp-b', model: makeMockModel(`model-b-${call}`) };
        return reordered ? [b, a] : [a, b];
      }) as any,
    });
    const reorderStore = new InMemoryStore();
    const reorderAgent = createDurableAgent({ agent: baseAgent });
    new Mastra({ agents: { fallbackReorder: reorderAgent as any }, storage: reorderStore, logger: false });

    const prepared = await baseAgent.getModelList();
    const persistedModelList = serializeModelList(prepared!);
    expect(persistedModelList.map(m => m.id)).toEqual(['exp-a', 'exp-b']);

    await seed(reorderStore, runId, 'running', reorderAgent.id, undefined, persistedModelList);
    stubWorkflow(reorderAgent, 'success');

    reordered = true;
    const recovered = await reorderAgent.recover(runId);
    const entry = globalRunRegistry.get(runId);

    expect(entry?.modelList).toBeDefined();
    expect(entry!.modelList!.map(m => m.id).sort()).toEqual(['exp-a', 'exp-b']);

    // Each persisted id must be bound to *its* model, not whichever model
    // happens to occupy the same position in the reordered resolver output.
    const boundA = entry!.modelList!.find(m => m.id === 'exp-a')!;
    const boundB = entry!.modelList!.find(m => m.id === 'exp-b')!;
    expect(boundA.model.modelId).toMatch(/^model-a-/);
    expect(boundB.model.modelId).toMatch(/^model-b-/);
    // And to recovery-time live instances, not the stale prepare-time ones.
    expect(boundA.model.modelId).not.toBe('model-a-1');
    expect(boundB.model.modelId).not.toBe('model-b-1');

    await entry?.workflowExecution;
    recovered.cleanup();
  });

  it('binds id-less entries positionally after explicit-id entries match by id', async () => {
    const runId = 'run-fallback-residue';

    // Mixed list: one id-less entry (uuid regenerates every resolution) and
    // one explicit-id entry, reordered at recovery. The explicit id must bind
    // by identity; the persisted uuid entry must then bind to the remaining
    // id-less live model — not to whatever sits at its original position.
    let reordered = false;
    let resolveCount = 0;
    const baseAgent = new Agent({
      id: 'agent-fallback-residue',
      name: 'Fallback Residue Agent',
      instructions: 'x',
      model: (() => {
        const call = ++resolveCount;
        const idLess = { model: makeMockModel(`idless-${call}`) };
        const explicit = { id: 'exp-1', model: makeMockModel(`explicit-${call}`) };
        return reordered ? [explicit, idLess] : [idLess, explicit];
      }) as any,
    });
    const residueStore = new InMemoryStore();
    const residueAgent = createDurableAgent({ agent: baseAgent });
    new Mastra({ agents: { fallbackResidue: residueAgent as any }, storage: residueStore, logger: false });

    const prepared = await baseAgent.getModelList();
    const persistedModelList = serializeModelList(prepared!);
    expect(persistedModelList).toHaveLength(2);
    expect(persistedModelList[1]!.id).toBe('exp-1');
    const persistedUuid = persistedModelList[0]!.id;
    expect(persistedUuid).not.toBe('exp-1');

    await seed(residueStore, runId, 'running', residueAgent.id, undefined, persistedModelList);
    stubWorkflow(residueAgent, 'success');

    reordered = true;
    const recovered = await residueAgent.recover(runId);
    const entry = globalRunRegistry.get(runId);

    expect(entry?.modelList).toBeDefined();
    // Persisted order is preserved in the registry entry.
    expect(entry!.modelList!.map(m => m.id)).toEqual([persistedUuid, 'exp-1']);

    const boundExplicit = entry!.modelList!.find(m => m.id === 'exp-1')!;
    const boundIdLess = entry!.modelList!.find(m => m.id === persistedUuid)!;
    // Explicit id binds by identity despite the reorder...
    expect(boundExplicit.model.modelId).toMatch(/^explicit-/);
    // ...and the uuid entry binds the residual id-less live model.
    expect(boundIdLess.model.modelId).toMatch(/^idless-/);
    // Both are recovery-time instances, not stale prepare-time ones.
    expect(boundExplicit.model.modelId).not.toBe('explicit-1');
    expect(boundIdLess.model.modelId).not.toBe('idless-1');

    await entry?.workflowExecution;
    recovered.cleanup();
  });
});

describe('DurableAgent.recover(runId) tracing', () => {
  const runId = 'run-traced';

  async function recoverTraced(
    contextExtras: Record<string, unknown> = {},
    run: { agent?: Agent; modelList?: SerializableModelListEntry[] } = {},
  ) {
    const endedSpans: Array<{ id: string; output: unknown }> = [];
    const recordedSpan = (id: string): any => ({
      id,
      exportSpan: () => ({ id }),
      snapshot: () => ({ id }),
      createChildSpan: () => recordedSpan(`${id}-model`),
      end: (opts?: { output?: unknown }) => endedSpans.push({ id, output: opts?.output }),
    });
    const instance = {
      getConfig: vi.fn().mockReturnValue({ serviceName: 'test' }),
      getExporters: vi.fn().mockReturnValue([]),
      getSpanOutputProcessors: vi.fn().mockReturnValue([]),
      getLogger: vi.fn().mockReturnValue(undefined),
      getBridge: vi.fn().mockReturnValue(undefined),
      startSpan: vi.fn(() => recordedSpan('span-rec')),
      rebuildSpan: vi.fn((data: { id: string }) => recordedSpan(data.id)),
      flush: vi.fn().mockResolvedValue(undefined),
      shutdown: vi.fn().mockResolvedValue(undefined),
      __setLogger: vi.fn(),
      __setMastraEnvironment: vi.fn(),
    } as unknown as ObservabilityInstance;
    const observability: ObservabilityEntrypoint = {
      shutdown: vi.fn().mockResolvedValue(undefined),
      setMastraContext: vi.fn(),
      setLogger: vi.fn(),
      getSelectedInstance: vi.fn(() => instance),
      registerInstance: vi.fn(),
      getInstance: vi.fn(() => instance),
      getDefaultInstance: vi.fn(() => instance),
      listInstances: vi.fn(() => new Map([['default', instance]])),
      unregisterInstance: vi.fn().mockReturnValue(false),
      hasInstance: vi.fn().mockReturnValue(true),
      setConfigSelector: vi.fn(),
      clear: vi.fn(),
    };
    const store = new InMemoryStore();
    const agent = createDurableAgent({
      agent:
        run.agent ?? new Agent({ id: 'agent-traced', name: 'agent-traced', instructions: 'x', model: makeMockModel() }),
    });
    void new Mastra({ agents: { 'agent-traced': agent as any }, storage: store, observability, logger: false });

    const workflows = (await store.getStore('workflows'))!;
    for (const workflowName of [DurableStepIds.AGENTIC_LOOP, DurableStepIds.AGENTIC_EXECUTION]) {
      const snapshot = makeSnapshot(runId, 'running', 'agent-traced', undefined, run.modelList);
      Object.assign(snapshot.context.input as any, {
        agentSpanData: { traceId: 'trace-orig', id: 'span-orig' },
        modelSpanData: { traceId: 'trace-orig', id: 'model-orig' },
      });
      Object.assign(snapshot.context, contextExtras);
      await workflows.persistWorkflowSnapshot({ workflowName, runId, resourceId: 'r', snapshot });
    }
    const { restart } = stubWorkflow(agent, 'success');
    restart.mockResolvedValue({ status: 'success', result: { output: { text: 'done' }, stepResult: {} } } as any);

    const { cleanup } = await agent.recover(runId);
    await globalRunRegistry.get(runId)?.workflowExecution;
    cleanup();
    return { instance, endedSpans };
  }

  it('nests the recovered AGENT_RUN span under the original span instead of opening a second root (#25718)', async () => {
    const { instance } = await recoverTraced();

    const recoveredCall = vi
      .mocked(instance.startSpan)
      .mock.calls.map(([opts]) => opts as any)
      .find(opts => opts.name?.includes('(recovered)'));
    expect(recoveredCall).toBeDefined();
    expect(recoveredCall.parentSpanId).toBe('span-orig');
    expect(recoveredCall.traceId).toBe('trace-orig');
    expect(recoveredCall.metadata?.recoveredFromSpanId).toBe('span-orig');
  });

  it('names the model the recovered run continues with on the recovered span', async () => {
    const { instance } = await recoverTraced();

    const recoveredCall = vi
      .mocked(instance.startSpan)
      .mock.calls.map(([opts]) => opts as any)
      .find(opts => opts.name?.includes('(recovered)'));
    expect(recoveredCall.attributes).toMatchObject({ model: 'mock-model-id', provider: 'mock-provider' });
  });

  it('names the live model bound to the first persisted candidate on the recovered span, even when the resolver reorders the list', async () => {
    // The recovered step tries the persisted list in its persisted order, with
    // the live model rebound to each id, so the span must name the recovery-time
    // model behind that head, not the stale persisted one and not whichever
    // model the reordered resolver returned first.
    let reordered = false;
    let resolveCount = 0;
    const baseAgent = new Agent({
      id: 'agent-traced',
      name: 'agent-traced',
      instructions: 'x',
      model: (() => {
        const call = ++resolveCount;
        const a = { id: 'exp-a', model: makeMockModel(`model-a-${call}`) };
        const b = { id: 'exp-b', model: makeMockModel(`model-b-${call}`) };
        return reordered ? [b, a] : [a, b];
      }) as any,
    });
    const modelList = serializeModelList((await baseAgent.getModelList())!);
    expect(modelList.map(m => m.id)).toEqual(['exp-a', 'exp-b']);

    reordered = true;
    const { instance } = await recoverTraced({}, { agent: baseAgent, modelList });

    const recoveredCall = vi
      .mocked(instance.startSpan)
      .mock.calls.map(([opts]) => opts as any)
      .find(opts => opts.name?.includes('(recovered)'));
    // The prepare-time model was `model-a-1`; recovery rebinds the id to a fresh live instance.
    expect(recoveredCall.attributes.model).toMatch(/^model-a-/);
    expect(recoveredCall.attributes.model).not.toBe('model-a-1');
    expect(recoveredCall.attributes.provider).toBe('mock-provider');
  });

  it('names the persisted first candidate on the recovered span when the live resolver no longer returns it', async () => {
    // The recovered step still tries the persisted head first, rebuilt from its
    // serialized config, so the span must name it rather than the live head.
    let dropped = false;
    const baseAgent = new Agent({
      id: 'agent-traced',
      name: 'agent-traced',
      instructions: 'x',
      model: (() => {
        const a = { id: 'exp-a', model: makeMockModel('model-a') };
        const b = { id: 'exp-b', model: makeMockModel('model-b') };
        return dropped ? [b] : [a, b];
      }) as any,
    });
    const modelList = serializeModelList((await baseAgent.getModelList())!);
    expect(modelList.map(m => m.id)).toEqual(['exp-a', 'exp-b']);

    dropped = true;
    const { instance } = await recoverTraced({}, { agent: baseAgent, modelList });

    const recoveredCall = vi
      .mocked(instance.startSpan)
      .mock.calls.map(([opts]) => opts as any)
      .find(opts => opts.name?.includes('(recovered)'));
    expect(recoveredCall.attributes).toMatchObject({ model: 'model-a', provider: 'mock-provider' });
  });

  // Stores persist only span-end events, so the crashed process's spans must be
  // ended here or the recovered span's parent never lands.
  it('ends the original spans the crashed process left open as interrupted', async () => {
    const { endedSpans } = await recoverTraced();

    expect(endedSpans).toEqual([
      { id: 'model-orig', output: expect.objectContaining({ status: 'interrupted' }) },
      { id: 'span-orig', output: expect.objectContaining({ status: 'interrupted' }) },
    ]);
  });

  it('leaves the original spans alone when a suspension already ended them', async () => {
    const { endedSpans } = await recoverTraced({
      [DurableStepIds.AGENTIC_EXECUTION]: { status: 'success', resumedAt: Date.now() },
    });

    expect(endedSpans).toEqual([]);
  });

  it('leaves the original spans alone when map-final-output already ended them', async () => {
    const { endedSpans } = await recoverTraced({ [MAP_FINAL_OUTPUT_STEP_ID]: { status: 'success' } });

    // map-final-output won't re-run on the default engine, so recovery ends the
    // recovered spans itself.
    expect(endedSpans).toEqual([
      { id: 'span-rec-model', output: undefined },
      { id: 'span-rec', output: { text: 'done' } },
    ]);
  });
});
