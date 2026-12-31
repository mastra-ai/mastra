import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod/v4';
import { EventEmitterPubSub } from '../../events/event-emitter';
import type { Event } from '../../events/types';
import { Mastra } from '../../mastra';
import { InMemoryStore } from '../../storage';
import { WORKFLOW_RUN_LEASE_TTL_MS } from '../run-ownership';
import { isUndispatched } from './helpers';
import { createStep, createWorkflow } from './index';

/**
 * A broker can store a `workflow.start` and still reject its publish (a lost reply), and can deliver it twice. The
 * start is written `pending`; the caller settles a rejected publish by moving it to `failed`, a worker takes it by
 * moving it to `running`, each with a compare-and-set, so exactly one of them happens. A repeated delivery of a start
 * a worker took doesn't run the run again.
 */

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

/**
 * A one-step evented workflow on an in-memory store and an in-process bus. Its step waits for `gate` when one is set
 * and counts its runs. `starts` are the `workflow.start` events the bus delivered, in order.
 */
async function host({ inputless = false }: { inputless?: boolean } = {}) {
  const emitter = new EventEmitter();
  const pubsub = new EventEmitterPubSub(emitter);
  const state = { executions: 0, gate: undefined as Promise<void> | undefined };
  // A workflow started without input stores none with its start.
  const schema = inputless ? z.any() : z.object({ city: z.string() });
  const step = createStep({
    id: 'echo',
    inputSchema: schema,
    outputSchema: schema,
    execute: async ({ inputData }) => {
      state.executions++;
      await state.gate;
      return inputData;
    },
  });
  const workflow = createWorkflow({
    id: 'rejected-start',
    inputSchema: schema,
    outputSchema: schema,
  })
    .then(step)
    .commit();
  const storage = new InMemoryStore();
  const mastra = new Mastra({ logger: false, storage, pubsub, workflows: { 'rejected-start': workflow } });
  cleanups.push(() => mastra.stopWorkers());
  await mastra.startWorkers();
  const starts: Event[] = [];
  const emit = emitter.emit.bind(emitter);
  emitter.emit = (topic: string | symbol, ...args: any[]) => {
    if (topic === 'workflows' && args[0]?.type === 'workflow.start') starts.push(args[0]);
    return emit(topic, ...args);
  };
  const drops = vi.spyOn(mastra.getLogger(), 'debug');
  const workflows = (await storage.getStore('workflows'))!;
  return {
    mastra,
    pubsub,
    emitter,
    state,
    starts,
    /** The runs of `runId` the worker dropped as settled, ended or already started. */
    dropped: (runId: string) =>
      drops.mock.calls.filter(
        ([message, data]) => String(message).startsWith('Dropping a workflow start') && (data as any)?.runId === runId,
      ).length,
    workflows,
    status: (runId: string) => workflows.loadWorkflowRunStatus({ workflowName: 'rejected-start', runId }),
    // Wrapped: a workflow has a `then` builder, so awaiting it bare would treat it as a promise.
    workflow: mastra.getWorkflow('rejected-start'),
  };
}

/** The rejection of `promise`, which must reject. */
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected the start to reject');
}

/** A publish that refuses every `workflow.start` before the broker gets it, so no worker gets the start. */
function refuseStart(pubsub: EventEmitterPubSub): EventEmitterPubSub['publish'] {
  const publish = pubsub.publish.bind(pubsub);
  return async (topic, event, options) => {
    if (topic === 'workflows' && event.type === 'workflow.start') throw new Error('refused');
    return publish(topic, event, options);
  };
}

/**
 * Make the store fail the write that settles a start as never dispatched (`pending` to `failed`), its first `times`
 * attempts, as a store that is down. With `commitFirst`, a failed attempt still writes, as when only the reply is lost.
 * `calls` counts every attempt.
 */
function refuseSettleWrites(
  h: Awaited<ReturnType<typeof host>>,
  { times, commitFirst = false }: { times: number; commitFirst?: boolean },
): { calls: number } {
  const counter = { calls: 0 };
  for (const method of ['updateWorkflowState', 'updateWorkflowRunHeader'] as const) {
    const original = (h.workflows as any)[method].bind(h.workflows);
    vi.spyOn(h.workflows as any, method).mockImplementation(async (args: any) => {
      if (args?.opts?.status !== 'failed' || args.opts.expectedStatus !== 'pending') return original(args);
      counter.calls++;
      if (counter.calls > times) return original(args);
      if (commitFirst) await original(args);
      throw new Error('storage unavailable');
    });
  }
  return counter;
}

