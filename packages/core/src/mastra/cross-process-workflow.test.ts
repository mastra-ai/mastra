/**
 * Tests for the cross-process workflow event guard in the push-subscription
 * callback inside `startWorkers()`.
 *
 * When two Mastra instances share a push-only pubsub (mimicking Unix socket
 * IPC between mc processes), events for internal workflows (execution-workflow,
 * agentic-loop) registered on one instance must NOT be processed by the other.
 * Without the guard the WEP would call errorWorkflow() → publish workflow.fail
 * → processWorkflowFail → workflows-finish, erroneously terminating the
 * correct instance's run.
 */
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';

import { EventEmitterPubSub } from '../events/event-emitter';
import type { PubSubDeliveryMode } from '../events/pubsub';
import type { Event } from '../events/types';
import { Mastra } from '../mastra';
import { MockStore } from '../storage/mock';
import { createStep, createWorkflow } from '../workflows/evented';

/** Push-only wrapper — mimics mc's SignalsPubSub delivery semantics. */
class PushOnlyPubSub extends EventEmitterPubSub {
  override get supportedModes(): ReadonlyArray<PubSubDeliveryMode> {
    return ['push'];
  }
}

function makeStartEvent(workflowId: string, runId: string): Event {
  return {
    type: 'workflow.start',
    runId,
    data: {
      workflowId,
      runId,
      executionPath: [0],
      stepResults: {},
      prevResult: { status: 'success', output: {} },
      activeSteps: {},
      requestContext: {},
    },
  } as Event;
}

function makeNoopWorkflow(id: string) {
  const wf = createWorkflow({
    id,
    inputSchema: z.object({}),
    outputSchema: z.object({}),
  });
  wf.then(
    createStep({
      id: 'noop',
      inputSchema: z.object({}),
      outputSchema: z.object({}),
      execute: async () => ({}),
    }) as any,
  ).commit();
  return wf;
}

