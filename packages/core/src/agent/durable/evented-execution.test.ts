import { AsyncLocalStorage } from 'node:async_hooks';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod/v4';
import { EventEmitterPubSub } from '../../events/event-emitter';
import type { PubSub } from '../../events/pubsub';
import type { Event } from '../../events/types';
import { Mastra } from '../../mastra';
import { sharedBroker } from '../../mastra/test-utils/shared-broker';
import { MockMemory } from '../../memory/mock';
import { RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage/mock';
import { resolveRunFence, runOutsideRunFenceScope, RUN_FENCE_CONFLICT_ERROR_ID } from '../../storage/run-fencing';
import type { RunFence } from '../../storage/run-fencing';
import { createTool } from '../../tools';
import { createStep, createWorkflow } from '../../workflows/evented';
import { EventedExecutionEngine } from '../../workflows/evented/execution-engine';
import { WorkflowEventProcessor } from '../../workflows/evented/workflow-event-processor';
import { Agent } from '../agent';
import { AGENT_LEASE_RENEW_INTERVAL_MS, AGENT_LEASE_TTL_MS } from '../run-ownership';
import { AgentThreadLeaseConflictError, agentThreadStreamRuntime } from '../thread-stream-runtime';
import { agentThreadStreamTopic } from '../thread-stream-topic';
import { DURABLE_STOP_WHEN_ERROR_ID, DurableStepIds } from './constants';
import { createEventedAgent } from './create-evented-agent';
import {
  executionEndStatus,
  participateInDurableExecution,
  publishProducedRunEnd,
  retrySettledDurableExecution,
  settleEventedDurableExecution,
  stopAbandonedDurableExecution,
  stopDurableExecutionParticipants,
} from './evented-execution';
import { EventedAgentExecutionEngine } from './execution-engine';
import {
  __resetExecutionFencesForTests,
  assertExecutionNotSuperseded,
  DURABLE_PARTICIPANT_FENCES,
  DurableExecutionFenceError,
  EXECUTION_LEASE_RENEW_INTERVAL_MS,
  EXECUTION_LEASE_TTL_MS,
  EXECUTION_SUPERSEDED_ERROR_ID,
  EXECUTION_UNVERIFIED_ERROR_ID,
  ExecutionFence,
  getExecutionOwnershipGuard,
  getExecutionClaimScope,
  isStorageFencedExecution,
  setExecutionClaim,
  withExecutionFence,
  executionLeaseKey,
  MASTRA_DURABLE_EXECUTIONS_KEY,
} from './execution-fence';
import { PRODUCED_THREAD_WRITE_TIMEOUT_MS } from './execution-stream-publisher';

import {
  abandonDurableAgentExecutions,
  deleteRunRegistryEntry,
  getRunRegistryEntry,
  setRunRegistryEntry,
} from './run-registry';

it.each([false, true])(
  'leaves a rejected shared observer claim live for workers (unverified: %s)',
  async unverified => {
    const storage = new InMemoryStore();
    const mastra = new Mastra({ storage, logger: false });
    const workflowsStore = (await storage.getStore('workflows'))!;
    const fence = await ExecutionFence.claim({
      workflowsStore,
      leaseProvider: new EventEmitterPubSub(),
      agentId: 'agent',
      runId: 'observer-run',
      mode: 'acquire',
    });
    const engine = new EventedAgentExecutionEngine('agent', mastra);
    const error = unverified
      ? new DurableExecutionFenceError(EXECUTION_UNVERIFIED_ERROR_ID, {
          agentId: 'agent',
          runId: fence.runId,
          executionId: fence.executionId,
        })
      : new Error('observer connection closed');
    try {
      const outcome = engine.finishExecution(fence.runId, fence, true, { error });
      expect(outcome).toEqual(unverified ? { owner: 'workers', error } : { owner: 'workers' });
      expect(await workflowsStore.getRunOwnership({ runId: fence.runId })).toMatchObject({
        live: true,
        ownerId: fence.executionId,
        generation: fence.generation,
      });
      // A detached API observer must not be able to release its worker's claim later.
      let finalized = false;
      await fence.settle(async () => {
        finalized = true;
      });
      expect(finalized).toBe(false);
      expect(await workflowsStore.getRunOwnership({ runId: fence.runId })).toMatchObject({ live: true });
    } finally {
      fence.stopHeartbeat();
      await mastra.shutdown();
    }
  },
);

it('settles a failed evented setup after claiming the thread lease without starting workers', async () => {
  const pubsub = sharedPubSub();
  const storage = new InMemoryStore();
  const workflows = (await storage.getStore('workflows'))!;
  const { model } = deliveryModel('must not run');
  const memory = new MockMemory({ storage });
  const agent = createEventedAgent({
    agent: new Agent({ id: 'agent', name: 'agent', instructions: 'Answer.', model, memory }),
    pubsub,
  });
  const mastra = new Mastra({ agents: { agent }, storage, pubsub, workers: false, logger: false });
  const workflow = agent.getWorkflow();
  const order: string[] = [];
  const publish = pubsub.publish.bind(pubsub);
  const publishSpy = vi.spyOn(pubsub, 'publish').mockImplementation(async (...args) => {
    if (args[1].type === 'run-registered') {
      // Keep registration pending while the independent stream subscription becomes ready.
      await new Promise(resolve => setTimeout(resolve, 100));
      order.push('registered');
    }
    return publish(...args);
  });
  let leaseOwner: string | undefined;
  const failure = new Error('run creation failed after leasing the thread');
  const createRun = vi.spyOn(workflow, 'createRun').mockImplementation(async () => {
    order.push('dispatch');
    leaseOwner = await pubsub.getLeaseOwner('resource\u0000thread');
    throw failure;
  });
  try {
    const { runId, output, cleanup } = await agent.stream('Answer.', {
      runId: 'setup-failure-run',
      memory: { resource: 'resource', thread: 'thread' },
    });
    try {
      const errors = [];
      for await (const chunk of output.fullStream) {
        if (chunk.type === 'error') errors.push(chunk.payload.error);
      }
      expect(errors).toEqual([expect.objectContaining({ message: failure.message })]);
      expect(order).toEqual(['registered', 'dispatch']);
      expect(leaseOwner).toContain('mastra:thread-lease:');
      await expect.poll(async () => (await workflows.getRunOwnership({ runId }))?.live).toBe(false);
      expect(await workflows.loadWorkflowRunStatus({ workflowName: DurableStepIds.AGENTIC_LOOP, runId })).toBeNull();
      await expect.poll(() => pubsub.getLeaseOwner('resource\u0000thread')).toBeUndefined();
    } finally {
      await cleanup();
    }
  } finally {
    publishSpy.mockRestore();
    createRun.mockRestore();
    await mastra.shutdown();
  }
});

it('leaves the thread available when another execution takes over during the thread lease claim', async () => {
  const pubsub = sharedPubSub();
  const storage = new InMemoryStore();
  const workflows = (await storage.getStore('workflows'))!;
  const { model } = deliveryModel('must not run');
  const memory = new MockMemory({ storage });
  const agent = createEventedAgent({
    agent: new Agent({ id: 'agent', name: 'agent', instructions: 'Answer.', model, memory }),
    pubsub,
  });
  const mastra = new Mastra({ agents: { agent }, storage, pubsub, workers: false, logger: false });
  const runId = 'taken-over-during-thread-claim';
  const threadKey = 'resource\u0000thread';
  const claiming = Promise.withResolvers<void>();
  const resumeClaim = Promise.withResolvers<void>();
  const claim = agentThreadStreamRuntime.claimDurableThreadLease.bind(agentThreadStreamRuntime);
  const lease = vi.spyOn(agentThreadStreamRuntime, 'claimDurableThreadLease').mockImplementation(async (...args) => {
    claiming.resolve();
    await resumeClaim.promise;
    return claim(...args);
  });
  const createRun = vi.spyOn(agent.getWorkflow(), 'createRun').mockRejectedValue(new Error('stale workflow started'));
  try {
    const streaming = agent.stream('Answer.', { runId, memory: { resource: 'resource', thread: 'thread' } });
    void streaming.catch(() => {});
    try {
      await claiming.promise;
      await streaming;
      const execution = getRunRegistryEntry(runId, mastra)!.workflowExecution!;
      const owner = await pubsub.getLeaseOwner(threadKey);
      expect(owner).toContain(runId);
      const current = (await workflows.getRunOwnership({ runId }))!;
      const successor = await workflows.claimRunOwnership({
        runId,
        ownerId: 'successor',
        leaseMs: 60_000,
        force: true,
        expectedGeneration: current.generation,
      });
      expect(successor.acquired).toBe(true);
      resumeClaim.resolve();
      await execution;

      expect(await pubsub.getLeaseOwner(threadKey)).toBeUndefined();
      expect(createRun).not.toHaveBeenCalled();
      expect(await workflows.getRunOwnership({ runId })).toMatchObject({ ownerId: 'successor', live: true });
    } finally {
      resumeClaim.resolve();
      await (await streaming).cleanup();
    }
  } finally {
    lease.mockRestore();
    createRun.mockRestore();
    await mastra.shutdown();
  }
});

it('detaches a registered shared coordinator on API shutdown without releasing its live claim', async () => {
  const pubsub = sharedPubSub();
  const storage = new InMemoryStore();
  const mastra = new Mastra({ storage, pubsub, logger: false });
  const workflowsStore = (await storage.getStore('workflows'))!;
  const fence = await ExecutionFence.claim({
    workflowsStore,
    leaseProvider: pubsub,
    agentId: 'agent',
    runId: 'shutdown-run',
    mode: 'acquire',
  });
  try {
    setRunRegistryEntry(
      'shutdown-run',
      { tools: {}, model: 'openai/gpt-4o', executionFence: fence, eventedExecution: true },
      mastra,
    );
    await abandonDurableAgentExecutions(mastra);
    const ownership = await workflowsStore.getRunOwnership({ runId: 'shutdown-run' });
    expect(ownership).toMatchObject({ live: true, ownerId: fence.executionId, generation: fence.generation });
    expect(ownership?.leaseExpiresAt).not.toBeNull();
  } finally {
    fence.stopHeartbeat();
    deleteRunRegistryEntry('shutdown-run', mastra);
  }
});

/**
 * An EventedAgent run on a shared transport whose first model call waits until `releaseModel()`, then asks for
 * approval of a `lookup` tool call. Resolves once the first model call started. With storage fencing the run is a
 * shared execution, and the worker renews the claim through a participant fence.
 */
async function startSuspendingSharedRun(args: { pubsub: PubSub; storage: InMemoryStore }) {
  const entered = Promise.withResolvers<void>();
  const firstCall = Promise.withResolvers<void>();
  let calls = 0;
  const model = new MockLanguageModelV2({
    doStream: async () => {
      const call = ++calls;
      if (call === 1) {
        entered.resolve();
        await firstCall.promise;
      }
      return {
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          ...(call === 1
            ? [{ type: 'tool-call' as const, toolCallId: 'call-1', toolName: 'lookup', input: '{}' }]
            : [
                { type: 'text-start' as const, id: 'text' },
                { type: 'text-delta' as const, id: 'text', delta: 'resumed answer' },
                { type: 'text-end' as const, id: 'text' },
              ]),
          {
            type: 'finish',
            finishReason: call === 1 ? 'tool-calls' : 'stop',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          },
        ]),
      };
    },
  });
  const execute = vi.fn(async () => ({ found: true }));
  const lookup = createTool({
    id: 'lookup',
    description: 'Look something up',
    inputSchema: z.object({}),
    requireApproval: true,
    execute,
  });
  const agent = createEventedAgent({
    agent: new Agent({ id: 'agent', name: 'agent', instructions: 'Answer.', model, tools: { lookup } }),
    pubsub: args.pubsub,
  });
  const mastra = new Mastra({ agents: { agent }, storage: args.storage, pubsub: args.pubsub, logger: false });
  onTestFinished(async () => {
    firstCall.resolve();
    await mastra.shutdown();
  });

  const started = await agent.stream('Look it up', { requireToolApproval: true });
  const { runId } = started;
  const streamed = drainStream(started.fullStream);
  streamed.catch(() => {});
  await entered.promise;
  const coordinator = ExecutionFence.getLocalActive(runId)!;
  const participant = mastra.__getRunScope(runId)?.get(DURABLE_PARTICIPANT_FENCES)?.get(coordinator.executionId);
  const lost = vi.fn();
  coordinator.onLost(lost);
  participant?.onLost(lost);
  const sharedExecution = getRunRegistryEntry(runId, mastra)?.eventedExecution === true;
  return {
    agent,
    runId,
    coordinator,
    participant,
    sharedExecution,
    lost,
    execute,
    /** The first stream's chunks, once it closes. */
    streamed,
    releaseModel: () => firstCall.resolve(),
  };
}

/** Resume an approval-suspended run and return its chunks, failing if the stream has not finished within 5s. */
async function resumeToFinish(agent: Awaited<ReturnType<typeof startSuspendingSharedRun>>['agent'], runId: string) {
  const resumed = await agent.resume(runId, { approved: true });
  const chunks = await Promise.race([
    drainStream(resumed.fullStream),
    new Promise<'still open'>(resolve => setTimeout(() => resolve('still open'), 5_000)),
  ]);
  if (chunks === 'still open') throw new Error('the resumed stream was still open after 5s');
  return chunks;
}

/**
 * One connection to a fresh broker with leases, closed after the test. Mastra treats it as a transport other processes
 * share, so runs on it take the shared-execution paths.
 */
function sharedPubSub() {
  const pubsub = sharedBroker({ leases: true }).connect();
  onTestFinished(() => pubsub.close());
  return pubsub;
}

// A lease renewal sent just before the run suspends reaches storage after the worker released the claim. Nobody took
// the run over, so neither the API's coordinator nor the worker's participant may be marked lost, and the run resumes
// to its finish. (#30206)
it('resumes a shared EventedAgent run whose renewal reaches storage after the worker released the suspension (#30206)', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const pubsub = sharedPubSub();
  const storage = new InMemoryStore();
  const workflows = (await storage.getStore('workflows'))!;

  // Hold every renewal the heartbeats send while the model call is pending, until the suspension released the claim.
  const renew = workflows.renewRunOwnership.bind(workflows);
  const renewal = Promise.withResolvers<void>();
  onTestFinished(() => renewal.resolve());
  let holding = false;
  const held: Array<Promise<boolean>> = [];
  vi.spyOn(workflows, 'renewRunOwnership').mockImplementation(args => {
    if (!holding) return renew(args);
    const result = renewal.promise.then(() => renew(args));
    held.push(result.then(({ renewed }) => renewed));
    return result;
  });
  const run = await startSuspendingSharedRun({ pubsub, storage });
  const { runId, coordinator, participant, lost } = run;
  expect(run.sharedExecution).toBe(true);
  expect(participant).toBeDefined();

  holding = true;
  await vi.advanceTimersByTimeAsync(EXECUTION_LEASE_RENEW_INTERVAL_MS);
  holding = false;
  expect(held.length).toBeGreaterThanOrEqual(2);
  run.releaseModel();
  await vi.waitFor(
    async () =>
      expect(await workflows.getRunOwnership({ runId })).toMatchObject({
        ownerId: coordinator.executionId,
        generation: coordinator.generation,
        leaseExpiresAt: null,
      }),
    { timeout: 5_000 },
  );
  await coordinator.whenSettled;

  renewal.resolve();
  expect(await Promise.all(held)).not.toContain(true);
  await new Promise(resolve => setImmediate(resolve));
  expect(lost).not.toHaveBeenCalled();
  expect(coordinator.isLost()).toBe(false);
  expect(participant?.isLost()).toBe(false);

  const chunks = await resumeToFinish(run.agent, runId);
  expect(chunks.map(chunk => chunk.type)).toContain('finish');
  expect(JSON.stringify(chunks)).toContain('resumed answer');
  expect(run.execute).toHaveBeenCalledTimes(1);
}, 20_000);

