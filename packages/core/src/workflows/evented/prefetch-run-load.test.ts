import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod/v4';
import { stopDurableExecutionParticipants } from '../../agent/durable/evented-execution';
import { ExecutionFence, MASTRA_DURABLE_EXECUTIONS_KEY } from '../../agent/durable/execution-fence';
import type { Event } from '../../events/types';
import { Mastra } from '../../mastra';
import { sharedBroker } from '../../mastra/test-utils/shared-broker';
import { InMemoryStore } from '../../storage/mock';
import type { AnyWorkflow } from '../workflow';
import { WorkflowEventProcessor } from './workflow-event-processor';
import { createStep, createWorkflow } from '.';

// A fenced step message's delivery verifies the run's ownership (a store read) before it
// dispatches. The dispatch's run load reads the same store and doesn't depend on the verify, so it
// starts alongside it, and a delivery that loses the run drops the load.

afterEach(() => {
  vi.restoreAllMocks();
});

async function fencedStepDelivery(workflows: Record<string, AnyWorkflow> = {}) {
  const pubsub = sharedBroker({ leases: true }).connect();
  onTestFinished(() => pubsub.close());
  const storage = new InMemoryStore();
  const mastra = new Mastra({ storage, pubsub, workflows, logger: false });
  onTestFinished(() => stopDurableExecutionParticipants(mastra));
  const workflowsStore = (await storage.getStore('workflows'))!;
  const coordinator = await ExecutionFence.claim({
    workflowsStore,
    leaseProvider: pubsub,
    agentId: 'agent',
    runId: 'run',
    mode: 'acquire',
  });
  coordinator.stopHeartbeat();

  // Ownership reads wait until the test lets them through.
  const ownershipReads = Promise.withResolvers<void>();
  onTestFinished(() => ownershipReads.resolve());
  const getRunOwnership = workflowsStore.getRunOwnership.bind(workflowsStore);
  vi.spyOn(workflowsStore, 'getRunOwnership').mockImplementation(async args => {
    await ownershipReads.promise;
    return getRunOwnership(args);
  });

  const event: Event = {
    id: 'step-end',
    type: 'workflow.step.end',
    runId: 'run',
    createdAt: new Date(),
    data: {
      workflowId: 'durable-agentic-loop',
      runId: 'run',
      executionPath: [0],
      resumeSteps: [],
      stepResults: {},
      activeStepsPath: {},
      prevResult: { status: 'success', output: {} },
      requestContext: { [MASTRA_DURABLE_EXECUTIONS_KEY]: { run: coordinator.claim } },
    },
  };
  return {
    mastra,
    pubsub,
    workflowsStore,
    coordinator,
    event,
    releaseOwnershipReads: () => ownershipReads.resolve(),
  };
}

it('loads the run of a fenced step message while its ownership is still being verified', async () => {
  const { mastra, workflowsStore, event, releaseOwnershipReads } = await fencedStepDelivery();
  const processor = new WorkflowEventProcessor({ mastra });
  // The event carries no storage version, so the run loads from the v1 snapshot.
  const loadRun = vi.spyOn(workflowsStore, 'loadWorkflowSnapshot');

  const delivery = processor.handle(event);
  await vi.waitFor(() =>
    expect(loadRun).toHaveBeenCalledWith({ workflowName: 'durable-agentic-loop', runId: 'run', storageVersion: 1 }),
  );

  releaseOwnershipReads();
  await delivery;
  // The dispatch took the load that was already on its way instead of reading again.
  expect(loadRun).toHaveBeenCalledTimes(1);
});

it('drops the run load of a delivery that lost the run without an unhandled rejection', async () => {
  const { mastra, workflowsStore, coordinator, event, releaseOwnershipReads } = await fencedStepDelivery();
  const processor = new WorkflowEventProcessor({ mastra });
  const loadRun = vi.spyOn(workflowsStore, 'loadWorkflowSnapshot').mockRejectedValue(new Error('connection reset'));
  const unhandled = vi.fn();
  process.on('unhandledRejection', unhandled);
  onTestFinished(() => {
    process.off('unhandledRejection', unhandled);
  });

  const delivery = processor.handle(event);
  await vi.waitFor(() => expect(loadRun).toHaveBeenCalledTimes(1));
  // Another execution takes the run while this delivery verifies it.
  const successor = await workflowsStore.claimRunOwnership({
    runId: 'run',
    ownerId: 'successor',
    leaseMs: 60_000,
    force: true,
    expectedGeneration: coordinator.generation,
  });
  expect(successor.acquired).toBe(true);
  releaseOwnershipReads();

  // Superseded: acknowledged without dispatching.
  expect(await delivery).toEqual({ ok: true });
  // A rejection nobody handled is reported after the macrotask that rejected it.
  await new Promise(resolve => setImmediate(resolve));
  expect(unhandled).not.toHaveBeenCalled();
  expect(loadRun).toHaveBeenCalledTimes(1);
});

// The early load can miss a cancel that lands during the verify. Its abort broadcast then reaches
// this processor before the step is registered and is counted as missed; the step must compare
// against the count from before the load, or it never re-checks storage and runs canceled.
it('does not run a step canceled while its ownership was being verified', async () => {
  const execute = vi.fn(async () => ({}));
  const workflow = createWorkflow({ id: 'cancelable', inputSchema: z.object({}), outputSchema: z.object({}) })
    .then(createStep({ id: 'work', inputSchema: z.object({}), outputSchema: z.object({}), execute }))
    .commit();
  const { mastra, pubsub, workflowsStore, event, releaseOwnershipReads } = await fencedStepDelivery({
    cancelable: workflow,
  });
  const snapshot = (status: 'running' | 'canceled') => ({
    workflowName: 'cancelable',
    runId: 'run',
    snapshot: {
      runId: 'run',
      status,
      value: {},
      context: { input: {} },
      activePaths: [0],
      activeStepsPath: {},
      serializedStepGraph: workflow.serializedStepGraph,
      suspendedPaths: {},
      resumeLabels: {},
      waitingPaths: {},
      timestamp: Date.now(),
    } as any,
  });
  await workflowsStore.persistWorkflowSnapshot(snapshot('running'));
  const processor = new WorkflowEventProcessor({ mastra });
  // A processor opens its control subscription on its first step; this one already ran one.
  await processor['ensureControlSubscription']();
  const loadRun = vi.spyOn(workflowsStore, 'loadWorkflowSnapshot');

  const delivery = processor.handle({
    ...event,
    id: 'step-run',
    type: 'workflow.step.run',
    data: {
      ...event.data,
      workflowId: 'cancelable',
      stepResults: { input: {} },
      prevResult: { status: 'success', output: {} },
    },
  });
  await vi.waitFor(() => expect(loadRun).toHaveBeenCalledTimes(1));
  expect((await loadRun.mock.results[0]!.value)?.status).toBe('running');

  // Another processor cancels the run: it persists the cancel, then broadcasts the abort.
  await workflowsStore.persistWorkflowSnapshot(snapshot('canceled'));
  const missedBefore = processor['missedControlAborts'];
  await pubsub.publish('workflow.control', { type: 'workflow.control.abort', runId: 'run', data: {} });
  await vi.waitFor(() => expect(processor['missedControlAborts']).toBe(missedBefore + 1));

  releaseOwnershipReads();
  expect(await delivery).toEqual({ ok: true });
  expect(execute).not.toHaveBeenCalled();
});