describe('cross-process workflow event guard', () => {
  // Instances on a push-only pubsub consume `workflows` in one group, so each
  // event reaches one of them. These cases make the non-owning instance the
  // only consumer, so the event lands on it the way it would in a process
  // that does not own the run.
  it('skips events for internal workflows not owned by this instance', async () => {
    const sharedPubSub = new PushOnlyPubSub();

    // Instance A: owns the internal workflow but consumes no events here
    const mastraA = new Mastra({
      logger: false,
      storage: new MockStore(),
      workflows: {} as any,
      pubsub: sharedPubSub,
    });

    // Instance B: does NOT own the workflow — simulates a different process
    const mastraB = new Mastra({
      logger: false,
      storage: new MockStore(),
      workflows: {} as any,
      pubsub: sharedPubSub,
    });

    mastraA.__registerInternalWorkflow(makeNoopWorkflow('execution-workflow') as any, 'run-1');

    await mastraB.startWorkers();

    const spyB = vi.spyOn(mastraB, 'handleWorkflowEvent');

    await sharedPubSub.publish('workflows', makeStartEvent('execution-workflow', 'run-1'));
    // Allow async event processing to settle
    await new Promise(r => setTimeout(r, 50));
    // Instance B should NOT process any events (guard skips all of them)
    expect(spyB).not.toHaveBeenCalled();

    await mastraA.shutdown();
    await mastraB.shutdown();
  });

  it('handles each event for a public workflow on one instance only', async () => {
    const sharedPubSub = new PushOnlyPubSub();

    const publicWf = makeNoopWorkflow('my-public-workflow');

    // Both instances register the same public workflow
    const mastraA = new Mastra({
      logger: false,
      storage: new MockStore(),
      workflows: { myWorkflow: publicWf } as any,
      pubsub: sharedPubSub,
    });
    const mastraB = new Mastra({
      logger: false,
      storage: new MockStore(),
      workflows: { myWorkflow: publicWf } as any,
      pubsub: sharedPubSub,
    });

    await mastraA.startWorkers();
    await mastraB.startWorkers();

    const spyA = vi.spyOn(mastraA, 'handleWorkflowEvent');
    const spyB = vi.spyOn(mastraB, 'handleWorkflowEvent');
    const handled = () => [...spyA.mock.calls, ...spyB.mock.calls].map(([event]) => event as Event);

    await sharedPubSub.publish('workflows', makeStartEvent('my-public-workflow', 'run-pub'));
    await vi.waitFor(() => expect(handled().some(e => e.type === 'workflow.end' && e.runId === 'run-pub')).toBe(true), {
      timeout: 2000,
      interval: 10,
    });

    expect(handled().filter(e => e.type === 'workflow.start')).toHaveLength(1);
    const ids = handled().map(e => e.id);
    expect(new Set(ids).size).toBe(ids.length);

    await mastraA.shutdown();
    await mastraB.shutdown();
  });

  it('does not produce workflow.fail when only one instance owns the internal workflow', async () => {
    const sharedPubSub = new PushOnlyPubSub();

    const mastraOwner = new Mastra({
      logger: false,
      storage: new MockStore(),
      workflows: {} as any,
      pubsub: sharedPubSub,
    });
    const mastraOther = new Mastra({
      logger: false,
      storage: new MockStore(),
      workflows: {} as any,
      pubsub: sharedPubSub,
    });

    mastraOwner.__registerInternalWorkflow(makeNoopWorkflow('execution-workflow') as any, 'run-2');

    await mastraOther.startWorkers();

    // Collect all workflow.fail events on the shared pubsub
    const failEvents: Event[] = [];
    await sharedPubSub.subscribe('workflows', async event => {
      if (event.type === 'workflow.fail') failEvents.push(event);
    });

    await sharedPubSub.publish('workflows', makeStartEvent('execution-workflow', 'run-2'));
    // Allow async event processing to settle
    await new Promise(r => setTimeout(r, 50));
    // The non-owning instance should NOT have caused a workflow.fail
    expect(failEvents).toHaveLength(0);

    await mastraOwner.shutdown();
    await mastraOther.shutdown();
  });

  it('skips nested workflow events whose root parent belongs to a different instance', async () => {
    const sharedPubSub = new PushOnlyPubSub();

    const mastraOwner = new Mastra({
      logger: false,
      storage: new MockStore(),
      workflows: {} as any,
      pubsub: sharedPubSub,
    });
    const mastraOther = new Mastra({
      logger: false,
      storage: new MockStore(),
      workflows: {} as any,
      pubsub: sharedPubSub,
    });

    mastraOwner.__registerInternalWorkflow(makeNoopWorkflow('execution-workflow') as any, 'run-owner');

    await mastraOther.startWorkers();

    const spyOther = vi.spyOn(mastraOther, 'handleWorkflowEvent');

    // Simulate a nested workflow event (agentic-loop inside execution-workflow)
    // whose root parentWorkflow points to owner's execution-workflow run.
    const nestedEvent: Event = {
      type: 'workflow.step.run',
      runId: 'nested-run-1',
      data: {
        workflowId: 'agentic-loop',
        runId: 'nested-run-1',
        executionPath: [0],
        stepResults: {},
        prevResult: { status: 'success', output: {} },
        activeSteps: {},
        requestContext: {},
        parentWorkflow: {
          workflowId: 'execution-workflow',
          runId: 'run-owner',
          executionPath: [0],
          stepResults: {},
          resume: false,
          stepId: 'stream',
        },
      },
    } as Event;

    await sharedPubSub.publish('workflows', nestedEvent);
    // Allow async event processing to settle
    await new Promise(r => setTimeout(r, 50));
    // The non-owning instance must NOT process nested events
    expect(spyOther).not.toHaveBeenCalled();

    await mastraOwner.shutdown();
    await mastraOther.shutdown();
  });

  it('skips events where runId does not match any registered internal workflow', async () => {
    const sharedPubSub = new PushOnlyPubSub();

    const mastra = new Mastra({
      logger: false,
      storage: new MockStore(),
      workflows: {} as any,
      pubsub: sharedPubSub,
    });

    mastra.__registerInternalWorkflow(makeNoopWorkflow('execution-workflow') as any, 'run-A');

    await mastra.startWorkers();

    const spy = vi.spyOn(mastra, 'handleWorkflowEvent');

    // Event for run-A: should be processed (owned). Wait for the terminal
    // workflow.end event so all cascading events have been delivered before
    // we clear the spy for the second assertion.
    await sharedPubSub.publish('workflows', makeStartEvent('execution-workflow', 'run-A'));
    await vi.waitFor(
      () => {
        const calls = spy.mock.calls.flat();
        expect(calls.some((c: any) => c?.type === 'workflow.end' && c?.data?.runId === 'run-A')).toBe(true);
      },
      { timeout: 2000, interval: 10 },
    );

    spy.mockClear();

    // Event for run-B: should be skipped (not owned — different runId)
    await sharedPubSub.publish('workflows', makeStartEvent('execution-workflow', 'run-B'));
    // Allow async event processing to settle
    await new Promise(r => setTimeout(r, 100));
    expect(spy).not.toHaveBeenCalled();

    await mastra.shutdown();
  });
});