async function drainStream(stream: ReadableStream<any>) {
  const chunks: any[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

it.each([
  { staleContext: false, directClaim: true },
  { staleContext: true, directClaim: true },
  { staleContext: false, directClaim: false },
  { staleContext: true, directClaim: false },
])(
  'handles unfenced terminal redelivery without releasing the coordinator lease ($staleContext stale, $directClaim direct)',
  async ({ staleContext, directClaim }) => {
    const pubsub = sharedPubSub();
    const storage = new InMemoryStore();
    const mastra = new Mastra({ storage, pubsub, logger: false });
    const coordinator = await ExecutionFence.claim({
      leaseProvider: pubsub,
      agentId: 'agent',
      runId: 'run',
      mode: 'acquire',
    });
    const previous = await ExecutionFence.claim({
      workflowsStore: (await storage.getStore('workflows'))!,
      leaseProvider: pubsub,
      agentId: 'agent',
      runId: 'previous-run',
      mode: 'acquire',
    });
    await previous.settle(async () => {});
    const workflow = createWorkflow({
      id: 'durable-agentic-loop',
      inputSchema: z.any(),
      outputSchema: z.any(),
    }).commit();
    mastra.__registerInternalWorkflow(workflow, 'run');
    const event: Event = {
      id: 'terminal',
      type: 'workflow.end',
      runId: 'run',
      createdAt: new Date(),
      data: {
        workflowId: workflow.id,
        runId: 'run',
        executionPath: [],
        resumeSteps: [],
        stepResults: {},
        activeStepsPath: {},
        requestContext: {
          [MASTRA_DURABLE_EXECUTIONS_KEY]: {
            ...(staleContext ? { 'previous-run': previous.claim } : {}),
            ...(directClaim ? { run: coordinator.claim } : {}),
          },
        },
        prevResult: { status: 'success', output: {}, payload: {}, startedAt: 1, endedAt: 2 },
      },
    };
    const published = vi.spyOn(pubsub, 'publish');
    const followed = vi.spyOn(ExecutionFence, 'follow');
    try {
      expect(await participateInDurableExecution(mastra, event, async () => 'delivered')).toBe('delivered');
      expect(followed.mock.calls.map(([, runId]) => runId)).toEqual(directClaim ? ['run'] : []);
      expect(await new WorkflowEventProcessor({ mastra }).handle(event)).toEqual({ ok: true });
      expect(
        published.mock.calls.some(([topic, delivery]) => topic === 'workflows-finish' && delivery.runId === 'run'),
      ).toBe(true);
      expect(mastra.__hasInternalWorkflow(workflow.id, 'run')).toBe(false);
      expect(await pubsub.getLeaseOwner(executionLeaseKey('agent', 'run'))).toBe(coordinator.executionId);
      await coordinator.settle(async () => {});
      expect(await new WorkflowEventProcessor({ mastra }).handle(event)).toEqual({ ok: true });
    } finally {
      coordinator.stopHeartbeat();
      await stopDurableExecutionParticipants(mastra);
      published.mockRestore();
      followed.mockRestore();
      await pubsub.close();
    }
  },
);

function deliveryModel(text: string, toolName?: string, beforeReply?: () => Promise<void>) {
  const prompts: string[] = [];
  const model = new MockLanguageModelV2({
    doStream: async ({ prompt }) => {
      const call = prompts.push(JSON.stringify(prompt));
      await beforeReply?.();
      const callsTool = call === 1 && toolName;
      return {
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          ...(callsTool
            ? [{ type: 'tool-call' as const, toolCallId: 'call-1', toolName, input: '{}' }]
            : [
                { type: 'text-start' as const, id: 'text' },
                { type: 'text-delta' as const, id: 'text', delta: text },
                { type: 'text-end' as const, id: 'text' },
              ]),
          {
            type: 'finish',
            finishReason: callsTool ? 'tool-calls' : 'stop',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          },
        ]),
      };
    },
  });
  return { model, prompts };
}

it.each(['nested', 'sequential', 'concurrent'] as const)(
  'completes %s durable runs sharing context over a shared broker',
  async composition => {
    const pubsub = sharedPubSub();
    const storage = new InMemoryStore();
    const requestContext = new RequestContext();
    const parentEntered = Promise.withResolvers<void>();
    const childEntered = Promise.withResolvers<void>();
    const releaseParent = Promise.withResolvers<void>();
    const releaseChild = Promise.withResolvers<void>();
    const childModel = deliveryModel(
      'child answer',
      undefined,
      composition === 'concurrent'
        ? async () => {
            childEntered.resolve();
            await releaseChild.promise;
          }
        : undefined,
    );
    const child = createEventedAgent({
      agent: new Agent({ id: 'child', name: 'child', instructions: 'Answer.', model: childModel.model }),
      pubsub,
    });
    let delegatedRunId: string | undefined;
    const completedRunIds = new Set<string>();
    const readAnswer = async (output: Awaited<ReturnType<typeof child.stream>>) => {
      completedRunIds.add(output.runId);
      let answer = '';
      for await (const chunk of output.fullStream) {
        if (chunk.type === 'text-delta') answer += chunk.payload.text;
        if (chunk.type === 'error') throw chunk.payload.error;
      }
      return answer;
    };
    const delegate = createTool({
      id: 'delegate',
      inputSchema: z.object({}),
      outputSchema: z.object({ answer: z.string() }),
      execute: async (_input, context) => {
        const output = await child.stream('Answer the child question.', { requestContext: context?.requestContext });
        delegatedRunId = output.runId;
        return { answer: await readAnswer(output) };
      },
    });
    const parentModel = deliveryModel(
      'parent answer',
      composition === 'nested' ? 'delegate' : undefined,
      composition === 'concurrent'
        ? async () => {
            parentEntered.resolve();
            await releaseParent.promise;
          }
        : undefined,
    );
    const parent = createEventedAgent({
      agent: new Agent({
        id: 'parent',
        name: 'parent',
        instructions: 'Answer.',
        model: parentModel.model,
        tools: composition === 'nested' ? { delegate } : {},
      }),
      pubsub,
    });
    const mastra = new Mastra({ agents: { parent, child }, storage, pubsub, logger: false });
    const workflows = (await storage.getStore('workflows'))!;
    const delivery = new AsyncLocalStorage<{ deliveryRunId: string; claimRunId: string | undefined }>();
    const writes: { deliveryRunId: string; claimRunId: string | undefined; fence: RunFence | undefined }[] = [];
    const handle = WorkflowEventProcessor.prototype.handle;
    const handleSpy = vi.spyOn(WorkflowEventProcessor.prototype, 'handle').mockImplementation(function (event) {
      const context = new RequestContext(Object.entries(event.data?.requestContext ?? {}));
      const claimRunId = getExecutionClaimScope(context, event.runId, event.data?.parentWorkflow)?.runId;
      return runOutsideRunFenceScope(() =>
        delivery.run({ deliveryRunId: event.runId, claimRunId }, () => handle.call(this, event)),
      );
    });
    // Step writes on storage v1, then storage v2.
    const resultsSpies = (
      ['updateWorkflowResults', 'appendWorkflowRunEntries', 'mergeWorkflowRunStepResult'] as const
    ).map(method => {
      const write = (workflows[method] as (args: { runId: string; fence?: RunFence }) => Promise<unknown>).bind(
        workflows,
      );
      return vi.spyOn(workflows, method).mockImplementation((args: { runId: string; fence?: RunFence }) => {
        const current = delivery.getStore();
        if (current?.deliveryRunId === args.runId) {
          writes.push({ ...current, fence: resolveRunFence(workflows, args.fence, args.runId) });
        }
        return write(args) as never;
      });
    });
    try {
      const first = await parent.stream('Answer the parent question.', { requestContext, runId: 'parent-run' });
      if (composition === 'concurrent') {
        const firstAnswer = readAnswer(first);
        await parentEntered.promise;
        const second = await child.stream('Answer concurrently.', { requestContext, runId: 'child-run' });
        const secondAnswer = readAnswer(second);
        await vi.waitFor(() => expect(childModel.prompts.length).toBeGreaterThan(0), { timeout: 2_000 });
        await childEntered.promise;
        releaseParent.resolve();
        expect(await firstAnswer).toBe('parent answer');
        await vi.waitFor(async () => {
          expect(await (await storage.getStore('workflows'))!.getRunOwnership({ runId: 'parent-run' })).toMatchObject({
            live: false,
          });
        });
        expect(await (await storage.getStore('workflows'))!.getRunOwnership({ runId: 'child-run' })).toMatchObject({
          live: true,
        });
        releaseChild.resolve();
        expect(await secondAnswer).toBe('child answer');
      } else {
        const firstAnswer = readAnswer(first);
        if (composition === 'nested') {
          await vi.waitFor(() => expect(childModel.prompts.length).toBeGreaterThan(0), { timeout: 2_000 });
        }
        expect(await firstAnswer).toBe('parent answer');
        if (composition === 'nested') {
          expect(parentModel.prompts).toHaveLength(2);
          expect(parentModel.prompts[1]).toContain('child answer');
          const nestedWrites = writes.filter(
            write => write.claimRunId === delegatedRunId && write.deliveryRunId !== delegatedRunId,
          );
          expect(nestedWrites.length).toBeGreaterThan(0);
          const ownership = await workflows.getRunOwnership({ runId: delegatedRunId! });
          for (const write of nestedWrites) {
            expect(write.fence).toEqual({
              runId: delegatedRunId,
              ownerId: ownership!.ownerId,
              generation: ownership!.generation,
            });
          }
        } else {
          const second = await child.stream('Answer the next question.', { requestContext, runId: 'child-run' });
          const secondAnswer = readAnswer(second);
          await vi.waitFor(() => expect(childModel.prompts.length).toBeGreaterThan(0), { timeout: 2_000 });
          expect(await secondAnswer).toBe('child answer');
          const childWrites = writes.filter(write => write.claimRunId === 'child-run');
          expect(childWrites.length).toBeGreaterThan(0);
          const ownership = await workflows.getRunOwnership({ runId: 'child-run' });
          for (const write of childWrites) {
            expect(write.fence).toEqual({
              runId: 'child-run',
              ownerId: ownership!.ownerId,
              generation: ownership!.generation,
            });
          }
        }
      }
      expect(childModel.prompts).toHaveLength(1);
      expect(completedRunIds.size).toBe(2);
      await vi.waitFor(async () => {
        for (const runId of completedRunIds) {
          expect(await workflows.getRunOwnership({ runId })).toMatchObject({ live: false });
        }
      });
    } finally {
      releaseParent.resolve();
      releaseChild.resolve();
      await mastra.shutdown();
      handleSpy.mockRestore();
      for (const spy of resultsSpies) spy.mockRestore();
      delivery.disable();
      await pubsub.close();
    }
  },
  15_000,
);

const instances: Mastra[] = [];
afterEach(async () => {
  for (const mastra of instances.splice(0)) {
    await stopDurableExecutionParticipants(mastra);
    await mastra.pubsub.close();
  }
  __resetExecutionFencesForTests();
  vi.useRealTimers();
});

async function createExecution(storageBacked = true, coordinatorRenews = false) {
  const storage = new InMemoryStore();
  const workflowsStore = (await storage.getStore('workflows'))!;
  const pubsub = new EventEmitterPubSub();
  const mastra = new Mastra({ storage, pubsub });
  instances.push(mastra);
  const coordinator = await ExecutionFence.claim({
    workflowsStore: storageBacked ? workflowsStore : undefined,
    leaseProvider: pubsub,
    agentId: 'agent',
    runId: 'run',
    mode: 'acquire',
  });
  if (!coordinatorRenews) coordinator.stopHeartbeat();
  const event: Event = {
    id: 'delivery',
    type: 'workflow.step.run',
    runId: 'run',
    createdAt: new Date(),
    data: {
      workflowId: 'durable-agentic-loop',
      requestContext: { [MASTRA_DURABLE_EXECUTIONS_KEY]: { run: coordinator.claim } },
    },
  };
  return { workflowsStore, pubsub, mastra, coordinator, event };
}

it("keeps a remote claim alive across broker gaps, ignoring a different execution's finish", async () => {
  vi.useFakeTimers();
  const { workflowsStore, pubsub, mastra, coordinator, event } = await createExecution();
  await participateInDurableExecution(mastra, event, async () => {});
  await pubsub.publish('workflows-finish', {
    type: 'workflow.end',
    runId: 'run',
    data: {
      ...event.data,
      requestContext: { [MASTRA_DURABLE_EXECUTIONS_KEY]: { run: { ...coordinator.claim, executionId: 'different' } } },
    },
  });
  await vi.advanceTimersByTimeAsync(EXECUTION_LEASE_TTL_MS * 2);
  expect(await workflowsStore.getRunOwnership({ runId: 'run' })).toMatchObject({
    live: true,
    ownerId: coordinator.executionId,
    generation: coordinator.generation,
  });
  await pubsub.publish('workflows-finish', { type: 'workflow.end', runId: 'run', data: event.data });
  await vi.advanceTimersByTimeAsync(EXECUTION_LEASE_TTL_MS * 2);
  expect(await workflowsStore.getRunOwnership({ runId: 'run' })).toMatchObject({ live: true });
  await settleEventedDurableExecution(mastra, { ...event, type: 'workflow.end' });
  expect(await workflowsStore.getRunOwnership({ runId: 'run' })).toMatchObject({ live: false });
});

it("reports a failed run to the Agent's and Mastra's run hooks once, from the process that settles it", async () => {
  const storage = new InMemoryStore();
  const workflowsStore = (await storage.getStore('workflows'))!;
  const pubsub = new EventEmitterPubSub();
  const reported: { level: string; event: any }[] = [];
  const agent = new Agent({
    id: 'agent',
    name: 'agent',
    instructions: 'Help.',
    model: new MockLanguageModelV2(),
    runHooks: { onError: event => void reported.push({ level: 'agent', event }) },
  });
  const mastra = new Mastra({
    storage,
    pubsub,
    logger: false,
    agents: { agent },
    runHooks: { onError: event => void reported.push({ level: 'mastra', event }) },
  });
  instances.push(mastra);
  const coordinator = await ExecutionFence.claim({
    workflowsStore,
    leaseProvider: pubsub,
    agentId: 'agent',
    runId: 'run',
    mode: 'acquire',
  });
  coordinator.stopHeartbeat();
  const event: Event = {
    id: 'delivery',
    type: 'workflow.step.run',
    runId: 'run',
    createdAt: new Date(),
    data: {
      workflowId: 'durable-agentic-loop',
      requestContext: { [MASTRA_DURABLE_EXECUTIONS_KEY]: { run: coordinator.claim } },
    },
  };
  await participateInDurableExecution(mastra, event, async () => {});

  const failure = {
    ...event,
    type: 'workflow.fail',
    data: { ...event.data, prevResult: { status: 'failed', error: { name: 'Error', message: 'tool broke' } } },
  };
  await settleEventedDurableExecution(mastra, failure);
  // Redelivered after the claim was released: the run was already reported.
  await settleEventedDurableExecution(mastra, failure);

  expect(reported.map(({ level }) => level)).toEqual(['mastra', 'agent']);
  expect(reported[1]!.event).toMatchObject({
    eventId: 'run:error',
    agentId: 'agent',
    runId: 'run',
    error: { name: 'Error', message: 'tool broke' },
  });
});

