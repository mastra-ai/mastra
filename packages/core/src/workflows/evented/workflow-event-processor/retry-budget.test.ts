import { describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { InMemoryServerCache } from '../../../cache/inmemory';
import { CachingPubSub } from '../../../events/caching-pubsub';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import type { Event } from '../../../events/types';
import { Mastra } from '../../../mastra';
import { MockStore } from '../../../storage/mock';
import { markNonRedeliverable } from '../helpers';
import { createStep, createWorkflow } from '../index';
import { WorkflowEventProcessor } from './index';

function makeStartEvent(workflowId: string, runId: string, id?: string): Event {
  return {
    id,
    type: 'workflow.start',
    runId,
    createdAt: new Date(),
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

function makeWorkflow(id: string) {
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

// Forces #dispatch to throw a transient-looking error every time.
// Deliveries an event gets when the transport reports no cap.
const DEFAULT_BUDGET = 5;

class AlwaysThrowsProcessor extends WorkflowEventProcessor {
  public dispatchCalls = 0;
  override async loadData(): Promise<undefined> {
    this.dispatchCalls++;
    throw Object.assign(new Error('SQLITE_BUSY: database is locked (test)'), { code: 'SQLITE_BUSY' });
  }
}

describe('WorkflowEventProcessor retry budget (Sig D)', () => {
  it('caps retries at the default budget and publishes workflow.fail (event with id)', async () => {
    const pubsub = new EventEmitterPubSub();
    const mastra = new Mastra({
      logger: false,
      storage: new MockStore(),
      workflows: { wf: makeWorkflow('wf') } as any,
      pubsub,
    });

    const failEvents: Event[] = [];
    await pubsub.subscribe('workflows', async event => {
      if (event.type === 'workflow.fail') failEvents.push(event);
    });

    const processor = new AlwaysThrowsProcessor({ mastra });
    const event = makeStartEvent('wf', 'run-id-cap', 'event-id-1');

    // Every delivery before the last must report retryable; the last must be terminal.
    for (let i = 1; i < DEFAULT_BUDGET; i++) {
      expect(await processor.handle(event)).toEqual({ ok: false, retry: true });
    }
    expect(await processor.handle(event)).toEqual({ ok: false, retry: false });

    // Further attempts (e.g. a duplicate redelivery) must also stay terminal,
    // not silently flip back to retry: true.
    expect(await processor.handle(event)).toEqual({ ok: false, retry: false });

    // errorWorkflow runs once on the terminal attempt; subsequent terminal
    // results from the sentinel must not re-publish (idempotent).
    expect(failEvents.length).toBe(1);
    expect(processor.dispatchCalls).toBe(DEFAULT_BUDGET);

    await mastra.shutdown();
  });

  it('uses a stable composite key when event.id is missing so the counter still trips', async () => {
    const pubsub = new EventEmitterPubSub();
    const mastra = new Mastra({
      logger: false,
      storage: new MockStore(),
      workflows: { wf: makeWorkflow('wf') } as any,
      pubsub,
    });

    const failEvents: Event[] = [];
    await pubsub.subscribe('workflows', async event => {
      if (event.type === 'workflow.fail') failEvents.push(event);
    });

    const processor = new AlwaysThrowsProcessor({ mastra });

    // Re-create the event each time to simulate the transport synthesizing a
    // fresh delivery (no id). A Date.now()-based key would reset every call;
    // the composite key must persist across these calls.
    for (let i = 0; i < DEFAULT_BUDGET; i++) {
      const event = makeStartEvent('wf', 'run-id-noid');
      const result = await processor.handle(event);
      if (i < DEFAULT_BUDGET - 1) {
        expect(result).toEqual({ ok: false, retry: true });
      } else {
        expect(result).toEqual({ ok: false, retry: false });
      }
    }

    expect(failEvents.length).toBe(1);

    await mastra.shutdown();
  });

  it('caps deliveryAttempts map size so a long-lived processor cannot leak memory', async () => {
    const pubsub = new EventEmitterPubSub();
    const mastra = new Mastra({
      logger: false,
      storage: new MockStore(),
      workflows: { wf: makeWorkflow('wf') } as any,
      pubsub,
    });

    const processor = new AlwaysThrowsProcessor({ mastra });
    // Touch the static cap via the class so the test stays in sync with the
    // implementation even if the value is tuned later.
    const cap = (WorkflowEventProcessor as unknown as { DELIVERY_ATTEMPTS_MAX_ENTRIES: number })
      .DELIVERY_ATTEMPTS_MAX_ENTRIES;
    expect(typeof cap).toBe('number');
    expect(cap).toBeGreaterThan(0);

    // Drive 2x the cap of distinct event ids through handle(). Each one fails
    // exactly once, so each leaves a counter behind. After this loop the map
    // size must still be <= cap.
    for (let i = 0; i < cap * 2; i++) {
      await processor.handle(makeStartEvent('wf', `run-${i}`, `event-id-${i}`));
    }

    const map = (processor as unknown as { deliveryAttempts: Map<string, number> }).deliveryAttempts;
    expect(map.size).toBeLessThanOrEqual(cap);
    // The newest entries (the back half of the loop) must still be present;
    // the oldest entries should have been evicted.
    expect(map.has(`event-id-${cap * 2 - 1}`)).toBe(true);
    expect(map.has(`event-id-0`)).toBe(false);

    await mastra.shutdown();
  });

  it('does not republish workflow.fail when a workflow.fail event itself exhausts its budget', async () => {
    const pubsub = new EventEmitterPubSub();
    const mastra = new Mastra({
      logger: false,
      storage: new MockStore(),
      workflows: { wf: makeWorkflow('wf') } as any,
      pubsub,
    });

    const failEvents: Event[] = [];
    await pubsub.subscribe('workflows', async event => {
      if (event.type === 'workflow.fail') failEvents.push(event);
    });

    const processor = new AlwaysThrowsProcessor({ mastra });
    // Simulate a workflow.fail event arriving while storage is persistently
    // broken (e.g. workflows table missing). Exhausting its budget must NOT
    // publish another workflow.fail — each publish gets a fresh event id, so
    // republishing here would loop forever.
    const failEvent: Event = {
      id: 'fail-event-id-1',
      type: 'workflow.fail',
      runId: 'run-fail-loop',
      createdAt: new Date(),
      data: {
        workflowId: 'wf',
        runId: 'run-fail-loop',
        executionPath: [],
        stepResults: {},
        prevResult: { status: 'failed', error: 'boom' },
        activeStepsPath: {},
        requestContext: {},
      },
    } as Event;

    for (let i = 1; i < DEFAULT_BUDGET; i++) {
      expect(await processor.handle(failEvent)).toEqual({ ok: false, retry: true });
    }
    expect(await processor.handle(failEvent)).toEqual({ ok: false, retry: false });

    expect(failEvents.length).toBe(0);

    await mastra.shutdown();
  });

  it('does not republish workflow.fail when a redelivered workflow.fail arrives past its budget', async () => {
    const pubsub = new EventEmitterPubSub();
    const mastra = new Mastra({
      logger: false,
      storage: new MockStore(),
      workflows: { wf: makeWorkflow('wf') } as any,
      pubsub,
    });
    const failEvents: Event[] = [];
    await pubsub.subscribe('workflows', async event => {
      if (event.type === 'workflow.fail') failEvents.push(event);
    });
    // A fresh processor (local budget evicted or another worker) receives a
    // workflow.fail the transport reports past its budget. Republishing it
    // would start a new fail event with a fresh budget, looping forever.
    const processor = new AlwaysThrowsProcessor({ mastra });
    const failEvent: Event = {
      id: 'fail-event-redelivered',
      type: 'workflow.fail',
      runId: 'run-fail-redelivered',
      createdAt: new Date(),
      deliveryAttempt: DEFAULT_BUDGET + 1,
      data: {
        workflowId: 'wf',
        runId: 'run-fail-redelivered',
        executionPath: [],
        stepResults: {},
        prevResult: { status: 'failed', error: 'boom' },
        activeStepsPath: {},
        requestContext: {},
      },
    } as Event;

    expect(await processor.handle(failEvent)).toEqual({ ok: false, retry: false });
    expect(processor.dispatchCalls).toBe(0);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(failEvents.length).toBe(0);

    await mastra.shutdown();
  });

  it('retries the workflow.fail publish, not the handler, when local state was evicted', async () => {
    const inner = new EventEmitterPubSub();
    let rejectFailPublish = true;
    const pubsub = new Proxy(inner, {
      get(target, prop) {
        if (prop === 'publish') {
          return async (topic: string, event: Event, options?: { localOnly?: boolean }) => {
            if (topic === 'workflows' && event.type === 'workflow.fail' && rejectFailPublish) {
              throw new Error('injected workflow.fail publish failure');
            }
            return target.publish(topic, event, options);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const mastra = new Mastra({
      logger: false,
      storage: new MockStore(),
      workflows: { wf: makeWorkflow('wf') } as any,
      pubsub,
    });

    const failRuns: string[] = [];
    await inner.subscribe('workflows', async event => {
      if (event.type === 'workflow.fail') failRuns.push(event.runId);
    });

    const processor = new AlwaysThrowsProcessor({ mastra });
    const cap = (WorkflowEventProcessor as unknown as { DELIVERY_ATTEMPTS_MAX_ENTRIES: number })
      .DELIVERY_ATTEMPTS_MAX_ENTRIES;
    const exhaust = async (event: Event) => {
      for (let i = 0; i < DEFAULT_BUDGET; i++) await processor.handle(event);
    };

    // Target exhausts first: its last delivery's publish fails.
    const target = makeStartEvent('wf', 'run-target', 'target');
    await exhaust(target);

    // `cap` other events exhaust after it, pushing the target out of both
    // bounded maps.
    for (let i = 0; i < cap; i++) await exhaust(makeStartEvent('wf', `run-other-${i}`, `other-${i}`));
    const internals = processor as unknown as {
      pendingFailures: Map<string, unknown>;
      deliveryAttempts: Map<string, number>;
    };
    expect(internals.pendingFailures.has('target')).toBe(false);
    expect(internals.deliveryAttempts.has('target')).toBe(false);

    rejectFailPublish = false;
    const dispatchBefore = processor.dispatchCalls;
    // The transport still reports this as the delivery after the budget.
    expect(await processor.handle({ ...target, deliveryAttempt: DEFAULT_BUDGET + 1 })).toEqual({
      ok: false,
      retry: false,
    });

    // The handler must not rerun; the redelivery only retries the publish.
    expect(processor.dispatchCalls).toBe(dispatchBefore);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(failRuns).toContain('run-target');

    await mastra.shutdown();
  });

  it('does not rerun a non-redeliverable handler when its pending failure entry is gone', async () => {
    const inner = new EventEmitterPubSub();
    let rejectFailPublish = true;
    const pubsub = new Proxy(inner, {
      get(target, prop) {
        if (prop === 'publish') {
          return async (topic: string, event: Event, options?: { localOnly?: boolean }) => {
            if (topic === 'workflows' && event.type === 'workflow.fail' && rejectFailPublish) {
              throw new Error('injected workflow.fail publish failure');
            }
            return target.publish(topic, event, options);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const mastra = new Mastra({
      logger: false,
      storage: new MockStore(),
      workflows: { wf: makeWorkflow('wf') } as any,
      pubsub,
    });

    class DeterministicFailureProcessor extends WorkflowEventProcessor {
      public dispatchCalls = 0;
      override async loadData(): Promise<undefined> {
        this.dispatchCalls++;
        throw markNonRedeliverable(new Error('stopWhen exploded'));
      }
    }

    const processor = new DeterministicFailureProcessor({ mastra });
    const event = makeStartEvent('wf', 'run-nonredeliverable', 'event-nonredeliverable');

    // Terminal on the first delivery; the workflow.fail publish throws.
    expect(await processor.handle(event)).toEqual({ ok: false, retry: true });
    // Same state the bounded map leaves behind after evicting the entry.
    (processor as unknown as { pendingFailures: Map<string, unknown> }).pendingFailures.delete(
      'event-nonredeliverable',
    );

    rejectFailPublish = false;
    expect(await processor.handle(event)).toEqual({ ok: false, retry: false });
    expect(processor.dispatchCalls).toBe(1);

    await mastra.shutdown();
  });

  it('stops after MAX_FAIL_PUBLISH_ATTEMPTS even when the pending entry is evicted between deliveries', async () => {
    const inner = new EventEmitterPubSub();
    let failPublishes = 0;
    const pubsub = new Proxy(inner, {
      get(target, prop) {
        if (prop === 'publish') {
          return async (topic: string, event: Event, options?: { localOnly?: boolean }) => {
            if (topic === 'workflows' && event.type === 'workflow.fail') {
              failPublishes++;
              throw new Error('injected workflow.fail publish failure');
            }
            return target.publish(topic, event, options);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const mastra = new Mastra({
      logger: false,
      storage: new MockStore(),
      workflows: { wf: makeWorkflow('wf') } as any,
      pubsub,
    });
    const processor = new AlwaysThrowsProcessor({ mastra });
    const pending = (processor as unknown as { pendingFailures: Map<string, unknown> }).pendingFailures;
    const event = makeStartEvent('wf', 'run-evicted-repeatedly', 'event-evicted-repeatedly');

    for (let i = 1; i < DEFAULT_BUDGET; i++) {
      expect(await processor.handle(event)).toEqual({ ok: false, retry: true });
    }
    // Budget spent; first publish throws.
    expect(await processor.handle(event)).toEqual({ ok: false, retry: true });
    pending.delete('event-evicted-repeatedly');
    expect(await processor.handle(event)).toEqual({ ok: false, retry: true });
    pending.delete('event-evicted-repeatedly');
    // Third publish attempt: give up even though no pending entry survived.
    expect(await processor.handle(event)).toEqual({ ok: false, retry: false });
    expect(await processor.handle(event)).toEqual({ ok: false, retry: false });

    expect(failPublishes).toBe(3);
    expect(processor.dispatchCalls).toBe(DEFAULT_BUDGET);

    await mastra.shutdown();
  });

  it('retries only the publish when the transport says the budget was spent on another processor', async () => {
    const pubsub = new EventEmitterPubSub();
    const mastra = new Mastra({
      logger: false,
      storage: new MockStore(),
      workflows: { wf: makeWorkflow('wf') } as any,
      pubsub,
    });
    const failEvents: Event[] = [];
    await pubsub.subscribe('workflows', async event => {
      if (event.type === 'workflow.fail') failEvents.push(event);
    });

    // A fresh processor (e.g. another Redis consumer) receives the delivery
    // after the budget: every earlier delivery failed elsewhere.
    const processor = new AlwaysThrowsProcessor({ mastra });
    const event = {
      ...makeStartEvent('wf', 'run-other-consumer', 'event-other-consumer'),
      deliveryAttempt: DEFAULT_BUDGET + 1,
    };

    expect(await processor.handle(event)).toEqual({ ok: false, retry: false });
    await pubsub.flush();
    expect(processor.dispatchCalls).toBe(0);
    expect(failEvents.length).toBe(1);

    await mastra.shutdown();
  });

  it('clears the counter on success so a later transient failure gets a fresh budget', async () => {
    const pubsub = new EventEmitterPubSub();
    const mastra = new Mastra({
      logger: false,
      storage: new MockStore(),
      workflows: { wf: makeWorkflow('wf') } as any,
      pubsub,
    });

    let shouldThrow = true;
    class FlakyProcessor extends WorkflowEventProcessor {
      override async loadData(): Promise<undefined> {
        if (shouldThrow) {
          throw Object.assign(new Error('SQLITE_BUSY: database is locked (test)'), { code: 'SQLITE_BUSY' });
        }
        return undefined;
      }
    }

    const processor = new FlakyProcessor({ mastra });
    const event = makeStartEvent('wf', 'run-flaky', 'event-id-flaky');

    for (let i = 1; i < DEFAULT_BUDGET; i++) {
      expect(await processor.handle(event)).toEqual({ ok: false, retry: true });
    }

    shouldThrow = false;
    // A success must wipe the per-event counter.
    expect(await processor.handle(event)).toEqual({ ok: true });

    shouldThrow = true;
    // Counter should be 1 again, NOT the full budget — i.e. retry:true, not terminal.
    expect(await processor.handle(event)).toEqual({ ok: false, retry: true });

    await mastra.shutdown();
  });
});

class CappedPubSub extends EventEmitterPubSub {
  constructor(private readonly cap: number | undefined) {
    super();
  }
  override get maxDeliveryAttempts(): number | undefined {
    return this.cap;
  }
}

describe("WorkflowEventProcessor retry budget follows the transport's maxDeliveryAttempts", () => {
  async function deliveriesUntilTerminal(cap: number | undefined) {
    const pubsub = new CappedPubSub(cap);
    const mastra = new Mastra({
      logger: false,
      storage: new MockStore(),
      workflows: { wf: makeWorkflow('wf') } as any,
      pubsub,
    });
    const failEvents: Event[] = [];
    await pubsub.subscribe('workflows', async event => {
      if (event.type === 'workflow.fail') failEvents.push(event);
    });

    const processor = new AlwaysThrowsProcessor({ mastra });
    const event = makeStartEvent('wf', `run-cap-${String(cap)}`, `event-cap-${String(cap)}`);
    const results = [];
    for (let i = 0; i < 10; i++) {
      const result = await processor.handle(event);
      results.push(result);
      if (!('retry' in result) || !result.retry) break;
    }
    await pubsub.flush();
    await mastra.shutdown();
    return { results, failEvents, dispatchCalls: processor.dispatchCalls };
  }

  it.each([
    [5, 5],
    [1, 1],
    [2, 2],
    [2.7, 2],
  ])('fails the run on delivery %s of a transport capped at that value', async (cap, expected) => {
    const { results, failEvents, dispatchCalls } = await deliveriesUntilTerminal(cap);
    expect(results).toHaveLength(expected);
    expect(results.slice(0, -1).every(r => r.ok === false && 'retry' in r && r.retry)).toBe(true);
    expect(results.at(-1)).toEqual({ ok: false, retry: false });
    expect(dispatchCalls).toBe(expected);
    expect(failEvents).toHaveLength(1);
  });

  it.each([undefined, Infinity, 0, NaN, -1])('falls back to 5 deliveries when the transport reports %s', async cap => {
    const { results, failEvents } = await deliveriesUntilTerminal(cap);
    expect(results).toHaveLength(DEFAULT_BUDGET);
    expect(results.at(-1)).toEqual({ ok: false, retry: false });
    expect(failEvents).toHaveLength(1);
  });

  it('reads the cap through a CachingPubSub wrapper', async () => {
    const inner = new CappedPubSub(3);
    const mastra = new Mastra({
      logger: false,
      storage: new MockStore(),
      workflows: { wf: makeWorkflow('wf') } as any,
      pubsub: new CachingPubSub(inner, new InMemoryServerCache()),
    });
    const processor = new AlwaysThrowsProcessor({ mastra });
    const event = makeStartEvent('wf', 'run-cap-wrapped', 'event-cap-wrapped');
    for (let i = 0; i < 2; i++) {
      expect(await processor.handle(event)).toEqual({ ok: false, retry: true });
    }
    expect(await processor.handle(event)).toEqual({ ok: false, retry: false });
    await mastra.shutdown();
  });

  it('keeps dispatching a delivery another consumer counted when it is still under the cap', async () => {
    const pubsub = new CappedPubSub(5);
    const mastra = new Mastra({
      logger: false,
      storage: new MockStore(),
      workflows: { wf: makeWorkflow('wf') } as any,
      pubsub,
    });
    const processor = new AlwaysThrowsProcessor({ mastra });
    const event = { ...makeStartEvent('wf', 'run-cap-other', 'event-cap-other'), deliveryAttempt: 4 };

    expect(await processor.handle(event)).toEqual({ ok: false, retry: true });
    expect(processor.dispatchCalls).toBe(1);
    expect(await processor.handle({ ...event, deliveryAttempt: 5 })).toEqual({ ok: false, retry: false });
    await mastra.shutdown();
  });
});