/**
 * Make the store stop answering, as a store that hangs: the reads of the run's row once `after()` holds, and with
 * `writes` the write that settles a start as never dispatched too. `hung` counts the calls left without an answer.
 */
function hangSettleCalls(
  h: Awaited<ReturnType<typeof host>>,
  { after, writes = false }: { after: () => boolean; writes?: boolean },
): { hung: number } {
  const counter = { hung: 0 };
  const hang = () => {
    counter.hung++;
    return new Promise<never>(() => {});
  };
  for (const method of ['loadWorkflowSnapshot', 'loadWorkflowRunHeader'] as const) {
    const original = (h.workflows as any)[method].bind(h.workflows);
    vi.spyOn(h.workflows as any, method).mockImplementation((args: any) => (after() ? hang() : original(args)));
  }
  if (writes) {
    for (const method of ['updateWorkflowState', 'updateWorkflowRunHeader'] as const) {
      const original = (h.workflows as any)[method].bind(h.workflows);
      vi.spyOn(h.workflows as any, method).mockImplementation((args: any) =>
        args?.opts?.status === 'failed' && args.opts.expectedStatus === 'pending' ? hang() : original(args),
      );
    }
  }
  return counter;
}

describe('a start whose dispatch publish rejected, while storage stops answering', () => {
  // A storage call that never answers tells nothing about the run's row: once the run's lease time passed, the caller
  // settles the run failed, as when storage refuses every call. Timers are faked so the lease time can be skipped.
  it.each([
    { call: 'the read of the run, after a refused settle write', writes: false },
    { call: 'the settle write', writes: true },
  ])('when $call never answers, the caller settles it failed after the run lease', async ({ writes }) => {
    const h = await host();
    h.pubsub.publish = refuseStart(h.pubsub);
    const refused = writes ? { calls: 0 } : refuseSettleWrites(h, { times: Infinity });
    const hung = hangSettleCalls(h, { after: () => writes || refused.calls > 0, writes });
    const run = await h.workflow.createRun();
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
      shouldAdvanceTime: true,
    });
    onTestFinished(() => void vi.useRealTimers());

    const outcome = { settled: false };
    const rejection = rejectionOf(run.start({ inputData: { city: 'Paris' } })).finally(() => (outcome.settled = true));
    await vi.waitFor(() => expect(hung.hung).toBeGreaterThan(0));
    expect(outcome.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(WORKFLOW_RUN_LEASE_TTL_MS);

    const error = await rejection;
    expect((error as Error).message).toBe('refused');
    expect(isUndispatched(error)).toBe(true);
    expect(hung.hung).toBe(1);
  });
});