it("leaves a run's end to its workers' run hooks when this process can't verify it still observes the run", async () => {
  const pubsub = sharedPubSub();
  const storage = new InMemoryStore();
  const reported: string[] = [];
  const { model } = deliveryModel('done');
  const agent = new Agent({
    id: 'agent',
    name: 'agent',
    instructions: 'Answer.',
    model,
    durable: { executionEngine: 'evented' },
    runHooks: {
      onFinish: () => void reported.push('onFinish'),
      onError: () => void reported.push('onError'),
    },
  });
  const mastra = new Mastra({ agents: { agent }, storage, pubsub, logger: false });
  instances.push(mastra);
  await mastra.startWorkers();
  const engine = (agent as any).executionEngine;
  const startRun = engine.startRun.bind(engine);
  // The workers finish the run, then this observer loses the claim it can verify. The run did not fail.
  vi.spyOn(engine, 'startRun').mockImplementation(async (run: any, ...rest: unknown[]) => {
    await startRun(run, ...rest);
    throw new DurableExecutionFenceError(EXECUTION_UNVERIFIED_ERROR_ID, {
      agentId: 'agent',
      runId: run.runId,
      executionId: 'observer',
    });
  });
  const emitError = vi.spyOn(agent as any, 'emitError');

  const output = await mastra.getAgent('agent').stream('Answer.');
  await output.consumeStream();
  await vi.waitFor(() => expect(emitError).toHaveBeenCalled());
  await (emitError.mock.results[0]!.value as Promise<void>);

  expect(reported).toEqual(['onFinish']);
});

it('fences only the explicitly declared ancestor chain, including unclaimed intermediate workflows', async () => {
  const { workflowsStore, pubsub, mastra, coordinator, event } = await createExecution();
  const descendant: Event = {
    ...event,
    runId: 'leaf',
    data: {
      ...event.data,
      parentWorkflow: { runId: 'middle', parentWorkflow: { runId: 'run' } },
    },
  };
  await participateInDurableExecution(mastra, descendant, async () => {
    for (const runId of ['run', 'middle', 'leaf']) {
      expect(resolveRunFence(workflowsStore, undefined, runId)).toEqual({
        runId: 'run',
        generation: coordinator.generation,
        ownerId: coordinator.executionId,
      });
    }
    expect(resolveRunFence(workflowsStore, undefined, 'unrelated')).toBeUndefined();
    await ExecutionFence.claim({
      workflowsStore,
      leaseProvider: pubsub,
      agentId: 'agent',
      runId: 'run',
      mode: 'takeover',
    });
    await expect(workflowsStore.deleteWorkflowRunById({ workflowName: 'nested', runId: 'leaf' })).rejects.toMatchObject(
      {
        id: RUN_FENCE_CONFLICT_ERROR_ID,
      },
    );
  });
});

it('does not classify a claim without an agent identity as a storage-fenced delivery', async () => {
  const { mastra, workflowsStore, event, coordinator } = await createExecution();
  const claim = { executionId: coordinator.executionId, generation: coordinator.generation };
  const requestContext = new RequestContext([[MASTRA_DURABLE_EXECUTIONS_KEY, { run: claim }]]);
  expect(isStorageFencedExecution(requestContext, 'run')).toBe(false);
  await participateInDurableExecution(
    mastra,
    { ...event, data: { ...event.data, requestContext: { [MASTRA_DURABLE_EXECUTIONS_KEY]: { run: claim } } } },
    async () => {
      expect(resolveRunFence(workflowsStore, undefined, 'run')).toBeUndefined();
    },
  );
});

it.each(['workflow.end', 'workflow.cancel'])(
  'rejects stale %s before its handler can mutate a successor',
  async type => {
    const { workflowsStore, pubsub, mastra, event } = await createExecution();
    await participateInDurableExecution(mastra, event, async () => {});
    const successor = await ExecutionFence.claim({
      workflowsStore,
      leaseProvider: pubsub,
      agentId: 'agent',
      runId: 'run',
      mode: 'takeover',
    });
    const handler = vi.fn(async () => {});
    await expect(participateInDurableExecution(mastra, { ...event, type }, handler)).rejects.toMatchObject({
      id: EXECUTION_SUPERSEDED_ERROR_ID,
    });
    expect(handler).not.toHaveBeenCalled();
    expect(await workflowsStore.getRunOwnership({ runId: 'run' })).toMatchObject({
      ownerId: successor.executionId,
      live: true,
    });
  },
);

it('retries conditional terminal cleanup after release without renewing or transferring ownership', async () => {
  const { workflowsStore, mastra, event, coordinator } = await createExecution();
  const terminal = { ...event, type: 'workflow.end' };
  await participateInDurableExecution(mastra, event, async () => {});
  await settleEventedDurableExecution(mastra, terminal);
  expect(await retrySettledDurableExecution(mastra, terminal)).toBe(true);
  expect(await workflowsStore.getRunOwnership({ runId: 'run' })).toMatchObject({
    ownerId: coordinator.executionId,
    generation: coordinator.generation,
    leaseExpiresAt: null,
  });
});

/** The participant fence a delivery of `event` left renewing the shared claim in this process. */
async function heldParticipantRenewal(execution: Awaited<ReturnType<typeof createExecution>>) {
  const { workflowsStore, mastra, coordinator, event } = execution;
  await participateInDurableExecution(mastra, event, async () => {});
  const participant = mastra.__getRunScope('run')!.get(DURABLE_PARTICIPANT_FENCES)!.get(coordinator.executionId)!;
  const lost = vi.fn();
  participant.onLost(lost);
  const renew = workflowsStore.renewRunOwnership.bind(workflowsStore);
  let deliver!: () => void;
  const delivery = new Promise<void>(resolve => (deliver = resolve));
  let sent!: () => void;
  const renewalSent = new Promise<void>(resolve => (sent = resolve));
  let renewed: boolean | undefined;
  vi.spyOn(workflowsStore, 'renewRunOwnership').mockImplementationOnce(async args => {
    sent();
    await delivery;
    const result = await renew(args);
    renewed = result.renewed;
    return result;
  });
  await vi.advanceTimersByTimeAsync(EXECUTION_LEASE_RENEW_INTERVAL_MS);
  await renewalSent;
  return { participant, lost, deliver, renewed: () => renewed };
}

// The worker that settles a shared run releases the claim its participant is still renewing. (#30206)
it('does not mark a participant lost when its renewal reaches storage after the worker released the suspended run (#30206)', async () => {
  vi.useFakeTimers();
  const execution = await createExecution();
  const { workflowsStore, mastra, coordinator, event } = execution;
  const { participant, lost, deliver, renewed } = await heldParticipantRenewal(execution);

  await settleEventedDurableExecution(mastra, { ...event, type: 'workflow.suspend' });
  expect(await workflowsStore.getRunOwnership({ runId: 'run' })).toMatchObject({
    ownerId: coordinator.executionId,
    generation: coordinator.generation,
    leaseExpiresAt: null,
  });
  deliver();
  await vi.advanceTimersByTimeAsync(0);

  expect(renewed()).toBe(false);
  expect(participant.isLost()).toBe(false);
  expect(lost).not.toHaveBeenCalled();
});

/**
 * Another process sharing only `storage` and `pubsub` with this one: a fresh module registry, so no execution state
 * kept in module memory crosses over.
 */
async function otherProcess(storage: NonNullable<ReturnType<Mastra['getStorage']>>, pubsub: EventEmitterPubSub) {
  vi.resetModules();
  const fences = await import('./execution-fence');
  const evented = await import('./evented-execution');
  const { Mastra: OtherMastra } = await import('../../mastra');
  expect(fences.ExecutionFence).not.toBe(ExecutionFence);
  const mastra = new OtherMastra({ storage, pubsub, logger: false });
  onTestFinished(async () => {
    await evented.stopDurableExecutionParticipants(mastra);
    fences.__resetExecutionFencesForTests();
  });
  return { mastra, fences, evented };
}

// The API process's coordinator and the worker settling the run live in different processes that share storage. The
// worker's release only shows in the ownership record, which still names the coordinator's claim. (#30206)
it('does not mark a coordinator lost when a worker in another process released the suspended run before its renewal landed (#30206)', async () => {
  vi.useFakeTimers();
  const storage = new InMemoryStore();
  const workflowsStore = (await storage.getStore('workflows'))!;
  const pubsub = new EventEmitterPubSub();
  const mastra = new Mastra({ storage, pubsub, logger: false });
  instances.push(mastra);
  const coordinator = await ExecutionFence.claim({
    workflowsStore,
    leaseProvider: pubsub,
    agentId: 'agent',
    runId: 'run',
    mode: 'acquire',
  });
  onTestFinished(() => coordinator.stopHeartbeat());
  const lost = vi.fn();
  coordinator.onLost(lost);
  const renew = workflowsStore.renewRunOwnership.bind(workflowsStore);
  const delivery = Promise.withResolvers<void>();
  const renewals: boolean[] = [];
  vi.spyOn(workflowsStore, 'renewRunOwnership').mockImplementation(async args => {
    if (renewals.length === 0) await delivery.promise;
    const result = await renew(args);
    renewals.push(result.renewed);
    return result;
  });
  await vi.advanceTimersByTimeAsync(EXECUTION_LEASE_RENEW_INTERVAL_MS);

  const worker = await otherProcess(storage, pubsub);
  const suspension: Event = {
    id: 'suspend',
    type: 'workflow.suspend',
    runId: 'run',
    createdAt: new Date(),
    data: {
      workflowId: 'durable-agentic-loop',
      requestContext: { [MASTRA_DURABLE_EXECUTIONS_KEY]: { run: coordinator.claim } },
    },
  };
  await worker.evented.settleEventedDurableExecution(worker.mastra, suspension);
  expect(await workflowsStore.getRunOwnership({ runId: 'run' })).toMatchObject({
    ownerId: coordinator.executionId,
    generation: coordinator.generation,
    leaseExpiresAt: null,
  });
  delivery.resolve();
  await vi.advanceTimersByTimeAsync(0);

  expect(renewals).toEqual([false]);
  expect(coordinator.isLost()).toBe(false);
  expect(lost).not.toHaveBeenCalled();

  // A release that nothing settles, such as an abandoned terminal, must still reach a coordinator that keeps waiting:
  // its next renewal finds the claim still released and reports the loss.
  await vi.advanceTimersByTimeAsync(EXECUTION_LEASE_RENEW_INTERVAL_MS);
  expect(renewals).toEqual([false, false]);
  expect(coordinator.isLost()).toBe(true);
});

// Documented limit: across processes the release only shows in the ownership record, and the next claim overwrites it.
// A renewal that reaches storage after another execution has claimed the run sees a newer generation and counts as a
// takeover, even though this run's own release came first. (#30206)
it('marks a coordinator lost when its renewal lands after a remote release and a new claim of the run (#30206)', async () => {
  vi.useFakeTimers();
  const storage = new InMemoryStore();
  const workflowsStore = (await storage.getStore('workflows'))!;
  const pubsub = new EventEmitterPubSub();
  const mastra = new Mastra({ storage, pubsub, logger: false });
  instances.push(mastra);
  const coordinator = await ExecutionFence.claim({
    workflowsStore,
    leaseProvider: pubsub,
    agentId: 'agent',
    runId: 'run',
    mode: 'acquire',
  });
  onTestFinished(() => coordinator.stopHeartbeat());
  const lost = vi.fn();
  coordinator.onLost(lost);
  const renew = workflowsStore.renewRunOwnership.bind(workflowsStore);
  const delivery = Promise.withResolvers<void>();
  const renewals: boolean[] = [];
  vi.spyOn(workflowsStore, 'renewRunOwnership').mockImplementation(async args => {
    if (renewals.length === 0) await delivery.promise;
    const result = await renew(args);
    renewals.push(result.renewed);
    return result;
  });
  await vi.advanceTimersByTimeAsync(EXECUTION_LEASE_RENEW_INTERVAL_MS);

  const worker = await otherProcess(storage, pubsub);
  const suspension: Event = {
    id: 'suspend',
    type: 'workflow.suspend',
    runId: 'run',
    createdAt: new Date(),
    data: {
      workflowId: 'durable-agentic-loop',
      requestContext: { [MASTRA_DURABLE_EXECUTIONS_KEY]: { run: coordinator.claim } },
    },
  };
  await worker.evented.settleEventedDurableExecution(worker.mastra, suspension);
  const next = await worker.fences.ExecutionFence.claim({
    workflowsStore,
    leaseProvider: pubsub,
    agentId: 'agent',
    runId: 'run',
    mode: 'acquire',
  });
  onTestFinished(() => next.stopHeartbeat());
  expect(next.generation).toBeGreaterThan(coordinator.generation);
  expect(await workflowsStore.getRunOwnership({ runId: 'run' })).toMatchObject({
    ownerId: next.executionId,
    generation: next.generation,
    live: true,
  });
  delivery.resolve();
  await vi.advanceTimersByTimeAsync(0);

  expect(renewals).toEqual([false]);
  expect(coordinator.isLost()).toBe(true);
  expect(lost).toHaveBeenCalledTimes(1);
});

// The documented limit with a real resume(): the API process holds the suspended run's coordinator and makes the new
// claim by resuming the run, and a worker in another process settled the suspension. The coordinator's held renewal
// then lands after the resume's claim, sees a newer generation and marks the suspended run lost. This pins what the
// resumed stream does then. (#30206)
it('streams a resumed EventedAgent run to its finish when the suspended run is marked lost after the resume claimed it (#30206)', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const broker = sharedBroker({ leases: true, redeliversUnacked: true });
  const storage = new InMemoryStore();
  const workflows = (await storage.getStore('workflows'))!;

  // Hold every renewal the heartbeats send while the first model call is pending.
  const renew = workflows.renewRunOwnership.bind(workflows);
  const renewal = Promise.withResolvers<void>();
  let holding = false;
  const held: Array<Promise<boolean>> = [];
  vi.spyOn(workflows, 'renewRunOwnership').mockImplementation(args => {
    if (!holding) return renew(args);
    const result = renewal.promise.then(() => renew(args));
    held.push(result.then(({ renewed }) => renewed));
    return result;
  });

  // The first call asks to run `lookup`. The resumed call waits until the suspended run was marked lost.
  const entered = Promise.withResolvers<void>();
  const firstCall = Promise.withResolvers<void>();
  const resumedCall = Promise.withResolvers<void>();
  let calls = 0;
  const model = new MockLanguageModelV2({
    doStream: async () => {
      const call = ++calls;
      if (call === 1) {
        entered.resolve();
        await firstCall.promise;
      } else {
        await resumedCall.promise;
      }
      return {
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          ...(call === 1
            ? [{ type: 'tool-call' as const, toolCallId: 'call-1', toolName: 'lookup', input: '{}' }]
            : [
                { type: 'text-start' as const, id: 'text' },
                { type: 'text-delta' as const, id: 'text', delta: 'resumed answer' },
                { type: 'text-end' as const, id: 'text' },
              ]),
          {
            type: 'finish',
            finishReason: call === 1 ? 'tool-calls' : 'stop',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          },
        ]),
      };
    },
  });
  const execute = vi.fn(async () => ({ found: true }));
  const lookupConfig = {
    id: 'lookup',
    description: 'Look something up',
    inputSchema: z.object({}),
    requireApproval: true,
    execute,
  };

  // The API process: this module registry. It runs no workers.
  const apiPubsub = broker.connect();
  const apiAgent = createEventedAgent({
    agent: new Agent({
      id: 'agent',
      name: 'agent',
      instructions: 'Answer.',
      model,
      tools: { lookup: createTool(lookupConfig) },
    }),
    pubsub: apiPubsub,
  });
  const api = new Mastra({ agents: { agent: apiAgent }, storage, pubsub: apiPubsub, workers: false, logger: false });

  // The worker process: a fresh module registry, sharing only storage and the broker.
  vi.resetModules();
  const workerFences = await import('./execution-fence');
  expect(workerFences.ExecutionFence).not.toBe(ExecutionFence);
  const { createEventedAgent: createWorkerAgent } = await import('./create-evented-agent');
  const { Agent: WorkerAgent } = await import('../agent');
  const { Mastra: WorkerMastra } = await import('../../mastra');
  const { createTool: createWorkerTool } = await import('../../tools');
  const workerPubsub = broker.connect();
  const worker = new WorkerMastra({
    agents: {
      agent: createWorkerAgent({
        agent: new WorkerAgent({
          id: 'agent',
          name: 'agent',
          instructions: 'Answer.',
          model,
          tools: { lookup: createWorkerTool(lookupConfig) },
        }),
        pubsub: workerPubsub,
      }),
    },
    storage,
    pubsub: workerPubsub,
    logger: false,
  });
  onTestFinished(async () => {
    renewal.resolve();
    firstCall.resolve();
    resumedCall.resolve();
    await api.shutdown();
    await worker.shutdown();
    workerFences.__resetExecutionFencesForTests();
    await apiPubsub.close();
    await workerPubsub.close();
  });
  await worker.startWorkers();

  const started = await apiAgent.stream('Look it up', { requireToolApproval: true });
  const { runId } = started;
  void drainStream(started.fullStream);
  await entered.promise;
  const coordinator = ExecutionFence.getLocalActive(runId)!;
  expect(coordinator).toBeDefined();
  const lost = vi.fn();
  coordinator.onLost(lost);

  holding = true;
  await vi.advanceTimersByTimeAsync(EXECUTION_LEASE_RENEW_INTERVAL_MS);
  holding = false;
  expect(held.length).toBeGreaterThanOrEqual(1);
  firstCall.resolve();
  await vi.waitFor(
    async () =>
      expect(await workflows.getRunOwnership({ runId })).toMatchObject({
        ownerId: coordinator.executionId,
        generation: coordinator.generation,
        leaseExpiresAt: null,
      }),
    { timeout: 5_000 },
  );
  await coordinator.whenSettled;

  // The resume claims the run before the coordinator's renewal lands.
  const resumed = await apiAgent.resume(runId, { approved: true });
  const claimed = await workflows.getRunOwnership({ runId });
  expect(claimed?.generation).toBeGreaterThan(coordinator.generation!);
  expect(claimed?.live).toBe(true);
  renewal.resolve();
  expect(await Promise.all(held)).not.toContain(true);
  await vi.waitFor(() => expect(coordinator.isLost()).toBe(true));
  expect(lost).toHaveBeenCalledTimes(1);

  resumedCall.resolve();
  const chunks = await Promise.race([
    drainStream(resumed.fullStream),
    new Promise<'still open'>(resolve => setTimeout(() => resolve('still open'), 5_000)),
  ]);
  if (chunks === 'still open') throw new Error('the resumed stream was still open after 5s');
  expect(chunks.map(chunk => chunk.type)).toContain('finish');
  expect(JSON.stringify(chunks)).toContain('resumed answer');
  expect(execute).toHaveBeenCalledTimes(1);
}, 30_000);