/**
 * Tests for the `mastra.pubsub` proxy's `localOnly` tagging logic. The proxy
 * decides which publishes can short-circuit the broker round-trip because
 * only the publishing process consumes them. Getting this wrong causes
 * cumulative `workflow.step.end` payloads (often 9 MB+) to be serialised
 * across the unix socket on every event — manifesting as ECANCELED,
 * `condition is not a function`, or missing `getFullOutput`.
 */
describe('mastra.pubsub proxy localOnly tagging', () => {
  /**
   * Wraps an EventEmitterPubSub so we can assert which calls received
   * `localOnly: true` in their options.
   */
  class RecordingPushOnlyPubSub extends PushOnlyPubSub {
    calls: Array<{ topic: string; event: Event; localOnly: boolean }> = [];
    override async publish(
      topic: string,
      event: Omit<Event, 'id' | 'createdAt'>,
      options?: { localOnly?: boolean },
    ): Promise<void> {
      this.calls.push({ topic, event: event as Event, localOnly: Boolean(options?.localOnly) });
      await super.publish(topic, event, options);
    }
  }

  function makeStepRunEvent(
    workflowId: string,
    runId: string,
    parentWorkflow?: { workflowId: string; runId: string; parentWorkflow?: unknown },
  ): Omit<Event, 'id' | 'createdAt'> {
    return {
      type: 'workflow.step.run',
      runId,
      data: {
        workflowId,
        runId,
        executionPath: [0],
        stepResults: {},
        prevResult: { status: 'success', output: {} },
        activeSteps: {},
        requestContext: {},
        ...(parentWorkflow ? { parentWorkflow } : {}),
      },
    } as Event;
  }

  it('tags internal workflow publishes as localOnly', async () => {
    const pubsub = new RecordingPushOnlyPubSub();
    const mastra = new Mastra({ logger: false, storage: new MockStore(), workflows: {} as any, pubsub });
    mastra.__registerInternalWorkflow(makeNoopWorkflow('execution-workflow') as any, 'run-1');

    await mastra.pubsub.publish('workflows', makeStartEvent('execution-workflow', 'run-1'));

    expect(pubsub.calls).toHaveLength(1);
    expect(pubsub.calls[0]).toMatchObject({ topic: expect.stringMatching(/^workflows\.local\./), localOnly: true });
    await mastra.shutdown();
  });

  it('does NOT tag publishes for workflows owned by no one as localOnly', async () => {
    const pubsub = new RecordingPushOnlyPubSub();
    const mastra = new Mastra({ logger: false, storage: new MockStore(), workflows: {} as any, pubsub });

    await mastra.pubsub.publish('workflows', makeStartEvent('foreign-workflow', 'run-foreign'));

    expect(pubsub.calls).toHaveLength(1);
    expect(pubsub.calls[0]!.localOnly).toBe(false);
    await mastra.shutdown();
  });

  it('walks parentWorkflow chain so nested workflow events inherit the root owner', async () => {
    const pubsub = new RecordingPushOnlyPubSub();
    const mastra = new Mastra({ logger: false, storage: new MockStore(), workflows: {} as any, pubsub });
    // Owner registers the root agentic-loop run.
    mastra.__registerInternalWorkflow(makeNoopWorkflow('agentic-loop') as any, 'root-run');

    // The nested `executionWorkflow` step is NOT registered itself, but its
    // parent chain points to the registered agentic-loop.
    const nestedEvent = makeStepRunEvent('executionWorkflow', 'nested-run', {
      workflowId: 'agentic-loop',
      runId: 'root-run',
    });
    await mastra.pubsub.publish('workflows', nestedEvent);

    expect(pubsub.calls).toHaveLength(1);
    expect(pubsub.calls[0]!.localOnly).toBe(true);
    await mastra.shutdown();
  });

  it('walks parentWorkflow chain across multiple levels of nesting', async () => {
    const pubsub = new RecordingPushOnlyPubSub();
    const mastra = new Mastra({ logger: false, storage: new MockStore(), workflows: {} as any, pubsub });
    mastra.__registerInternalWorkflow(makeNoopWorkflow('execution-workflow') as any, 'root-run');

    const deeplyNested = makeStepRunEvent('innerWorkflow', 'inner-run', {
      workflowId: 'agentic-loop',
      runId: 'middle-run',
      parentWorkflow: {
        workflowId: 'execution-workflow',
        runId: 'root-run',
      },
    });
    await mastra.pubsub.publish('workflows', deeplyNested);

    expect(pubsub.calls[0]!.localOnly).toBe(true);
    await mastra.shutdown();
  });

  it('tags scheduler-spawned background workflow events as localOnly', async () => {
    const pubsub = new RecordingPushOnlyPubSub();
    const mastra = new Mastra({ logger: false, storage: new MockStore(), workflows: {} as any, pubsub });

    const schedRunId = 'sched___mastra_notification_dispatch_1781099940000';
    await mastra.pubsub.publish('workflows', makeStartEvent('__mastra_notification_dispatcher', schedRunId));

    expect(pubsub.calls[0]!.localOnly).toBe(true);
    await mastra.shutdown();
  });

  it('tags workflow.events.v2.* per-run stream events as localOnly', async () => {
    const pubsub = new RecordingPushOnlyPubSub();
    const mastra = new Mastra({ logger: false, storage: new MockStore(), workflows: {} as any, pubsub });

    await mastra.pubsub.publish('workflow.events.v2.run-xyz', {
      type: 'watch',
      runId: 'run-xyz',
      data: { chunk: 'whatever' },
    } as unknown as Event);

    expect(pubsub.calls[0]!.localOnly).toBe(true);
    await mastra.shutdown();
  });

  it('tags workflows-finish events for owned runs as localOnly', async () => {
    const pubsub = new RecordingPushOnlyPubSub();
    const mastra = new Mastra({ logger: false, storage: new MockStore(), workflows: {} as any, pubsub });
    mastra.__registerInternalWorkflow(makeNoopWorkflow('execution-workflow') as any, 'run-finish');

    await mastra.pubsub.publish('workflows-finish', {
      type: 'workflow.end',
      runId: 'run-finish',
      data: { workflowId: 'execution-workflow', runId: 'run-finish' },
    } as Event);

    expect(pubsub.calls[0]!.localOnly).toBe(true);
    await mastra.shutdown();
  });

  it('does NOT tag events for a distributed workflow as localOnly when this process has no workers', async () => {
    const pubsub = new RecordingPushOnlyPubSub();
    const mastra = new Mastra({ logger: false, storage: new MockStore(), workflows: {} as any, pubsub });
    expect(mastra.__hasLocalWorkflowExecution()).toBe(false);
    mastra.__registerInternalWorkflow(makeNoopWorkflow('durable-agentic-loop') as any, undefined, {
      distributed: true,
    });

    await mastra.pubsub.publish('workflows', makeStartEvent('durable-agentic-loop', 'run-1'));
    await mastra.pubsub.publish('workflows-finish', {
      type: 'workflow.end',
      runId: 'run-1',
      data: { workflowId: 'durable-agentic-loop', runId: 'run-1' },
    } as Event);
    // Nested runs under the distributed loop travel cross-process too.
    await mastra.pubsub.publish(
      'workflows',
      makeStepRunEvent('nested', 'nested-run', { workflowId: 'durable-agentic-loop', runId: 'run-1' }),
    );

    expect(pubsub.calls.map(c => c.localOnly)).toEqual([false, false, false]);
    await mastra.shutdown();
  });

  it('keeps a distributed workflow pinned while this process runs workers, but sends finish events across', async () => {
    const pubsub = new RecordingPushOnlyPubSub();
    const mastra = new Mastra({ logger: false, storage: new MockStore(), workflows: {} as any, pubsub });
    mastra.__registerInternalWorkflow(makeNoopWorkflow('durable-agentic-loop') as any, undefined, {
      distributed: true,
    });
    await mastra.startWorkers();
    expect(mastra.__hasLocalWorkflowExecution()).toBe(true);
    pubsub.calls.length = 0;

    await mastra.pubsub.publish('workflows', makeStartEvent('durable-agentic-loop', 'run-1'));
    await mastra.pubsub.publish(
      'workflows',
      makeStepRunEvent('nested', 'nested-run', { workflowId: 'durable-agentic-loop', runId: 'run-1' }),
    );
    // The caller waiting on the result may be another process, so finish always crosses.
    await mastra.pubsub.publish('workflows-finish', {
      type: 'workflow.end',
      runId: 'run-1',
      data: { workflowId: 'durable-agentic-loop', runId: 'run-1' },
    } as Event);

    expect(
      pubsub.calls
        .filter(
          c =>
            (c.topic === 'workflows' || c.topic.startsWith('workflows.local.') || c.topic === 'workflows-finish') &&
            (c.event.runId === 'run-1' || c.event.runId === 'nested-run'),
        )
        .map(c => [c.topic, c.localOnly]),
    ).toEqual([
      [expect.stringMatching(/^workflows\.local\./), true],
      [expect.stringMatching(/^workflows\.local\./), true],
      ['workflows-finish', false],
    ]);
    await mastra.shutdown();
  });

  it('keeps tagging unscoped non-distributed internal workflows as localOnly', async () => {
    const pubsub = new RecordingPushOnlyPubSub();
    const mastra = new Mastra({ logger: false, storage: new MockStore(), workflows: {} as any, pubsub });
    mastra.__registerInternalWorkflow(makeNoopWorkflow('__background-task') as any);

    await mastra.pubsub.publish('workflows', makeStartEvent('__background-task', 'run-1'));

    expect(pubsub.calls[0]!.localOnly).toBe(true);
    await mastra.shutdown();
  });

  it('keeps tagging run-scoped registrations as localOnly even when the id is also distributed', async () => {
    const pubsub = new RecordingPushOnlyPubSub();
    const mastra = new Mastra({ logger: false, storage: new MockStore(), workflows: {} as any, pubsub });
    mastra.__registerInternalWorkflow(makeNoopWorkflow('wf') as any, undefined, { distributed: true });
    mastra.__registerInternalWorkflow(makeNoopWorkflow('wf') as any, 'scoped-run');

    await mastra.pubsub.publish('workflows', makeStartEvent('wf', 'scoped-run'));
    await mastra.pubsub.publish('workflows', makeStartEvent('wf', 'other-run'));

    expect(pubsub.calls.map(c => c.localOnly)).toEqual([true, false]);
    await mastra.shutdown();
  });

  it('warns once when a localOnly workflow event is published by a process without workers', async () => {
    const pubsub = new RecordingPushOnlyPubSub();
    const mastra = new Mastra({ storage: new MockStore(), workflows: {} as any, pubsub, workers: false });
    const warn = vi.spyOn(mastra.getLogger(), 'warn');
    mastra.__registerInternalWorkflow(makeNoopWorkflow('execution-workflow') as any, 'run-1');

    await mastra.pubsub.publish('workflows', makeStartEvent('execution-workflow', 'run-1'));
    await mastra.pubsub.publish('workflows', makeStartEvent('execution-workflow', 'run-1'));

    const stranded = warn.mock.calls.filter(([msg]) => String(msg).includes('no running workflow workers'));
    expect(stranded).toHaveLength(1);

    // stopWorkers() resets the warn-once state, so a later stranding warns again.
    await mastra.stopWorkers();
    await mastra.pubsub.publish('workflows', makeStartEvent('execution-workflow', 'run-1'));
    expect(warn.mock.calls.filter(([msg]) => String(msg).includes('no running workflow workers'))).toHaveLength(2);
    await mastra.shutdown();
  });

  it('does NOT touch unrelated topics', async () => {
    const pubsub = new RecordingPushOnlyPubSub();
    const mastra = new Mastra({ logger: false, storage: new MockStore(), workflows: {} as any, pubsub });

    await mastra.pubsub.publish('some-other-topic', { type: 'whatever', runId: 'x', data: {} } as Event);

    expect(pubsub.calls[0]!.localOnly).toBe(false);
    await mastra.shutdown();
  });
});