describe('a start whose dispatch publish rejected', () => {
  // The broker stored the start and a worker is running it when the publish rejects: the run is dispatched.
  it('is not settled by the caller when a worker took it first, and finishes once', async () => {
    const h = await host();
    const opened = Promise.withResolvers<void>();
    h.state.gate = opened.promise;
    const publish = h.pubsub.publish.bind(h.pubsub);
    h.pubsub.publish = async (topic, event, options) => {
      await publish(topic, event, options);
      if (topic === 'workflows' && event.type === 'workflow.start') {
        await vi.waitFor(() => expect(h.state.executions).toBe(1));
        throw new Error('lost reply');
      }
    };

    const run = await h.workflow.createRun();
    const started = run.start({ inputData: { city: 'Paris' } });
    await vi.waitFor(() => expect(h.state.executions).toBe(1));
    expect(await h.status(run.runId)).toBe('running');
    opened.resolve();

    const result = await started;
    expect(result.status).toBe('success');
    expect(h.state.executions).toBe(1);
    expect(await h.status(run.runId)).toBe('success');
  });

  // Storage fails the caller's write that would settle the run, but its row shows the worker took the start: the run
  // is the worker's, and the caller waits for its result as for any dispatched run.
  it('whose settle write storage refused, while a worker took it: the worker ends the run once', async () => {
    const h = await host();
    const opened = Promise.withResolvers<void>();
    h.state.gate = opened.promise;
    const publish = h.pubsub.publish.bind(h.pubsub);
    h.pubsub.publish = async (topic, event, options) => {
      await publish(topic, event, options);
      if (topic === 'workflows' && event.type === 'workflow.start') {
        await vi.waitFor(() => expect(h.state.executions).toBe(1));
        throw new Error('lost reply');
      }
    };
    const refused = refuseSettleWrites(h, { times: Infinity });

    const run = await h.workflow.createRun();
    const started = run.start({ inputData: { city: 'Paris' } });
    await vi.waitFor(() => expect(refused.calls).toBeGreaterThan(0));
    opened.resolve();

    expect((await started).status).toBe('success');
    expect(h.state.executions).toBe(1);
    expect(await h.status(run.runId)).toBe('success');
  });

  // No worker got the start, and storage refuses the settle a while: the caller retries until storage answers, and
  // ends the run failed once.
  it('whose settle write storage refused a while, with no worker: the caller settles it failed', async () => {
    const h = await host();
    h.pubsub.publish = refuseStart(h.pubsub);
    const refused = refuseSettleWrites(h, { times: 2 });

    const run = await h.workflow.createRun();
    const error = await rejectionOf(run.start({ inputData: { city: 'Paris' } }));
    expect((error as Error).message).toBe('refused');
    expect(isUndispatched(error)).toBe(true);
    expect(refused.calls).toBe(3);
    expect(await h.status(run.runId)).toBe('failed');
  });

  // The settle write lands but its reply is lost: the row, failed with no worker's start on it, is the caller's own.
  it('whose settle write landed without a reply: the caller settles it failed once', async () => {
    const h = await host();
    h.pubsub.publish = refuseStart(h.pubsub);
    const refused = refuseSettleWrites(h, { times: 1, commitFirst: true });

    const run = await h.workflow.createRun();
    const error = await rejectionOf(run.start({ inputData: { city: 'Paris' } }));
    expect(isUndispatched(error)).toBe(true);
    expect(refused.calls).toBe(1);
    expect(await h.status(run.runId)).toBe('failed');
  });

  // The publish rejects before the broker delivered it; the caller settles the run, then the start arrives late.
  it('is settled failed by the caller, and a worker that gets it later drops it', async () => {
    const h = await host();
    const held: Array<Omit<Event, 'id' | 'createdAt'>> = [];
    const publish = h.pubsub.publish.bind(h.pubsub);
    h.pubsub.publish = async (topic, event, options) => {
      if (topic === 'workflows' && event.type === 'workflow.start' && held.length === 0) {
        held.push(event);
        throw new Error('lost reply');
      }
      return publish(topic, event, options);
    };
    const run = await h.workflow.createRun();
    const watched: string[] = [];
    await h.pubsub.subscribe(`workflow.events.v2.${run.runId}`, (event: Event) => watched.push(event.data?.type));

    const error = await rejectionOf(run.start({ inputData: { city: 'Paris' } }));
    expect(isUndispatched(error)).toBe(true);
    expect(await h.status(run.runId)).toBe('failed');

    await publish('workflows', held[0]!);
    await vi.waitFor(() => expect(h.dropped(run.runId)).toBe(1));
    expect(h.state.executions).toBe(0);
    expect(await h.status(run.runId)).toBe('failed');
    expect(watched).not.toContain('workflow-start');
  });
});

describe('a start whose run left pending before its rejected publish settled', () => {
  // A cancel while the start's publish still retries: cancel() publishes workflow.cancel and only then writes the run
  // canceled, so the worker that handles the cancel ends the run canceled for the caller, as for a dispatched run.
  // A start that arrives after is dropped by the processor's check for canceled runs, before the start is admitted.
  it('canceled meanwhile: the caller gets the canceled result, not the rejection', async () => {
    const h = await host();
    const rejected = Promise.withResolvers<void>();
    const held: Array<Omit<Event, 'id' | 'createdAt'>> = [];
    const publish = h.pubsub.publish.bind(h.pubsub);
    h.pubsub.publish = async (topic, event, options) => {
      if (topic === 'workflows' && event.type === 'workflow.start' && held.length === 0) {
        held.push(event);
        await rejected.promise;
        throw new Error('retry budget exhausted');
      }
      return publish(topic, event, options);
    };
    const run = await h.workflow.createRun();
    const started = run.start({ inputData: { city: 'Paris' } });
    await vi.waitFor(() => expect(held).toHaveLength(1));

    await run.cancel();
    expect(await h.status(run.runId)).toBe('canceled');
    rejected.resolve();

    expect((await started).status).toBe('canceled');
    expect(h.state.executions).toBe(0);
    expect(await h.status(run.runId)).toBe('canceled');
  });

  // A fast run finishes while its publish is still waiting on a reply that never comes: its finish already reached
  // the caller, which keeps it.
  it('finished meanwhile: the caller gets the run result', async () => {
    const h = await host();
    const publish = h.pubsub.publish.bind(h.pubsub);
    let runId = '';
    h.pubsub.publish = async (topic, event, options) => {
      await publish(topic, event, options);
      if (topic === 'workflows' && event.type === 'workflow.start') {
        await vi.waitFor(async () => expect(await h.status(runId)).toBe('success'));
        throw new Error('lost reply');
      }
    };
    const run = await h.workflow.createRun();
    runId = run.runId;

    const result = await run.start({ inputData: { city: 'Paris' } });
    expect(result.status).toBe('success');
    expect(h.state.executions).toBe(1);
  });
});