// An abandoned release in this process is known at once: nothing will settle the run, so the coordinator's first failed
// renewal after it reports the loss, as before #30206, without the grace a release made elsewhere gets. (#30206)
it('marks a coordinator lost on its first failed renewal after this process abandoned the run (#30206)', async () => {
  vi.useFakeTimers();
  const storage = new InMemoryStore();
  const workflowsStore = (await storage.getStore('workflows'))!;
  const pubsub = new EventEmitterPubSub();
  const mastra = new Mastra({ storage, pubsub, logger: false });
  instances.push(mastra);
  const coordinator = await ExecutionFence.claim({
    workflowsStore,
    leaseProvider: pubsub,
    agentId: 'agent',
    runId: 'run',
    mode: 'acquire',
  });
  onTestFinished(() => coordinator.stopHeartbeat());
  const lost = vi.fn();
  coordinator.onLost(lost);
  const renew = workflowsStore.renewRunOwnership.bind(workflowsStore);
  const renewals: boolean[] = [];
  vi.spyOn(workflowsStore, 'renewRunOwnership').mockImplementation(async args => {
    const result = await renew(args);
    renewals.push(result.renewed);
    return result;
  });
  const terminal: Event = {
    id: 'abandoned-fail',
    type: 'workflow.fail',
    runId: 'run',
    createdAt: new Date(),
    data: {
      workflowId: 'durable-agentic-loop',
      runId: 'run',
      requestContext: { [MASTRA_DURABLE_EXECUTIONS_KEY]: { run: coordinator.claim } },
    },
  };

  await stopAbandonedDurableExecution(mastra, terminal, false);
  expect(await workflowsStore.getRunOwnership({ runId: 'run' })).toMatchObject({
    ownerId: coordinator.executionId,
    generation: coordinator.generation,
    leaseExpiresAt: null,
  });
  await vi.advanceTimersByTimeAsync(EXECUTION_LEASE_RENEW_INTERVAL_MS);

  expect(renewals).toEqual([false]);
  expect(coordinator.isLost()).toBe(true);
  expect(lost).toHaveBeenCalledTimes(1);
});

// The worker in this process publishes the run's suspension, then releases the claim. If the suspension never reaches
// the coordinator (the broker accepted it but never delivered it), the coordinator must still stop waiting: its first
// failed renewal after the release gets one interval of grace, as a release seen from another process does, and the
// next one reports the loss, so the caller's stream ends with an error instead of staying open. (#30206)
it('ends the stream with an error when the suspension of a shared EventedAgent run never reaches its coordinator (#30206)', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const pubsub = sharedPubSub();
  const storage = new InMemoryStore();
  const workflows = (await storage.getStore('workflows'))!;
  const run = await startSuspendingSharedRun({ pubsub, storage });
  const { runId, coordinator } = run;
  expect(run.sharedExecution).toBe(true);
  const publish = pubsub.publish.bind(pubsub);
  const undelivered: string[] = [];
  vi.spyOn(pubsub, 'publish').mockImplementation(async (topic, event) => {
    if (topic === 'workflows-finish' && event.runId === runId) {
      undelivered.push(event.type);
      return;
    }
    return publish(topic, event);
  });

  run.releaseModel();
  await vi.waitFor(
    async () =>
      expect(await workflows.getRunOwnership({ runId })).toMatchObject({
        ownerId: coordinator.executionId,
        generation: coordinator.generation,
        leaseExpiresAt: null,
      }),
    { timeout: 5_000 },
  );
  expect(undelivered).toContain('workflow.suspend');

  await vi.advanceTimersByTimeAsync(EXECUTION_LEASE_RENEW_INTERVAL_MS);
  expect(coordinator.isLost()).toBe(false);
  await vi.advanceTimersByTimeAsync(EXECUTION_LEASE_RENEW_INTERVAL_MS);
  expect(coordinator.isLost()).toBe(true);

  // The caller hears of the loss a renewal interval after it, on a real timer.
  const chunks = await Promise.race([
    run.streamed,
    new Promise<'still open'>(resolve =>
      setTimeout(() => resolve('still open'), 2 * EXECUTION_LEASE_RENEW_INTERVAL_MS),
    ),
  ]);
  expect(chunks).not.toBe('still open');
  expect(chunks === 'still open' ? undefined : chunks.at(-1)?.type).toBe('error');
}, 30_000);

// Two workers in one process share a run. Settling it in one worker does not tear down the other worker's participant.
// If that participant is still running, its first failed renewal after the release gets the same grace, and the next
// one marks it lost, so its publishes are dropped from then on. (#30206)
it('marks a participant in another worker of this process lost once it outlives the release of the run (#30206)', async () => {
  vi.useFakeTimers();
  const { workflowsStore, pubsub, mastra, coordinator, event } = await createExecution();
  const other = new Mastra({ storage: mastra.getStorage()!, pubsub, logger: false });
  instances.push(other);
  await participateInDurableExecution(other, event, async () => {});
  const participant = other.__getRunScope('run')!.get(DURABLE_PARTICIPANT_FENCES)!.get(coordinator.executionId)!;
  const lost = vi.fn();
  participant.onLost(lost);
  const renew = workflowsStore.renewRunOwnership.bind(workflowsStore);
  const renewals: boolean[] = [];
  vi.spyOn(workflowsStore, 'renewRunOwnership').mockImplementation(async args => {
    const result = await renew(args);
    renewals.push(result.renewed);
    return result;
  });

  await settleEventedDurableExecution(mastra, { ...event, type: 'workflow.suspend' });
  expect(await workflowsStore.getRunOwnership({ runId: 'run' })).toMatchObject({
    ownerId: coordinator.executionId,
    generation: coordinator.generation,
    leaseExpiresAt: null,
  });
  await vi.advanceTimersByTimeAsync(EXECUTION_LEASE_RENEW_INTERVAL_MS);
  expect(renewals).toEqual([false]);
  expect(participant.isLost()).toBe(false);

  await vi.advanceTimersByTimeAsync(EXECUTION_LEASE_RENEW_INTERVAL_MS);
  expect(renewals).toEqual([false, false]);
  expect(participant.isLost()).toBe(true);
  expect(lost).toHaveBeenCalledTimes(1);
});

// Two workers share a run: the one settling the suspension releases the claim that a participant in the other worker
// is still renewing. (#30206)
it('does not mark a participant in another worker lost when this worker released the suspended run before its renewal landed (#30206)', async () => {
  vi.useFakeTimers();
  const { workflowsStore, pubsub, mastra, coordinator, event } = await createExecution();
  const other = await otherProcess(mastra.getStorage()!, pubsub);
  await other.evented.participateInDurableExecution(other.mastra, event, async () => {});
  const participant = other.mastra
    .__getRunScope('run')!
    .get(other.fences.DURABLE_PARTICIPANT_FENCES)!
    .get(coordinator.executionId)!;
  const lost = vi.fn();
  participant.onLost(lost);
  const renew = workflowsStore.renewRunOwnership.bind(workflowsStore);
  const delivery = Promise.withResolvers<void>();
  const sent = Promise.withResolvers<void>();
  let renewed: boolean | undefined;
  vi.spyOn(workflowsStore, 'renewRunOwnership').mockImplementationOnce(async args => {
    sent.resolve();
    await delivery.promise;
    const result = await renew(args);
    renewed = result.renewed;
    return result;
  });
  await vi.advanceTimersByTimeAsync(EXECUTION_LEASE_RENEW_INTERVAL_MS);
  await sent.promise;

  await settleEventedDurableExecution(mastra, { ...event, type: 'workflow.suspend' });
  expect(await workflowsStore.getRunOwnership({ runId: 'run' })).toMatchObject({
    ownerId: coordinator.executionId,
    generation: coordinator.generation,
    leaseExpiresAt: null,
  });
  delivery.resolve();
  await vi.advanceTimersByTimeAsync(0);

  expect(renewed).toBe(false);
  expect(participant.isLost()).toBe(false);
  expect(lost).not.toHaveBeenCalled();
});

it('still marks a participant lost when a takeover rejected its renewal before the worker released the claim (#30206)', async () => {
  vi.useFakeTimers();
  const execution = await createExecution();
  const { workflowsStore, pubsub, mastra, coordinator } = execution;
  const { participant, lost, deliver, renewed } = await heldParticipantRenewal(execution);
  const successor = await ExecutionFence.claim({
    workflowsStore,
    leaseProvider: pubsub,
    agentId: 'agent',
    runId: 'run',
    mode: 'takeover',
  });

  // The release is fenced to the captured claim, so it leaves the successor's claim alone and reports it.
  await ExecutionFence.releaseSharedClaim(mastra, 'run', coordinator.claim, 'settled');
  deliver();
  await vi.advanceTimersByTimeAsync(0);

  expect(renewed()).toBe(false);
  expect(participant.isLost()).toBe(true);
  expect(lost).toHaveBeenCalledTimes(1);
  expect(await workflowsStore.getRunOwnership({ runId: 'run' })).toMatchObject({
    ownerId: successor.executionId,
    live: true,
  });
  successor.stopHeartbeat();
});

async function seedRunningRows(
  workflowsStore: Awaited<ReturnType<typeof createExecution>>['workflowsStore'],
  status: 'running' | 'suspended' = 'running',
) {
  for (const workflowName of [DurableStepIds.AGENTIC_LOOP, DurableStepIds.AGENTIC_EXECUTION]) {
    await workflowsStore.persistWorkflowSnapshot({
      workflowName,
      runId: 'run',
      snapshot: { runId: 'run', status, value: {}, context: {} } as any,
    });
  }
}

async function storedRows(workflowsStore: Awaited<ReturnType<typeof createExecution>>['workflowsStore']) {
  const rows: string[] = [];
  for (const workflowName of [DurableStepIds.AGENTIC_LOOP, DurableStepIds.AGENTIC_EXECUTION]) {
    if (await workflowsStore.getWorkflowRunById({ runId: 'run', workflowName })) rows.push(workflowName);
  }
  return rows;
}

it('rejects terminal cleanup when a takeover lands between the ownership check and the snapshot delete', async () => {
  const { workflowsStore, pubsub, mastra, event } = await createExecution();
  await seedRunningRows(workflowsStore);
  const remove = workflowsStore.deleteWorkflowRunById.bind(workflowsStore);
  let successor: ExecutionFence | undefined;
  const deletion = vi.spyOn(workflowsStore, 'deleteWorkflowRunById').mockImplementationOnce(async args => {
    successor = await ExecutionFence.claim({
      workflowsStore,
      leaseProvider: pubsub,
      agentId: 'agent',
      runId: 'run',
      mode: 'takeover',
    });
    successor.stopHeartbeat();
    return remove(args);
  });

  await expect(settleEventedDurableExecution(mastra, { ...event, type: 'workflow.end' })).rejects.toMatchObject({
    id: RUN_FENCE_CONFLICT_ERROR_ID,
  });

  expect(deletion).toHaveBeenCalledTimes(1);
  expect(await storedRows(workflowsStore)).toEqual([DurableStepIds.AGENTIC_LOOP, DurableStepIds.AGENTIC_EXECUTION]);
  expect(await workflowsStore.getRunOwnership({ runId: 'run' })).toMatchObject({
    ownerId: successor?.executionId,
    generation: successor?.generation,
    live: true,
  });
});

it('keeps the claim when a terminal snapshot delete fails partway, and clears both rows on redelivery', async () => {
  const { workflowsStore, mastra, event, coordinator } = await createExecution();
  await seedRunningRows(workflowsStore);
  const terminal = { ...event, type: 'workflow.end' };
  const remove = workflowsStore.deleteWorkflowRunById.bind(workflowsStore);
  const deletion = vi
    .spyOn(workflowsStore, 'deleteWorkflowRunById')
    .mockImplementationOnce(remove)
    .mockRejectedValueOnce(new Error('storage unavailable'));

  await expect(settleEventedDurableExecution(mastra, terminal)).rejects.toThrow('storage unavailable');

  expect(await storedRows(workflowsStore)).toEqual([DurableStepIds.AGENTIC_EXECUTION]);
  const ownership = await workflowsStore.getRunOwnership({ runId: 'run' });
  expect(ownership).toMatchObject({ ownerId: coordinator.executionId, generation: coordinator.generation });
  expect(ownership?.leaseExpiresAt).not.toBeNull();
  expect(await retrySettledDurableExecution(mastra, terminal)).toBe(false);

  deletion.mockRestore();
  await settleEventedDurableExecution(mastra, terminal);
  expect(await storedRows(workflowsStore)).toEqual([]);
  expect(await workflowsStore.getRunOwnership({ runId: 'run' })).toMatchObject({
    ownerId: coordinator.executionId,
    generation: coordinator.generation,
    leaseExpiresAt: null,
  });
});
it('retries thread cleanup on a fresh worker after interruption between terminal lease releases', async () => {
  const { workflowsStore, pubsub, mastra, event, coordinator } = await createExecution();
  const threadKey = 'resource\u0000thread';
  await agentThreadStreamRuntime.claimDurableThreadLease(pubsub, 'run', 'thread', 'resource', coordinator.generation);
  event.data.requestContext[MASTRA_DURABLE_EXECUTIONS_KEY].run = {
    ...coordinator.claim,
    threadId: 'thread',
    resourceId: 'resource',
  };
  const terminal = { ...event, type: 'workflow.end' };
  vi.spyOn(agentThreadStreamRuntime, 'releaseDurableThreadLease').mockRejectedValueOnce(new Error('worker stopped'));
  await expect(settleEventedDurableExecution(mastra, terminal)).rejects.toThrow('worker stopped');
  const freshWorker = new Mastra({ storage: mastra.getStorage(), pubsub, logger: false });
  await expect(retrySettledDurableExecution(freshWorker, terminal)).resolves.toBe(true);
  expect(await pubsub.getLeaseOwner(threadKey)).toBeUndefined();
  expect(await workflowsStore.getRunOwnership({ runId: 'run' })).toMatchObject({ leaseExpiresAt: null });
});

it('finalizes cancellation of a suspended run after its execution claim is released', async () => {
  const pubsub = sharedPubSub();
  const storage = new InMemoryStore();
  const workflow = createWorkflow({ id: 'durable-agentic-loop', inputSchema: z.object({}), outputSchema: z.object({}) })
    .then(
      createStep({
        id: 'approval',
        inputSchema: z.object({}),
        outputSchema: z.object({}),
        execute: async ({ suspend }) => suspend({}),
      }),
    )
    .commit();
  const mastra = new Mastra({ storage, pubsub, workflows: { workflow }, logger: false });
  instances.push(mastra);
  const workflows = (await storage.getStore('workflows'))!;
  const coordinator = await ExecutionFence.claim({
    workflowsStore: workflows,
    leaseProvider: pubsub,
    agentId: 'agent',
    runId: 'suspended-run',
    mode: 'acquire',
  });
  const requestContext = new RequestContext([[MASTRA_DURABLE_EXECUTIONS_KEY, { 'suspended-run': coordinator.claim }]]);
  const published = vi.spyOn(pubsub, 'publish');
  try {
    const run = await workflow.createRun({ runId: 'suspended-run' });
    await mastra.startWorkers();
    expect((await run.start({ inputData: {}, requestContext })).status).toBe('suspended');
    await vi.waitFor(async () => {
      expect(await workflows.getRunOwnership({ runId: run.runId })).toMatchObject({ leaseExpiresAt: null });
    });
    published.mockClear();
    const renewed = vi.spyOn(workflows, 'renewRunOwnership');
    const followed = vi.spyOn(ExecutionFence, 'follow');
    await run.cancel();
    await vi.waitFor(
      () => {
        expect(
          published.mock.calls.some(
            ([topic, event]) =>
              topic === 'workflows-finish' &&
              event.type === 'workflow.end' &&
              event.runId === run.runId &&
              event.data?.prevResult?.status === 'canceled',
          ),
        ).toBe(true);
      },
      { timeout: 2_000 },
    );
    expect(renewed).not.toHaveBeenCalled();
    expect(followed).not.toHaveBeenCalled();
    expect(published.mock.calls).toContainEqual([
      'workflow.control',
      expect.objectContaining({ type: 'workflow.control.abort', runId: run.runId }),
    ]);
    expect(published.mock.calls).toContainEqual([
      'workflows',
      expect.objectContaining({
        runId: run.runId,
        type: 'workflow.end',
        data: expect.objectContaining({ prevResult: expect.objectContaining({ status: 'canceled' }) }),
      }),
    ]);
    expect(await workflows.getRunOwnership({ runId: run.runId })).toMatchObject({
      ownerId: coordinator.executionId,
      generation: coordinator.generation,
      leaseExpiresAt: null,
      live: false,
    });
  } finally {
    coordinator.stopHeartbeat();
    await mastra.shutdown();
    published.mockRestore();
    await pubsub.close();
  }
}, 15_000);

it('carries the execution claim on a cancel sent before the first step finishes', async () => {
  const pubsub = sharedPubSub();
  const storage = new InMemoryStore();
  const workflow = createWorkflow({ id: 'durable-agentic-loop', inputSchema: z.object({}), outputSchema: z.object({}) })
    .then(
      createStep({
        id: 'llm',
        inputSchema: z.object({}),
        outputSchema: z.object({}),
        execute: async ({ abortSignal }) => {
          await new Promise(resolve => abortSignal.addEventListener('abort', resolve, { once: true }));
          return {};
        },
      }),
    )
    .commit();
  const mastra = new Mastra({ storage, pubsub, workflows: { workflow }, logger: false });
  instances.push(mastra);
  const workflows = (await storage.getStore('workflows'))!;
  const coordinator = await ExecutionFence.claim({
    workflowsStore: workflows,
    leaseProvider: pubsub,
    agentId: 'agent',
    runId: 'first-step-run',
    mode: 'acquire',
  });
  const requestContext = new RequestContext([[MASTRA_DURABLE_EXECUTIONS_KEY, { 'first-step-run': coordinator.claim }]]);
  const published = vi.spyOn(pubsub, 'publish');
  try {
    const run = await workflow.createRun({ runId: 'first-step-run' });
    const persist = workflows.persistWorkflowSnapshot.bind(workflows);
    let canceled: Promise<void> | undefined;
    vi.spyOn(workflows, 'persistWorkflowSnapshot').mockImplementation(async args => {
      await persist(args);
      // Cancel in the window between the processor's running snapshot and the first step result.
      if (args.runId === run.runId && 'guardedOnlySnapshot' in args.snapshot) canceled ??= run.cancel();
    });
    await mastra.startWorkers();
    const result = run.start({ inputData: {}, requestContext });
    await vi.waitFor(() => expect(canceled).toBeDefined());
    await canceled;
    const cancel = published.mock.calls.find(
      ([topic, event]) => topic === 'workflows' && event.type === 'workflow.cancel',
    );
    expect(cancel?.[1].data?.requestContext).toMatchObject({
      [MASTRA_DURABLE_EXECUTIONS_KEY]: { 'first-step-run': coordinator.claim },
    });
    await result;
  } finally {
    coordinator.stopHeartbeat();
    await mastra.shutdown();
    published.mockRestore();
    await pubsub.close();
  }
}, 15_000);

it('does not admit a late step after the execution claim is released', async () => {
  const { mastra, event, coordinator } = await createExecution();
  await coordinator.settle(async () => true);
  let executed = false;
  await expect(
    participateInDurableExecution(mastra, event, async () => {
      executed = true;
    }),
  ).rejects.toMatchObject({ id: EXECUTION_SUPERSEDED_ERROR_ID });
  expect(executed).toBe(false);
});

it('does not abort local or remote successors when cancellation races a takeover', async () => {
  const { mastra, workflowsStore, pubsub, event, coordinator } = await createExecution();
  const local = new WorkflowEventProcessor({ mastra });
  const remote = new WorkflowEventProcessor({ mastra });
  await remote['ensureControlSubscription']();
  const releaseRemote = remote['retainRunsForStep'](['run']);
  const published = vi.spyOn(pubsub, 'publish');
  await coordinator.settle(async () => true);
  try {
    await participateInDurableExecution(mastra, { ...event, type: 'workflow.cancel' }, async () => {
      const successor = await ExecutionFence.claim({
        workflowsStore,
        leaseProvider: pubsub,
        agentId: 'agent',
        runId: 'run',
        mode: 'takeover',
      });
      const [localController, remoteController] = successor.run(
        () => [local['getOrCreateAbortController']('run'), remote['getOrCreateAbortController']('run')] as const,
      );
      await expect(
        local['processWorkflowCancel']({
          ...event.data,
          workflow: createWorkflow({
            id: event.data.workflowId,
            inputSchema: z.object({}),
            outputSchema: z.object({}),
          }).commit(),
          workflowId: event.data.workflowId,
          runId: 'run',
          executionPath: [],
          activeStepsPath: {},
          stepResults: {},
          resumeSteps: [],
          prevResult: { status: 'suspended', suspendPayload: {} },
          requestContext: event.data.requestContext,
        }),
      ).rejects.toMatchObject({ id: RUN_FENCE_CONFLICT_ERROR_ID });
      expect(localController.signal.aborted).toBe(false);
      expect(remoteController.signal.aborted).toBe(false);
      expect(published.mock.calls.some(([, delivery]) => delivery.type === 'workflow.end')).toBe(false);
      expect(await workflowsStore.getRunOwnership({ runId: 'run' })).toMatchObject({
        ownerId: successor.executionId,
        generation: successor.generation,
        live: true,
      });
    });
  } finally {
    releaseRemote();
    published.mockRestore();
  }
});

it.each(['local', 'remote'] as const)(
  'cancels independently claimed children without aborting successor attachments (%s)',
  async mode => {
    const { mastra, workflowsStore, pubsub, coordinator } = await createExecution();
    const processor = new WorkflowEventProcessor({ mastra });
    const release = processor['retainRunsForStep'](['run', 'child']);
    const parentWorkflow = { workflowId: 'durable-agentic-loop', runId: 'run', executionPath: [] };
    const firstChild = await ExecutionFence.claim({
      workflowsStore,
      leaseProvider: pubsub,
      agentId: 'child',
      runId: 'child',
      mode: 'acquire',
    });
    const child = await ExecutionFence.claim({
      workflowsStore,
      leaseProvider: pubsub,
      agentId: 'child',
      runId: 'child',
      mode: 'takeover',
    });
    firstChild.stopHeartbeat();
    const context = { [MASTRA_DURABLE_EXECUTIONS_KEY]: { run: coordinator.claim, child: child.claim } };
    const cancel = () =>
      mode === 'local'
        ? processor['cancelRunAndChildren']('run', coordinator.generation)
        : processor['abortRunFromControl']('run', coordinator.generation);
    try {
      expect(child.generation).not.toBe(coordinator.generation);
      const controller = child.run(() => processor['getOrCreateAbortController']('child', context, parentWorkflow));
      processor['parentChildRelationships'].set('child', 'run');
      cancel();
      expect(controller.signal.aborted).toBe(true);

      const parentSuccessor = await ExecutionFence.claim({
        workflowsStore,
        leaseProvider: pubsub,
        agentId: 'agent',
        runId: 'run',
        mode: 'takeover',
      });
      const childSuccessor = await ExecutionFence.claim({
        workflowsStore,
        leaseProvider: pubsub,
        agentId: 'child',
        runId: 'child',
        mode: 'takeover',
      });
      const successorController = childSuccessor.run(() =>
        processor['getOrCreateAbortController'](
          'child',
          {
            [MASTRA_DURABLE_EXECUTIONS_KEY]: { run: parentSuccessor.claim, child: childSuccessor.claim },
          },
          parentWorkflow,
        ),
      );
      cancel();
      expect(successorController.signal.aborted).toBe(false);
      expect(() => child.run(() => processor['getOrCreateAbortController']('child', context, parentWorkflow))).toThrow(
        expect.objectContaining({ id: EXECUTION_SUPERSEDED_ERROR_ID }),
      );
    } finally {
      release();
    }
  },
);

it.each(['local', 'remote'] as const)(
  'refreshes child attachments when only its parent takes over (%s)',
  async mode => {
    const { mastra, workflowsStore, pubsub, coordinator } = await createExecution();
    const processor = new WorkflowEventProcessor({ mastra });
    const release = processor['retainRunsForStep'](['run', 'child']);
    const parentWorkflow = { workflowId: 'durable-agentic-loop', runId: 'run', executionPath: [] };
    const child = await ExecutionFence.claim({
      workflowsStore,
      leaseProvider: pubsub,
      agentId: 'child',
      runId: 'child',
      mode: 'acquire',
    });
    const context = { [MASTRA_DURABLE_EXECUTIONS_KEY]: { run: coordinator.claim, child: child.claim } };
    const rootController = coordinator.run(() => processor['getOrCreateAbortController']('run', context));
    const original = child.run(() => processor['getOrCreateAbortController']('child', context, parentWorkflow));
    processor['parentChildRelationships'].set('child', 'run');
    await processor['ensureControlSubscription']();
    const cancel = async (generation: number) => {
      if (mode === 'local') processor['cancelRunAndChildren']('run', generation);
      else
        await pubsub.publish('workflow.control', {
          type: 'workflow.control.abort',
          runId: 'run',
          data: { generation },
        });
    };
    try {
      const parent = await ExecutionFence.claim({
        workflowsStore,
        leaseProvider: pubsub,
        agentId: 'agent',
        runId: 'run',
        mode: 'takeover',
      });
      const attached = child.run(() =>
        processor['getOrCreateAbortController'](
          'child',
          {
            [MASTRA_DURABLE_EXECUTIONS_KEY]: { run: parent.claim, child: child.claim },
          },
          parentWorkflow,
        ),
      );
      expect(attached).not.toBe(original);
      await cancel(coordinator.generation!);
      await vi.waitFor(() => expect(rootController.signal.aborted).toBe(true));
      expect(attached.signal.aborted).toBe(false);
      expect(() => child.run(() => processor['getOrCreateAbortController']('child', context, parentWorkflow))).toThrow(
        expect.objectContaining({ id: EXECUTION_SUPERSEDED_ERROR_ID }),
      );
      await cancel(parent.generation!);
      await vi.waitFor(() => expect(attached.signal.aborted).toBe(true));
      // A stale root controller must not hide an eligible descendant on this replica.
      expect(rootController.signal.aborted).toBe(true);
    } finally {
      release();
    }
  },
);

it('does not announce snapshot cleanup when takeover rejects the canceled-end deletion', async () => {
  const { mastra, workflowsStore, pubsub, coordinator, event } = await createExecution();
  const processor = new WorkflowEventProcessor({ mastra });
  const workflow = createWorkflow({ id: event.data.workflowId, inputSchema: z.any(), outputSchema: z.any() }).commit();
  await coordinator.settle(async () => true);
  const remove = workflowsStore.deleteWorkflowRunById.bind(workflowsStore);
  const deletion = vi.spyOn(workflowsStore, 'deleteWorkflowRunById').mockImplementationOnce(async args => {
    await ExecutionFence.claim({
      workflowsStore,
      leaseProvider: pubsub,
      agentId: 'agent',
      runId: 'run',
      mode: 'takeover',
    });
    return remove(args);
  });
  const published = vi.spyOn(pubsub, 'publish');
  const end = {
    ...event,
    type: 'workflow.end',
    data: { ...event.data, prevResult: { status: 'canceled' }, deleteSnapshotAfterEnd: true },
  };
  try {
    await expect(
      participateInDurableExecution(mastra, end, () =>
        processor['processWorkflowEnd']({
          ...end.data,
          workflow,
          runId: 'run',
          executionPath: [],
          activeStepsPath: {},
          stepResults: {},
          resumeSteps: [],
        }),
      ),
    ).rejects.toMatchObject({ id: RUN_FENCE_CONFLICT_ERROR_ID });
    expect(deletion).toHaveBeenCalled();
    expect(published.mock.calls.some(([, delivery]) => delivery.type === 'workflow.finish-cleanup-complete')).toBe(
      false,
    );
  } finally {
    deletion.mockRestore();
    published.mockRestore();
  }
});

it('preserves a successor registration when canceled-end publication races a takeover', async () => {
  const { mastra, workflowsStore, pubsub, coordinator, event } = await createExecution();
  const processor = new WorkflowEventProcessor({ mastra });
  const workflow = createWorkflow({ id: event.data.workflowId, inputSchema: z.any(), outputSchema: z.any() }).commit();
  const successorWorkflow = createWorkflow({
    id: event.data.workflowId,
    inputSchema: z.any(),
    outputSchema: z.any(),
  }).commit();
  mastra.__registerInternalWorkflow(workflow, 'run');
  await coordinator.settle(async () => true);
  const publish = pubsub.publish.bind(pubsub);
  const published = vi.spyOn(pubsub, 'publish').mockImplementation(async (topic, delivery) => {
    if (topic === 'workflows-finish' && delivery.type === 'workflow.end') {
      await ExecutionFence.claim({
        workflowsStore,
        leaseProvider: pubsub,
        agentId: 'agent',
        runId: 'run',
        mode: 'takeover',
      });
      mastra.__registerInternalWorkflow(successorWorkflow, 'run');
    }
    return publish(topic, delivery);
  });
  const end = { ...event, type: 'workflow.end', data: { ...event.data, prevResult: { status: 'canceled' } } };
  try {
    await expect(
      participateInDurableExecution(mastra, end, () =>
        processor['processWorkflowEnd']({
          ...end.data,
          workflow,
          runId: 'run',
          executionPath: [],
          activeStepsPath: {},
          stepResults: {},
          resumeSteps: [],
        }),
      ),
    ).rejects.toMatchObject({ id: RUN_FENCE_CONFLICT_ERROR_ID });
    expect(mastra.__getInternalWorkflow(event.data.workflowId, 'run')).toBe(successorWorkflow);
  } finally {
    published.mockRestore();
  }
});