describe('a start delivered twice', () => {
  // A broker that stored the start twice delivers the same event again while the run is past its start.
  it('runs once when the copy arrives after the step started', async () => {
    const h = await host();
    const opened = Promise.withResolvers<void>();
    h.state.gate = opened.promise;
    const run = await h.workflow.createRun();
    const started = run.start({ inputData: { city: 'Paris' } });
    await vi.waitFor(() => expect(h.state.executions).toBe(1));

    h.emitter.emit('workflows', h.starts[0]);
    await vi.waitFor(() => expect(h.dropped(run.runId)).toBe(1));
    opened.resolve();

    expect((await started).status).toBe('success');
    expect(h.state.executions).toBe(1);
    expect(await h.status(run.runId)).toBe('success');
  });

  // The first delivery took the run and stopped before it dispatched a step, as a worker that crashed would: the
  // redelivery runs the run.
  it('runs the run when the first delivery took it and got no further', async () => {
    const h = await host();
    const { workflows } = h;
    let crashed = false;
    const emit = h.emitter.emit.bind(h.emitter);
    h.emitter.emit = (topic: string | symbol, ...args: any[]) => {
      const event = args[0] as Event | undefined;
      if (!crashed && topic === 'workflows' && event?.type === 'workflow.start') {
        crashed = true;
        // What the first delivery wrote before it stopped; then the broker delivers the event again.
        void workflows
          .updateWorkflowState({
            workflowName: 'rejected-start',
            runId: event.runId,
            opts: { status: 'running', expectedStatus: 'pending', startEventId: event.id },
          })
          .then(() => emit(topic, ...args));
        return true;
      }
      return emit(topic, ...args);
    };

    const run = await h.workflow.createRun();
    expect((await run.start({ inputData: { city: 'Paris' } })).status).toBe('success');
    expect(h.state.executions).toBe(1);
  });
});

describe('a start no worker took, on a pubsub that does not redeliver', () => {
  // The start is stored `pending` until a worker takes it. Its publish never went out and its caller never settled
  // it, as when that process stops; nothing redelivers it, so recovery restarts the run. A run only created is left.
  // A start without input stores none, so the start is recognized by its mark, not its input.
  it.each([
    { started: 'with input', inputless: false },
    { started: 'without input', inputless: true },
  ])(
    'started $started: is restarted by recovery and runs once; a run only created is left pending',
    async ({ inputless }) => {
      const h = await host({ inputless });
      h.pubsub.publish = async (topic, event) => {
        if (topic === 'workflows' && event.type === 'workflow.start' && !(event.data as any)?.restart) {
          return new Promise<void>(() => {});
        }
        return EventEmitterPubSub.prototype.publish.call(h.pubsub, topic, event);
      };
      const started = await h.workflow.createRun();
      void started.start(inputless ? {} : { inputData: { city: 'Paris' } });
      await vi.waitFor(async () => expect(await h.status(started.runId)).toBe('pending'));
      const created = await h.workflow.createRun();
      // The runs recovery picks: it opens each by id to restart it.
      const opened = vi.spyOn(h.workflow, 'createRun');

      await h.mastra.restartAllActiveWorkflowRuns();

      await vi.waitFor(async () => expect(await h.status(started.runId)).toBe('success'));
      expect(h.state.executions).toBe(1);
      const picked = opened.mock.calls.map(([options]) => options?.runId);
      expect(picked).toContain(started.runId);
      expect(picked).not.toContain(created.runId);
      expect(await h.status(created.runId)).toBe('pending');
    },
  );
});