it('keeps cancellation alive until its committed end delivery is handled', async () => {
  const { workflowsStore, mastra, event, coordinator } = await createExecution();
  await participateInDurableExecution(mastra, event, async () => {});
  await settleEventedDurableExecution(mastra, { ...event, type: 'workflow.cancel' });
  expect(await workflowsStore.getRunOwnership({ runId: 'run' })).toMatchObject({
    live: true,
    ownerId: coordinator.executionId,
  });
  await settleEventedDurableExecution(mastra, { ...event, type: 'workflow.end' });
  expect(await workflowsStore.getRunOwnership({ runId: 'run' })).toMatchObject({ leaseExpiresAt: null });
});

it.each(['expired', 'foreign'] as const)(
  'classifies a %s lease-backed worker claim without acknowledging uncertainty',
  async state => {
    const { pubsub, mastra, event, coordinator } = await createExecution(false);
    await pubsub.releaseLease(executionLeaseKey('agent', 'run'), coordinator.executionId);
    if (state === 'foreign')
      await pubsub.acquireLease(executionLeaseKey('agent', 'run'), 'successor', EXECUTION_LEASE_TTL_MS);
    await expect(participateInDurableExecution(mastra, event, async () => {})).rejects.toMatchObject({
      id: state === 'foreign' ? EXECUTION_SUPERSEDED_ERROR_ID : EXECUTION_UNVERIFIED_ERROR_ID,
    });
  },
);

const threadOwner = (runId: string, generation: number) =>
  `mastra:thread-lease:${JSON.stringify([runId, 'generation', generation])}`;

it('waits for a settling execution to release the thread lease before claiming it', async () => {
  const pubsub = sharedPubSub();
  await agentThreadStreamRuntime.claimDurableThreadLease(pubsub, 'first', 'thread', 'resource', 1);
  setTimeout(
    () => void agentThreadStreamRuntime.releaseDurableThreadLease(pubsub, 'first', 'thread', 'resource', 1),
    300,
  );
  await agentThreadStreamRuntime.claimDurableThreadLease(pubsub, 'second', 'thread', 'resource', 1);
  expect(await pubsub.getLeaseOwner('resource\u0000thread')).toBe(threadOwner('second', 1));
});

it('reports a thread lease conflict once the previous execution holds it past the wait', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const pubsub = sharedPubSub();
  await agentThreadStreamRuntime.claimDurableThreadLease(pubsub, 'first', 'thread', 'resource', 1);
  let settled = false;
  const claim = agentThreadStreamRuntime
    .claimDurableThreadLease(pubsub, 'second', 'thread', 'resource', 1)
    .finally(() => (settled = true));
  claim.catch(() => {});
  await vi.advanceTimersByTimeAsync(4_800);
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(400);
  await expect(claim).rejects.toBeInstanceOf(AgentThreadLeaseConflictError);
  expect(await pubsub.getLeaseOwner('resource\u0000thread')).toBe(threadOwner('first', 1));
});

it('stops waiting for the thread lease when another execution takes it over', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const pubsub = sharedPubSub();
  const key = 'resource\u0000thread';
  await agentThreadStreamRuntime.claimDurableThreadLease(pubsub, 'first', 'thread', 'resource', 1);
  const claim = agentThreadStreamRuntime.claimDurableThreadLease(pubsub, 'second', 'thread', 'resource', 1);
  claim.catch(() => {});
  await pubsub.transferLease(key, threadOwner('first', 1), threadOwner('third', 1), EXECUTION_LEASE_TTL_MS);
  await vi.advanceTimersByTimeAsync(300);
  await expect(claim).rejects.toThrow(threadOwner('third', 1));
  expect(await pubsub.getLeaseOwner(key)).toBe(threadOwner('third', 1));
});

it('stops admitting work after losing the captured thread lease', async () => {
  vi.useFakeTimers();
  const { pubsub, mastra, event, coordinator } = await createExecution(true, true);
  await agentThreadStreamRuntime.claimDurableThreadLease(pubsub, 'run', 'thread', 'resource', coordinator.generation);
  event.data.requestContext[MASTRA_DURABLE_EXECUTIONS_KEY].run = {
    ...coordinator.claim,
    threadId: 'thread',
    resourceId: 'resource',
  };
  await participateInDurableExecution(mastra, event, async () => {});
  const key = 'resource\u0000thread';
  const owner = await pubsub.getLeaseOwner(key);
  await pubsub.transferLease(key, owner!, 'another-run', EXECUTION_LEASE_TTL_MS * 3);
  const execute = vi.fn(async () => {});
  await expect(participateInDurableExecution(mastra, event, execute)).rejects.toMatchObject({
    id: EXECUTION_UNVERIFIED_ERROR_ID,
  });
  expect(execute).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(EXECUTION_LEASE_TTL_MS + 1);
  await expect(participateInDurableExecution(mastra, event, execute)).rejects.toMatchObject({
    id: EXECUTION_SUPERSEDED_ERROR_ID,
  });
  await expect(coordinator.callerLossError()).resolves.toMatchObject({ id: EXECUTION_UNVERIFIED_ERROR_ID });
  expect(await pubsub.getLeaseOwner(key)).toBe('another-run');
});

it('reclaims a missing thread lease during in-flight work and interrupts it on takeover', async () => {
  vi.useFakeTimers();
  const { pubsub, mastra, event, coordinator } = await createExecution(true, true);
  await agentThreadStreamRuntime.claimDurableThreadLease(pubsub, 'run', 'thread', 'resource', coordinator.generation);
  event.data.requestContext[MASTRA_DURABLE_EXECUTIONS_KEY].run = {
    ...coordinator.claim,
    threadId: 'thread',
    resourceId: 'resource',
  };
  const started = Promise.withResolvers<AbortSignal>();
  const finish = Promise.withResolvers<void>();
  const step = withExecutionFence({
    execute: async (params: object) => {
      const signal = getExecutionOwnershipGuard(params)!.composeSignal(undefined);
      const aborted = new Promise<void>((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
      );
      started.resolve(signal);
      await Promise.race([finish.promise, aborted]);
    },
  });
  const delivery = participateInDurableExecution(mastra, event, () =>
    step.execute({
      mastra,
      requestContext: new RequestContext(Object.entries(event.data.requestContext)),
      getInitData: () => ({ runId: 'run', agentId: 'agent' }),
    }),
  ).catch((error: unknown) => error);
  const signal = await started.promise;
  const key = 'resource\u0000thread';
  try {
    const owner = (await pubsub.getLeaseOwner(key))!;
    await pubsub.releaseLease(key, owner);
    await vi.advanceTimersByTimeAsync(EXECUTION_LEASE_RENEW_INTERVAL_MS * 2);
    expect(signal.aborted).toBe(false);
    expect(await pubsub.getLeaseOwner(key)).toBe(owner);
    expect(await pubsub.acquireLease(key, 'another-run', EXECUTION_LEASE_TTL_MS)).toMatchObject({ acquired: false });

    await pubsub.transferLease(key, owner, 'another-run', EXECUTION_LEASE_TTL_MS);
    await vi.advanceTimersByTimeAsync(EXECUTION_LEASE_RENEW_INTERVAL_MS);
    expect(signal.aborted).toBe(true);
    expect(await delivery).toMatchObject({ id: EXECUTION_UNVERIFIED_ERROR_ID });
    expect(await pubsub.getLeaseOwner(key)).toBe('another-run');
  } finally {
    finish.resolve();
    await delivery;
  }
});

it.each(['workflow.end', 'workflow.suspend'] as const)('handles a late heartbeat reclaim after %s', async type => {
  vi.useFakeTimers();
  const { workflowsStore, pubsub, mastra, event, coordinator } = await createExecution(true, true);
  const key = 'resource\u0000thread';
  await agentThreadStreamRuntime.claimDurableThreadLease(pubsub, 'run', 'thread', 'resource', coordinator.generation);
  event.data.requestContext[MASTRA_DURABLE_EXECUTIONS_KEY].run = {
    ...coordinator.claim,
    threadId: 'thread',
    resourceId: 'resource',
  };
  await participateInDurableExecution(mastra, event, async () => {});
  const owner = (await pubsub.getLeaseOwner(key))!;
  await pubsub.releaseLease(key, owner);
  const entered = Promise.withResolvers<void>();
  const grant = Promise.withResolvers<void>();
  const acquire = pubsub.acquireLease.bind(pubsub);
  vi.spyOn(pubsub, 'acquireLease').mockImplementationOnce(async (...args) => {
    entered.resolve();
    await grant.promise;
    return acquire(...args);
  });

  await vi.advanceTimersByTimeAsync(EXECUTION_LEASE_RENEW_INTERVAL_MS);
  await entered.promise;
  if (type === 'workflow.suspend') await seedRunningRows(workflowsStore, 'suspended');
  await settleEventedDurableExecution(mastra, { ...event, type });
  grant.resolve();
  await vi.advanceTimersByTimeAsync(0);

  expect(await pubsub.getLeaseOwner(key)).toBe(type === 'workflow.suspend' ? owner : undefined);
});

it('retries a silent thread lease check without dropping storage ownership', async () => {
  vi.useFakeTimers();
  const { workflowsStore, pubsub, mastra, event, coordinator } = await createExecution();
  await agentThreadStreamRuntime.claimDurableThreadLease(pubsub, 'run', 'thread', 'resource', coordinator.generation);
  event.data.requestContext[MASTRA_DURABLE_EXECUTIONS_KEY].run = {
    ...coordinator.claim,
    threadId: 'thread',
    resourceId: 'resource',
  };
  const entered = Promise.withResolvers<void>();
  const late = Promise.withResolvers<boolean>();
  vi.spyOn(pubsub, 'renewLease').mockImplementationOnce(() => {
    entered.resolve();
    return late.promise;
  });
  const execute = vi.fn(async () => {});
  const delivery = participateInDurableExecution(mastra, event, execute).catch((error: unknown) => error);
  await entered.promise;
  expect(execute).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(EXECUTION_LEASE_TTL_MS);
  expect(await delivery).toBeUndefined();
  expect(execute).toHaveBeenCalledTimes(1);
  expect(await workflowsStore.getRunOwnership({ runId: 'run' })).toMatchObject({ ownerId: coordinator.executionId });
  late.resolve(false);
});

it('discards a late thread lease grant after storage ownership changes', async () => {
  vi.useFakeTimers();
  const { workflowsStore, pubsub, mastra, event, coordinator } = await createExecution();
  const key = 'resource\u0000thread';
  event.data.requestContext[MASTRA_DURABLE_EXECUTIONS_KEY].run = {
    ...coordinator.claim,
    threadId: 'thread',
    resourceId: 'resource',
  };
  const entered = Promise.withResolvers<void>();
  const grant = Promise.withResolvers<void>();
  const acquire = pubsub.acquireLease.bind(pubsub);
  vi.spyOn(pubsub, 'acquireLease').mockImplementationOnce(async (...args) => {
    entered.resolve();
    await grant.promise;
    return acquire(...args);
  });
  const execute = vi.fn(async () => {});
  const delivery = participateInDurableExecution(mastra, event, execute).catch((error: unknown) => error);
  await entered.promise;
  const successor = await ExecutionFence.claim({
    workflowsStore,
    leaseProvider: pubsub,
    agentId: 'agent',
    runId: 'run',
    mode: 'takeover',
  });
  await vi.advanceTimersByTimeAsync(EXECUTION_LEASE_TTL_MS);
  expect(await delivery).toMatchObject({ id: EXECUTION_SUPERSEDED_ERROR_ID });
  expect(execute).not.toHaveBeenCalled();

  grant.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(await pubsub.getLeaseOwner(key)).toBeUndefined();
  await agentThreadStreamRuntime.claimDurableThreadLease(pubsub, 'run', 'thread', 'resource', successor.generation);
  expect(await pubsub.getLeaseOwner(key)).toBe(
    `mastra:thread-lease:${JSON.stringify(['run', 'generation', successor.generation])}`,
  );
});

it('releases lease-backed executions when the terminal worker settles them', async () => {
  const { pubsub, mastra, event, coordinator } = await createExecution(false);
  const key = executionLeaseKey('agent', 'run');
  await participateInDurableExecution(mastra, event, async () => {});
  expect(await pubsub.getLeaseOwner(key)).toBe(coordinator.executionId);
  await settleEventedDurableExecution(mastra, { ...event, type: 'workflow.end' });
  expect(await pubsub.getLeaseOwner(key)).toBeUndefined();
});

it('preserves the thread lease when recovery takes over between terminal validation and release', async () => {
  const { workflowsStore, pubsub, mastra, event, coordinator } = await createExecution();
  const threadKey = 'resource\u0000thread';
  await agentThreadStreamRuntime.claimDurableThreadLease(pubsub, 'run', 'thread', 'resource', coordinator.generation!);
  event.data.requestContext[MASTRA_DURABLE_EXECUTIONS_KEY].run = {
    ...coordinator.claim,
    threadId: 'thread',
    resourceId: 'resource',
  };
  const releaseLease = pubsub.releaseLease.bind(pubsub);
  let successor: ExecutionFence | undefined;
  vi.spyOn(pubsub, 'releaseLease').mockImplementation(async (key, owner) => {
    if (key === threadKey) {
      successor = await ExecutionFence.claim({
        workflowsStore,
        leaseProvider: pubsub,
        agentId: 'agent',
        runId: 'run',
        mode: 'takeover',
      });
      await agentThreadStreamRuntime.claimDurableThreadLease(
        pubsub,
        'run',
        'thread',
        'resource',
        successor.generation!,
      );
    }
    return releaseLease(key, owner);
  });
  await settleEventedDurableExecution(mastra, { ...event, type: 'workflow.end' });
  expect(await workflowsStore.getRunOwnership({ runId: 'run' })).toMatchObject({
    ownerId: successor?.executionId,
    live: true,
  });
  expect(await pubsub.getLeaseOwner(threadKey)).toBe(
    `mastra:thread-lease:${JSON.stringify(['run', 'generation', successor?.generation])}`,
  );
});

it('does not release a successor thread token on lease-only stores', async () => {
  const { pubsub, mastra, event, coordinator } = await createExecution(false);
  const key = 'resource\u0000thread';
  await agentThreadStreamRuntime.claimDurableThreadLease(
    pubsub,
    'run',
    'thread',
    'resource',
    undefined,
    coordinator.executionId,
  );
  event.data.requestContext[MASTRA_DURABLE_EXECUTIONS_KEY].run = {
    ...coordinator.claim,
    threadId: 'thread',
    resourceId: 'resource',
  };
  const oldOwner = await pubsub.getLeaseOwner(key);
  const successorOwner = 'mastra:thread-lease:["run","execution","successor"]';
  const release = pubsub.releaseLease.bind(pubsub);
  vi.spyOn(pubsub, 'releaseLease').mockImplementation(async (releasedKey, owner) => {
    if (releasedKey === key) await pubsub.transferLease(key, oldOwner!, successorOwner, EXECUTION_LEASE_TTL_MS);
    return release(releasedKey, owner);
  });
  await settleEventedDurableExecution(mastra, { ...event, type: 'workflow.end' });
  expect(await pubsub.getLeaseOwner(key)).toBe(successorOwner);
});

it.each([true, false])(
  'releases the execution-qualified thread lease immediately on normal completion (storage=%s)',
  async storageBacked => {
    const { pubsub, mastra, event, coordinator } = await createExecution(storageBacked);
    const threadKey = 'resource\u0000thread';
    await agentThreadStreamRuntime.claimDurableThreadLease(
      pubsub,
      'run',
      'thread',
      'resource',
      coordinator.generation,
      coordinator.executionId,
    );
    event.data.requestContext[MASTRA_DURABLE_EXECUTIONS_KEY].run = {
      ...coordinator.claim,
      threadId: 'thread',
      resourceId: 'resource',
    };
    await settleEventedDurableExecution(mastra, { ...event, type: 'workflow.end' });
    expect(await pubsub.getLeaseOwner(threadKey)).toBeUndefined();
    expect(await pubsub.acquireLease(threadKey, 'next-run', EXECUTION_LEASE_TTL_MS)).toMatchObject({ acquired: true });
  },
);

it('interrupts only the shutting-down worker invocation and leaves its delivery retryable', async () => {
  vi.useFakeTimers();
  const { workflowsStore, pubsub, mastra, event } = await createExecution();
  const survivor = new Mastra({ storage: mastra.getStorage(), pubsub });
  instances.push(survivor);
  await participateInDurableExecution(survivor, event, async () => {});
  let entered!: () => void;
  const started = new Promise<void>(resolve => {
    entered = resolve;
  });
  const step = withExecutionFence({
    execute: async (params: object) => {
      const signal = getExecutionOwnershipGuard(params)!.composeSignal(undefined);
      entered();
      await new Promise<void>((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
      );
    },
  });
  const delivery = participateInDurableExecution(mastra, event, () =>
    step.execute({
      mastra,
      requestContext: new RequestContext(Object.entries(event.data.requestContext)),
      getInitData: () => ({ runId: 'run', agentId: 'agent' }),
    }),
  );
  const rejected = expect(delivery).rejects.toMatchObject({ id: EXECUTION_UNVERIFIED_ERROR_ID });
  await started;
  await stopDurableExecutionParticipants(mastra);
  await rejected;
  await vi.advanceTimersByTimeAsync(EXECUTION_LEASE_TTL_MS * 2);
  expect(await workflowsStore.getRunOwnership({ runId: 'run' })).toMatchObject({ live: true });
});

it('detaches worker participants on shutdown without invalidating a surviving participant', async () => {
  vi.useFakeTimers();
  const { workflowsStore, pubsub, mastra, event, coordinator } = await createExecution();
  const survivor = new Mastra({ storage: mastra.getStorage(), pubsub });
  instances.push(survivor);
  await participateInDurableExecution(mastra, event, async () => {});
  await participateInDurableExecution(survivor, event, async () => {});
  await stopDurableExecutionParticipants(mastra);
  await vi.advanceTimersByTimeAsync(EXECUTION_LEASE_TTL_MS * 2);
  expect(await workflowsStore.getRunOwnership({ runId: 'run' })).toMatchObject({
    live: true,
    ownerId: coordinator.executionId,
    generation: coordinator.generation,
  });
});

// Worker B ran the tool-call step; worker A handled the terminal event and released the shared claim. B's
// participant fence stays registered until its heartbeat notices, and a background task's late write on B
// was checked strictly against it, so it failed as superseded though nobody took the run. (#30182)
it("accepts a late background write on one worker after another worker released the run's claim", async () => {
  const { workflowsStore, pubsub, mastra: workerA, coordinator, event } = await createExecution();
  const workerB = new Mastra({ storage: workerA.getStorage(), pubsub });
  instances.push(workerB);
  await participateInDurableExecution(workerA, event, async () => {});
  await participateInDurableExecution(workerB, event, async () => {});
  const participantB = workerB.__getRunScope('run')!.get(DURABLE_PARTICIPANT_FENCES)!.get(coordinator.executionId)!;

  await settleEventedDurableExecution(workerA, { ...event, type: 'workflow.end' });
  expect(await workflowsStore.getRunOwnership({ runId: 'run' })).toMatchObject({
    ownerId: coordinator.executionId,
    generation: coordinator.generation,
    leaseExpiresAt: null,
  });
  const late = { runId: 'run', agentId: 'agent', mastra: workerB };
  const requestContext = new RequestContext(Object.entries(event.data.requestContext));
  await expect(assertExecutionNotSuperseded({ ...late, requestContext })).resolves.toBeUndefined();
  expect(participantB.isLost()).toBe(false);

  // Once another execution claims the run, the late write on B is refused.
  const successor = await workflowsStore.claimRunOwnership({
    runId: 'run',
    ownerId: 'successor',
    leaseMs: 60_000,
    expectedGeneration: coordinator.generation,
  });
  expect(successor.acquired).toBe(true);
  await expect(assertExecutionNotSuperseded({ ...late, requestContext })).rejects.toMatchObject({
    id: EXECUTION_SUPERSEDED_ERROR_ID,
  });
});

it('refuses a late background write on one worker once a successor claimed the run another worker released', async () => {
  const { workflowsStore, pubsub, mastra: workerA, coordinator, event } = await createExecution();
  const workerB = new Mastra({ storage: workerA.getStorage(), pubsub });
  instances.push(workerB);
  await participateInDurableExecution(workerA, event, async () => {});
  await participateInDurableExecution(workerB, event, async () => {});

  await settleEventedDurableExecution(workerA, { ...event, type: 'workflow.end' });
  await workflowsStore.claimRunOwnership({
    runId: 'run',
    ownerId: 'successor',
    leaseMs: 60_000,
    expectedGeneration: coordinator.generation,
  });
  const requestContext = new RequestContext(Object.entries(event.data.requestContext));
  await expect(
    assertExecutionNotSuperseded({ runId: 'run', agentId: 'agent', requestContext, mastra: workerB }),
  ).rejects.toMatchObject({ id: EXECUTION_SUPERSEDED_ERROR_ID });
  expect(await workflowsStore.getRunOwnership({ runId: 'run' })).toMatchObject({ ownerId: 'successor', live: true });
});

it('stops renewing the claim when the processor abandons a root terminal delivery', async () => {
  const pubsub = sharedPubSub();
  const storage = new InMemoryStore();
  const mastra = new Mastra({ storage, pubsub, logger: false });
  const workflowsStore = (await storage.getStore('workflows'))!;
  const coordinator = await ExecutionFence.claim({
    workflowsStore,
    leaseProvider: pubsub,
    agentId: 'agent',
    runId: 'run',
    mode: 'acquire',
  });
  coordinator.stopHeartbeat();
  const terminal: Event = {
    id: 'abandoned-terminal',
    type: 'workflow.end',
    runId: 'run',
    createdAt: new Date(),
    data: {
      workflowId: 'durable-agentic-loop',
      runId: 'run',
      requestContext: { [MASTRA_DURABLE_EXECUTIONS_KEY]: { run: coordinator.claim } },
    },
  };
  const processor = new WorkflowEventProcessor({ mastra });
  vi.spyOn(processor, 'loadData').mockRejectedValue(
    Object.assign(new Error('SQLITE_BUSY: database is locked (test)'), { code: 'SQLITE_BUSY' }),
  );
  const renewals = vi.spyOn(workflowsStore, 'renewRunOwnership');
  try {
    expect(await processor.handle(terminal)).toEqual({ ok: false, retry: true });
    expect(await processor.handle(terminal)).toEqual({ ok: false, retry: true });
    await vi.waitFor(() => expect(renewals).toHaveBeenCalled(), { timeout: EXECUTION_LEASE_TTL_MS * 2 });
    expect(await processor.handle(terminal)).toEqual({ ok: false, retry: false });
    const renewed = renewals.mock.calls.length;
    await new Promise(resolve => setTimeout(resolve, EXECUTION_LEASE_TTL_MS * 1.5));
    expect(renewals).toHaveBeenCalledTimes(renewed);
    expect(await workflowsStore.getRunOwnership({ runId: 'run' })).toMatchObject({
      ownerId: coordinator.executionId,
      live: false,
    });
  } finally {
    renewals.mockRestore();
    await stopDurableExecutionParticipants(mastra);
    await pubsub.close();
  }
});

it('releases the claim so a live coordinator sees the loss when the processor abandons a workflow.fail delivery', async () => {
  const pubsub = sharedPubSub();
  const storage = new InMemoryStore();
  const mastra = new Mastra({ storage, pubsub, logger: false });
  const workflowsStore = (await storage.getStore('workflows'))!;
  const coordinator = await ExecutionFence.claim({
    workflowsStore,
    leaseProvider: pubsub,
    agentId: 'agent',
    runId: 'run',
    mode: 'acquire',
  });
  const terminal: Event = {
    id: 'abandoned-fail',
    type: 'workflow.fail',
    runId: 'run',
    createdAt: new Date(),
    data: {
      workflowId: 'durable-agentic-loop',
      runId: 'run',
      requestContext: { [MASTRA_DURABLE_EXECUTIONS_KEY]: { run: coordinator.claim } },
    },
  };
  const processor = new WorkflowEventProcessor({ mastra });
  vi.spyOn(processor, 'loadData').mockRejectedValue(
    Object.assign(new Error('SQLITE_BUSY: database is locked (test)'), { code: 'SQLITE_BUSY' }),
  );
  try {
    expect(await processor.handle(terminal)).toEqual({ ok: false, retry: true });
    expect(await processor.handle(terminal)).toEqual({ ok: false, retry: true });
    expect(coordinator.isLost()).toBe(false);
    expect(await processor.handle(terminal)).toEqual({ ok: false, retry: false });
    expect(await workflowsStore.getRunOwnership({ runId: 'run' })).toMatchObject({
      ownerId: coordinator.executionId,
      generation: coordinator.generation,
      leaseExpiresAt: null,
      live: false,
    });
    await vi.waitFor(() => expect(coordinator.isLost()).toBe(true), { timeout: EXECUTION_LEASE_TTL_MS * 2 });
  } finally {
    coordinator.stopHeartbeat();
    await stopDurableExecutionParticipants(mastra);
    await pubsub.close();
  }
});

it.each(['exhausted', 'healthy'] as const)(
  'settles the claim and thread lease of an abandoned root terminal whose compensating publication is %s',
  async publication => {
    const pubsub = sharedPubSub();
    const storage = new InMemoryStore();
    const mastra = new Mastra({ storage, pubsub, logger: false });
    const workflowsStore = (await storage.getStore('workflows'))!;
    const coordinator = await ExecutionFence.claim({
      workflowsStore,
      leaseProvider: pubsub,
      agentId: 'agent',
      runId: 'run',
      mode: 'acquire',
    });
    coordinator.stopHeartbeat();
    const threadKey = 'resource\u0000thread';
    await agentThreadStreamRuntime.claimDurableThreadLease(pubsub, 'run', 'thread', 'resource', coordinator.generation);
    const requestContext = {
      [MASTRA_DURABLE_EXECUTIONS_KEY]: { run: { ...coordinator.claim, threadId: 'thread', resourceId: 'resource' } },
    };
    const terminal: Event = {
      id: `abandoned-${publication}`,
      type: 'workflow.end',
      runId: 'run',
      createdAt: new Date(),
      data: { workflowId: 'durable-agentic-loop', runId: 'run', requestContext },
    };
    const processor = new WorkflowEventProcessor({ mastra });
    vi.spyOn(processor, 'loadData').mockRejectedValue(
      Object.assign(new Error('SQLITE_BUSY: database is locked (test)'), { code: 'SQLITE_BUSY' }),
    );
    const errorWorkflow = vi.spyOn(processor, 'errorWorkflow');
    if (publication === 'exhausted') errorWorkflow.mockRejectedValue(new Error('publish failed (test)'));
    else errorWorkflow.mockResolvedValue(undefined);
    const renewLease = vi.spyOn(pubsub, 'renewLease');
    try {
      const results = [];
      for (let delivery = 0; delivery < 6; delivery++) {
        const result = await processor.handle(terminal);
        results.push(result.retry);
        if (!result.retry) break;
      }
      expect(results).toEqual(publication === 'exhausted' ? [true, true, true, true, false] : [true, true, false]);

      if (publication === 'healthy') {
        // The published workflow.fail settles the run, so abandonment must leave the claim and lease to it.
        expect(await workflowsStore.getRunOwnership({ runId: 'run' })).toMatchObject({
          ownerId: coordinator.executionId,
          leaseExpiresAt: expect.any(Date),
        });
        expect(await pubsub.getLeaseOwner(threadKey)).toBeDefined();
        await settleEventedDurableExecution(mastra, { ...terminal, id: 'published-fail', type: 'workflow.fail' });
      }

      expect(await workflowsStore.getRunOwnership({ runId: 'run' })).toMatchObject({
        ownerId: coordinator.executionId,
        generation: coordinator.generation,
        leaseExpiresAt: null,
        live: false,
      });
      expect(await pubsub.getLeaseOwner(threadKey)).toBeUndefined();
      renewLease.mockClear();
      await new Promise(resolve => setTimeout(resolve, AGENT_LEASE_RENEW_INTERVAL_MS + 1_000));
      expect(renewLease.mock.calls.filter(([key]) => key === threadKey)).toEqual([]);
      expect(await pubsub.getLeaseOwner(threadKey)).toBeUndefined();
      expect(await pubsub.acquireLease(threadKey, 'next-run', AGENT_LEASE_TTL_MS)).toMatchObject({ acquired: true });
    } finally {
      renewLease.mockRestore();
      await stopDurableExecutionParticipants(mastra);
      await pubsub.close();
    }
  },
);

it('releases an abandoned unpublished terminal on a serialized redelivery after its first release failed', async () => {
  const pubsub = sharedPubSub();
  const storage = new InMemoryStore();
  const mastra = new Mastra({ storage, pubsub, logger: false });
  const workflowsStore = (await storage.getStore('workflows'))!;
  const coordinator = await ExecutionFence.claim({
    workflowsStore,
    leaseProvider: pubsub,
    agentId: 'agent',
    runId: 'run',
    mode: 'acquire',
  });
  coordinator.stopHeartbeat();
  const threadKey = 'resource\u0000thread';
  await agentThreadStreamRuntime.claimDurableThreadLease(pubsub, 'run', 'thread', 'resource', coordinator.generation);
  const requestContext = {
    [MASTRA_DURABLE_EXECUTIONS_KEY]: { run: { ...coordinator.claim, threadId: 'thread', resourceId: 'resource' } },
  };
  const terminal: Event = {
    id: 'abandoned-redelivered',
    type: 'workflow.end',
    runId: 'run',
    createdAt: new Date(),
    data: { workflowId: 'durable-agentic-loop', runId: 'run', requestContext },
  };
  const processor = new WorkflowEventProcessor({ mastra });
  vi.spyOn(processor, 'loadData').mockRejectedValue(
    Object.assign(new Error('SQLITE_BUSY: database is locked (test)'), { code: 'SQLITE_BUSY' }),
  );
  vi.spyOn(processor, 'errorWorkflow').mockRejectedValue(new Error('publish failed (test)'));
  const releaseSharedClaim = vi
    .spyOn(ExecutionFence, 'releaseSharedClaim')
    .mockRejectedValueOnce(new Error('release failed (test)'));
  // Each delivery is a fresh object, as a transport that serializes events hands it over.
  const redeliver = () => processor.handle(JSON.parse(JSON.stringify(terminal)));
  try {
    const results = [];
    for (let delivery = 0; delivery < 6; delivery++) results.push((await redeliver()).retry);
    // The abandoning delivery fails its release and asks for a retry; the next one finds the event terminal.
    expect(results).toEqual([true, true, true, true, true, false]);
    expect(releaseSharedClaim).toHaveBeenCalledTimes(2);
    expect(await workflowsStore.getRunOwnership({ runId: 'run' })).toMatchObject({
      ownerId: coordinator.executionId,
      generation: coordinator.generation,
      leaseExpiresAt: null,
      live: false,
    });
    expect(await pubsub.getLeaseOwner(threadKey)).toBeUndefined();
  } finally {
    releaseSharedClaim.mockRestore();
    await stopDurableExecutionParticipants(mastra);
    await pubsub.close();
  }
});

it.each(['released', 'taken over', 'released while unsubscribe fails'] as const)(
  'stops a shared caller waiting on a run whose claim was %s, without writing to the run',
  async loss => {
    const released = loss !== 'taken over';
    const broker = sharedBroker({ leases: true, redeliversUnacked: true });
    const storage = new InMemoryStore();
    const workflows = (await storage.getStore('workflows'))!;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { model } = deliveryModel('worker answer', undefined, async () => {
      entered.resolve();
      await release.promise;
    });
    const memory = new MockMemory({ storage });
    const build = (pubsub: PubSub) =>
      createEventedAgent({
        agent: new Agent({ id: 'agent', name: 'agent', instructions: 'Answer.', model, memory }),
        pubsub,
      });
    const apiPubsub = broker.connect();
    const workerPubsub = broker.connect();
    const apiAgent = build(apiPubsub);
    const api = new Mastra({ agents: { agent: apiAgent }, storage, pubsub: apiPubsub, workers: false, logger: false });
    const worker = new Mastra({ agents: { agent: build(workerPubsub) }, storage, pubsub: workerPubsub, logger: false });
    const threadKey = 'resource\u0000thread';
    const execute = vi.spyOn(EventedExecutionEngine.prototype, 'execute');
    const unsubscribe = vi.spyOn(apiPubsub, 'unsubscribe');
    // A failed unsubscribe must still reject the caller with the loss, not surface as an unhandled rejection.
    if (loss === 'released while unsubscribe fails') {
      unsubscribe.mockRejectedValueOnce(new Error('publisher queue full (test)'));
    }
    let successor: ExecutionFence | undefined;
    try {
      await worker.startWorkers();
      const output = await apiAgent.stream('Answer the question.', {
        runId: `caller-loss-${loss.replaceAll(' ', '-')}`,
        memory: { resource: 'resource', thread: 'thread' },
      });
      const { runId } = output;
      const streamEnd = (async () => {
        let last: { type: string; message?: string } | undefined;
        for await (const chunk of output.fullStream) {
          last = {
            type: chunk.type,
            ...(chunk.type === 'error' ? { message: (chunk.payload.error as Error)?.message } : {}),
          };
        }
        return last;
      })().catch(() => undefined);
      await entered.promise;
      const started = execute.mock.results[0]!.value as Promise<unknown>;
      const outcome = started.then(
        () => ({ settled: 'resolved' as const }),
        (error: { id?: string }) => ({ settled: 'rejected' as const, id: error?.id }),
      );
      const claimed = (await workflows.getRunOwnership({ runId }))!;

      if (released) {
        await workflows.releaseRunOwnership({ runId, generation: claimed.generation, ownerId: claimed.ownerId });
      } else {
        successor = await ExecutionFence.claim({
          workflowsStore: workflows,
          leaseProvider: workerPubsub,
          agentId: 'agent',
          runId,
          mode: 'takeover',
        });
        successor.stopHeartbeat();
      }
      const ownership = await workflows.getRunOwnership({ runId });
      const loopRow = await workflows.getWorkflowRunById({ runId, workflowName: DurableStepIds.AGENTIC_LOOP });
      const threadOwner = await workerPubsub.getLeaseOwner(threadKey);
      const publish = vi.spyOn(apiPubsub, 'publish');

      expect(await outcome).toEqual({
        settled: 'rejected',
        id: released ? EXECUTION_UNVERIFIED_ERROR_ID : EXECUTION_SUPERSEDED_ERROR_ID,
      });
      expect(unsubscribe.mock.calls.some(([topic]) => topic === 'workflows-finish')).toBe(true);
      expect(publish.mock.calls.filter(([topic]) => topic === 'workflows' || topic === 'workflows-finish')).toEqual([]);
      expect(await workflows.getRunOwnership({ runId })).toEqual(ownership);
      expect(await workflows.getWorkflowRunById({ runId, workflowName: DurableStepIds.AGENTIC_LOOP })).toEqual(loopRow);
      // Nobody else will publish to a released run's stream, so the caller's stream must end with the loss.
      if (released) {
        expect(await streamEnd).toEqual({
          type: 'error',
          message: expect.stringContaining('could not verify that this execution still owns the run'),
        });
      }
      if (loss === 'taken over') {
        expect(ownership).toMatchObject({ ownerId: successor!.executionId, generation: successor!.generation });
        expect(await workerPubsub.getLeaseOwner(threadKey)).toBe(threadOwner);
      }
    } finally {
      execute.mockRestore();
      release.resolve();
      successor?.stopHeartbeat();
      await api.shutdown();
      await worker.shutdown();
      await apiPubsub.close();
      await workerPubsub.close();
    }
  },
  40_000,
);

// Followers of a produced run learn its outcome only from the status this reads off the root terminal event. A model
// error, an abort and a tripwire all end the loop as `workflow.end`; a cancel does too, marked by the workflow status
// while its result may still be the one that came in.
it.each([
  [
    'an answer',
    { type: 'workflow.end', data: { prevResult: { status: 'success', output: { stepResult: { reason: 'stop' } } } } },
    'success',
  ],
  [
    'a model error',
    { type: 'workflow.end', data: { prevResult: { status: 'success', output: { stepResult: { reason: 'error' } } } } },
    'failed',
  ],
  [
    'an abort',
    { type: 'workflow.end', data: { prevResult: { status: 'success', output: { stepResult: { reason: 'abort' } } } } },
    'canceled',
  ],
  [
    'a tripwire',
    {
      type: 'workflow.end',
      data: { prevResult: { status: 'success', output: { stepResult: { reason: 'tripwire' } } } },
    },
    'tripwire',
  ],
  [
    'a step that threw',
    { type: 'workflow.fail', data: { prevResult: { status: 'failed', error: { message: 'boom' } } } },
    'failed',
  ],
  [
    'a cancel whose incoming result was an answer',
    {
      type: 'workflow.end',
      data: {
        workflowStatus: 'canceled',
        prevResult: { status: 'success', output: { stepResult: { reason: 'stop' } } },
      },
    },
    'canceled',
  ],
  [
    'a workflow that ended failed after an answer',
    {
      type: 'workflow.end',
      data: { workflowStatus: 'failed', prevResult: { status: 'success', output: { stepResult: { reason: 'stop' } } } },
    },
    'failed',
  ],
  ['a canceled last step', { type: 'workflow.end', data: { prevResult: { status: 'canceled' } } }, 'canceled'],
])('reports the outcome of %s', (_, event, status) => {
  expect(executionEndStatus(event as unknown as Event)).toBe(status);
});

describe('publishProducedRunEnd', () => {
  const runId = 'run-end';
  const produced = {
    executionId: 'execution-1',
    generation: 3,
    agentId: 'agent',
    threadStream: { streamId: 'stream-1', mode: 'produced' as const, threadId: 'thread-1', resourceId: 'user-1' },
  };

  /** A root terminal event of the run carrying `claim` the way workflow events carry it. */
  function terminal(type: string, claim: object | undefined, prevResult: object = { status: 'success' }) {
    const context = new RequestContext();
    if (claim) setExecutionClaim(context, runId, claim as never);
    return {
      type,
      runId,
      data: { workflowId: DurableStepIds.AGENTIC_LOOP, requestContext: context.toJSON(), prevResult },
    } as unknown as Event;
  }

  /** What `publishProducedRunEnd` reads of Mastra: an early return reads nothing of it. */
  async function readsOfMastra(event: Event) {
    const reads: PropertyKey[] = [];
    const mastra = new Proxy(
      {},
      {
        get: (_target, prop) => {
          reads.push(prop);
          return () => undefined;
        },
      },
    );
    await publishProducedRunEnd(mastra as never, event).catch(() => {});
    return reads;
  }

  /**
   * The thread events `publishProducedRunEnd` publishes for `event`, through a Mastra whose bus is the thread's.
   * @param refuseParts - The bus refuses every `stream-part`, as a broker that rejects a publish does
   */
  async function threadEventsOfEnd(
    event: Event,
    options: Parameters<typeof publishProducedRunEnd>[2] = {},
    setup: { parts?: 'refused' | 'stalled'; storedStatus?: string } = {},
  ) {
    const pubsub = new EventEmitterPubSub();
    const events: any[] = [];
    await pubsub.subscribe(agentThreadStreamTopic('user-1', 'thread-1'), (published: Event) =>
      events.push(published.data),
    );
    let refused = 0;
    const publish = pubsub.publish.bind(pubsub);
    pubsub.publish = async (topic, published, publishOptions) => {
      if (setup.parts && (published.data as { type?: string } | undefined)?.type === 'stream-part') {
        refused++;
        if (setup.parts === 'stalled') return new Promise<never>(() => {});
        throw new Error('the broker refused the part');
      }
      return publish(topic, published, publishOptions);
    };
    const statusReads: string[] = [];
    const workflows = {
      loadWorkflowRunStatus: async ({ runId: read }: { runId: string }) => {
        statusReads.push(read);
        return setup.storedStatus ?? null;
      },
    };
    const mastra = {
      pubsub,
      getAgentById: () => ({ getPubSub: () => undefined }),
      getLogger: () => undefined,
      getStorage: () => ({ getStore: async () => workflows }),
    };
    const ending = publishProducedRunEnd(mastra as never, event, options);
    // A stalled part waits out its bound; the fake clock gets there without the test waiting for it.
    if (setup.parts === 'stalled') await vi.advanceTimersByTimeAsync(PRODUCED_THREAD_WRITE_TIMEOUT_MS);
    await ending;
    await pubsub.flush();
    // Not enumerable, so assertions on the events compare the events alone.
    return Object.defineProperties(events, {
      refused: { value: refused },
      statusReads: { value: statusReads },
    }) as typeof events & { refused: number; statusReads: string[] };
  }

  it('ends the stream of a produced run that ended', async () => {
    expect(await threadEventsOfEnd(terminal('workflow.end', produced))).toEqual([
      expect.objectContaining({ type: 'run-completed', runId, streamId: 'stream-1', status: 'success' }),
    ]);
  });

  // A failure that rejects the caller's stream still ends the thread stream; settle publishes its error, not this.
  it('ends the stream of a run stopped by its stop condition as failed, with no error part', async () => {
    const rejected = { status: 'failed', error: { message: 'stopped', code: DURABLE_STOP_WHEN_ERROR_ID } };
    const events = await threadEventsOfEnd(terminal('workflow.fail', produced, rejected));
    expect(events.filter(event => event.type === 'stream-part')).toEqual([]);
    expect(events.filter(event => event.type === 'run-completed')).toEqual([
      expect.objectContaining({ streamId: 'stream-1', status: 'failed' }),
    ]);
  });

  // Without run fencing the worker writes the failure part itself; a refused part leaves the stream its end.
  it('still ends the stream when the failure part it writes is refused', async () => {
    const failed = { status: 'failed', error: { message: 'boom' } };
    const events = await threadEventsOfEnd(
      terminal('workflow.fail', produced, failed),
      { writeFailure: true },
      { parts: 'refused' },
    );
    // The part was tried, and the broker refused it.
    expect(events.refused).toBe(1);
    expect(events.filter(event => event.type === 'stream-part')).toEqual([]);
    expect(events.filter(event => event.type === 'run-completed')).toEqual([
      expect.objectContaining({ streamId: 'stream-1', status: 'failed' }),
    ]);
  });

  // The failure part has its own bound, so one that never settles still leaves the stream its end.
  it('still ends the stream when the failure part it writes never settles', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const failed = { status: 'failed', error: { message: 'boom' } };
    const events = await threadEventsOfEnd(
      terminal('workflow.fail', produced, failed),
      { writeFailure: true },
      { parts: 'stalled' },
    );
    expect(events.refused).toBe(1);
    expect(events.filter(event => event.type === 'run-completed')).toEqual([
      expect.objectContaining({ streamId: 'stream-1', status: 'failed' }),
    ]);
  });

  // The dispatch drops a failure for a run already canceled; the cancellation is the stream's end.
  it('ends nothing for a dropped failure of a canceled run, and reads the status only for a produced run', async () => {
    const failed = { status: 'failed', error: { message: 'boom' } };
    const canceled = await threadEventsOfEnd(
      terminal('workflow.fail', produced, failed),
      { writeFailure: true, unlessCanceled: true },
      { storedStatus: 'canceled' },
    );
    expect(canceled).toEqual([]);
    expect(canceled.statusReads).toEqual([runId]);

    const running = await threadEventsOfEnd(
      terminal('workflow.fail', produced, failed),
      { writeFailure: true, unlessCanceled: true },
      { storedStatus: 'running' },
    );
    expect(running.filter(event => event.type === 'run-completed')).toHaveLength(1);

    const relayed = await threadEventsOfEnd(
      terminal('workflow.fail', { ...produced, threadStream: { streamId: 'stream-1' } }, failed),
      { writeFailure: true, unlessCanceled: true },
      { storedStatus: 'canceled' },
    );
    expect(relayed.statusReads).toEqual([]);
  });

  it.each([
    ['a parked run', terminal('workflow.suspend', produced)],
    ['a run without a claim', terminal('workflow.end', undefined)],
    ['a relayed run', terminal('workflow.end', { ...produced, threadStream: { streamId: 'stream-1' } })],
    [
      'an execution that lost the run',
      terminal('workflow.fail', produced, {
        status: 'failed',
        error: { message: 'lost', id: EXECUTION_SUPERSEDED_ERROR_ID },
      }),
    ],
  ])('ends nothing for %s', async (_, event) => {
    expect(await readsOfMastra(event)).toEqual([]);
  });
});

describe('stopAbandonedDurableExecution', () => {
  const runId = 'run-abandoned';
  const claim = {
    executionId: 'execution-1',
    generation: 3,
    agentId: 'agent',
    threadId: 'thread-1',
    resourceId: 'user-1',
    threadStream: { streamId: 'stream-1', mode: 'produced' as const, threadId: 'thread-1', resourceId: 'user-1' },
  };

  /** The thread events published for an abandoned root terminal, `published` as the processor reports it. */
  async function threadEventsOf(published: boolean) {
    const pubsub = new EventEmitterPubSub();
    const events: any[] = [];
    await pubsub.subscribe(agentThreadStreamTopic('user-1', 'thread-1'), (event: Event) => events.push(event.data));
    // Only what the abandon path reads: an agent without a pubsub of its own and no storage, so it writes through the
    // Mastra pubsub.
    const mastra = {
      pubsub,
      getAgentById: () => ({ getPubSub: () => undefined }),
      getLogger: () => undefined,
      getStorage: () => undefined,
      __getRunScope: () => undefined,
    };
    const context = new RequestContext();
    setExecutionClaim(context, runId, claim as never);
    const event = {
      type: 'workflow.fail',
      runId,
      data: {
        workflowId: DurableStepIds.AGENTIC_LOOP,
        requestContext: context.toJSON(),
        prevResult: { status: 'failed', error: { message: 'stuck' } },
      },
    } as unknown as Event;
    await stopAbandonedDurableExecution(mastra as never, event, published);
    await pubsub.flush();
    return events;
  }

  // No delivery is left to settle the run and no run-stream terminal goes out, so this is the stream's only end.
  it('ends a produced stream as failed when the processor published no terminal for the run', async () => {
    expect((await threadEventsOf(false)).filter(event => event.type === 'run-completed')).toEqual([
      expect.objectContaining({ runId, streamId: 'stream-1', status: 'failed' }),
    ]);
  });

  it('ends nothing when the processor published a terminal, whose delivery settles the run', async () => {
    expect(await threadEventsOf(true)).toEqual([]);
  });
});
