import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UnixSocketPubSub } from '@mastra/core/events';
import type { EventCallback } from '@mastra/core/events';
import { Mastra } from '@mastra/core/mastra';
import { SpanType, TracingEventType } from '@mastra/core/observability';
import type { AnyExportedSpan } from '@mastra/core/observability';
import { MockStore } from '@mastra/core/storage';
import { createStep } from '@mastra/core/workflows';
import { createWorkflow } from '@mastra/core/workflows/evented';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';

// Test-only source import: core does not export the error that an oversized publish throws.
import { PublisherQueueLimitError } from '../../../packages/core/src/events/publisher-queue-limit-error';
import { Observability } from './default';
import { TestExporter } from './exporters';

const empty = z.object({});

/**
 * An evented run can be started in one process and executed in others. Each Mastra instance here stands
 * for one process: its own pubsub connection, its own observability, the same storage.
 */
describe('evented workflow tracing across processes', () => {
  let exporter: TestExporter;
  let socketDir: string;
  let processes: Mastra[];
  // The steps that ran, in order. `TwiceStartedPubSub` adds when its worker subscribed to the finish.
  let order: string[];

  beforeEach(async () => {
    exporter = new TestExporter();
    socketDir = await mkdtemp(join(tmpdir(), 'mastra-split-tracing-'));
    processes = [];
    order = [];
  });

  afterEach(async () => {
    await Promise.all(processes.map(mastra => mastra.shutdown()));
    await rm(socketDir, { recursive: true, force: true });
  });

  const storage = new MockStore();
  const socket = () => join(socketDir, 'pubsub.sock');
  const startProcess = async (workers: boolean, pubsub = new UnixSocketPubSub(socket())) => {
    const step = (id: string) =>
      createStep({ id, inputSchema: empty, outputSchema: empty, execute: async () => (order.push(id), {}) });
    const workflow = createWorkflow({ id: 'split', inputSchema: empty, outputSchema: empty })
      .then(step('first'))
      .then(step('second'))
      .commit();
    const approval = createStep({
      id: 'approval',
      inputSchema: empty,
      outputSchema: empty,
      resumeSchema: z.object({ approved: z.boolean() }),
      execute: async ({ resumeData, suspend }) => (resumeData ? {} : suspend({})),
    });
    const pausedWorkflow = (id: string, options?: { shouldPersistSnapshot: (args: any) => boolean }) =>
      createWorkflow({ id, inputSchema: empty, outputSchema: empty, options })
        .then(approval)
        .then(step('after'))
        .commit();
    const paused = pausedWorkflow('paused');
    const pausedUnsaved = pausedWorkflow('pausedUnsaved', {
      shouldPersistSnapshot: ({ workflowStatus }) => workflowStatus !== 'running',
    });
    const mastra = new Mastra({
      logger: false,
      storage,
      pubsub,
      workflows: { split: workflow, paused, pausedUnsaved },
      ...(workers ? {} : { workers: false as const }),
      observability: new Observability({
        configs: { default: { serviceName: 'split-process', exporters: [exporter] } },
      }),
    });
    processes.push(mastra);
    if (workers) await mastra.startWorkers();
    return mastra;
  };

  const ended = () =>
    exporter.getByEventType(TracingEventType.SPAN_ENDED).map(event => event.exportedSpan as AnyExportedSpan);

  /** One trace per run: a run span ended once, with both steps under it. */
  const expectWholeTraces = async (runs: number) => {
    await expect
      .poll(() => ended().filter(span => span.type === SpanType.WORKFLOW_RUN).length, { timeout: 10_000 })
      .toBe(runs);
    const spans = ended();
    const runSpans = spans.filter(span => span.type === SpanType.WORKFLOW_RUN);
    expect(new Set(runSpans.map(span => span.id)).size).toBe(runs);
    expect(runSpans.map(span => span.outcome)).toEqual(Array(runs).fill('success'));
    for (const runSpan of runSpans) {
      const steps = spans.filter(span => span.type === SpanType.WORKFLOW_STEP && span.parentSpanId === runSpan.id);
      expect(steps.map(span => span.name).sort()).toEqual(["workflow step: 'first'", "workflow step: 'second'"]);
      expect(steps.every(span => span.traceId === runSpan.traceId)).toBe(true);
    }
    expect(new Set(spans.map(span => span.traceId)).size).toBe(runs);
  };

  it('nests the steps a worker runs under the run span of the start() caller', async () => {
    const api = await startProcess(false);
    await startProcess(true);

    const run = await api.getWorkflow('split').createRun();
    expect((await run.start({ inputData: {} })).status).toBe('success');

    await expectWholeTraces(1);
  });

  it('gives exporters the start time of the run span in the worker that rebuilds it', async () => {
    // Exporters such as LangSmith derive the place of a child in the trace from the start of its root.
    const rebuilt: AnyExportedSpan[] = [];
    Object.assign(exporter, { onSpanRebuilt: (span: AnyExportedSpan) => void rebuilt.push(span) });
    const api = await startProcess(false);
    await startProcess(true);

    const run = await api.getWorkflow('split').createRun();
    await run.start({ inputData: {} });

    await expect.poll(() => ended().filter(span => span.type === SpanType.WORKFLOW_RUN).length).toBe(1);
    const [runSpan] = ended().filter(span => span.type === SpanType.WORKFLOW_RUN);
    expect(rebuilt.length).toBeGreaterThan(0);
    expect(new Set(rebuilt.map(span => span.startTime.getTime()))).toEqual(new Set([runSpan!.startTime.getTime()]));
  });

  /** Start in the API process, suspend in the worker, resume from the API process. */
  const expectResumedUnderCaller = async (workflowId: 'paused' | 'pausedUnsaved') => {
    const api = await startProcess(false);
    await startProcess(true);

    const run = await api.getWorkflow(workflowId).createRun();
    expect((await run.start({ inputData: {} })).status).toBe('suspended');
    const resumed = await run.resume({ step: 'approval', resumeData: { approved: true } });
    expect(resumed.status).toBe('success');

    await expect.poll(() => ended().filter(span => span.type === SpanType.WORKFLOW_RUN).length).toBe(2);
    const [first, second] = ended().filter(span => span.type === SpanType.WORKFLOW_RUN);
    expect(second).toMatchObject({ traceId: first!.traceId, parentSpanId: first!.id, outcome: 'success' });
    const parentOf = (name: string) =>
      ended()
        .filter(span => span.name === name)
        .map(span => span.parentSpanId);
    expect(parentOf("workflow step: 'approval'")).toEqual([first!.id, second!.id]);
    expect(parentOf("workflow step: 'after'")).toEqual([second!.id]);
  };

  it('nests the steps of a resumed run under the run span of the resume() caller', async () => {
    await expectResumedUnderCaller('paused');
  });

  it('does the same when the workflow stores no running snapshot and the save of the caller fails', async () => {
    const workflows = (await storage.getStore('workflows'))!;
    const update = workflows.updateWorkflowState.bind(workflows);
    // resume() saves the context of its span without waiting for the result. It is the first such write.
    let failed = false;
    const failing = vi.spyOn(workflows, 'updateWorkflowState').mockImplementation(async args => {
      if (args.opts.tracingContext && !failed) {
        failed = true;
        throw new Error('store unavailable');
      }
      return update(args);
    });
    try {
      await expectResumedUnderCaller('pausedUnsaved');
    } finally {
      failing.mockRestore();
    }
  });

  it('still resumes a run whose worker cannot save the span of the resume', async () => {
    const api = await startProcess(false);
    await startProcess(true);
    const run = await api.getWorkflow('pausedUnsaved').createRun();
    expect((await run.start({ inputData: {} })).status).toBe('suspended');

    // Each save of the resume span fails, the one of the caller and the one of the worker. They only link the trace.
    const workflows = (await storage.getStore('workflows'))!;
    const update = workflows.updateWorkflowState.bind(workflows);
    const failing = vi.spyOn(workflows, 'updateWorkflowState').mockImplementation(async args => {
      if (args.opts.tracingContext) throw new Error('store unavailable');
      return update(args);
    });
    try {
      const resumed = await run.resume({ step: 'approval', resumeData: { approved: true } });
      expect(resumed.status).toBe('success');
      expect(failing.mock.calls.filter(([args]) => args.opts.tracingContext)).toHaveLength(2);
    } finally {
      failing.mockRestore();
    }
  });

  it('keeps one trace per startAsync() run when several workers share the run', async () => {
    const api = await startProcess(false);
    await startProcess(true);
    await startProcess(true);

    const runs = 6;
    for (let i = 0; i < runs; i++) {
      const run = await api.getWorkflow('split').createRun();
      await run.startAsync({ inputData: {} });
    }

    await expectWholeTraces(runs);
  });

  // The finish of a run reaches the other processes on `workflows-finish`.
  class NoFinishPubSub extends UnixSocketPubSub {
    subscribe(...args: Parameters<UnixSocketPubSub['subscribe']>) {
      if (args[0] === 'workflows-finish') return Promise.reject(new Error('subscribe refused'));
      return super.subscribe(...args);
    }
  }

  it('leaves no run span open when a worker cannot hear another worker finish the run', async () => {
    const api = await startProcess(false);
    await startProcess(true, new NoFinishPubSub(socket()));
    await startProcess(true, new NoFinishPubSub(socket()));

    const workflow = api.getWorkflow('split');
    const runIds: string[] = [];
    for (let i = 0; i < 6; i++) {
      const run = await workflow.createRun();
      await run.startAsync({ inputData: {} });
      runIds.push(run.runId);
    }

    for (const runId of runIds)
      await expect
        .poll(async () => (await workflow.getWorkflowRunById(runId))?.status, { timeout: 10_000 })
        .toBe('success');
    const runSpans = ended().filter(span => span.type === SpanType.WORKFLOW_RUN);
    expect(new Set(runSpans.map(span => span.id)).size).toBe(runIds.length);
    expect(runSpans).toHaveLength(runIds.length);
  });

  // A broker can deliver a start twice. Here the second copy arrives while the first still waits for its
  // subscription to `workflows-finish`. A copy that started the run then would finish it unheard, and the
  // first copy would run it again.
  class TwiceStartedPubSub extends UnixSocketPubSub {
    #twice = new Map<EventCallback, EventCallback>();

    async subscribe(...[topic, cb, options]: Parameters<UnixSocketPubSub['subscribe']>) {
      if (topic === 'workflows-finish') await new Promise(resolve => setTimeout(resolve, 100));
      if (topic === 'workflows')
        this.#twice.set(cb, (event, ack) => {
          if (event.type === 'workflow.start') void cb(event);
          return cb(event, ack);
        });
      await super.subscribe(topic, this.#twice.get(cb) ?? cb, options);
      if (topic === 'workflows-finish') order.push('subscribed');
    }

    unsubscribe(topic: string, cb: EventCallback) {
      return super.unsubscribe(topic, this.#twice.get(cb) ?? cb);
    }
  }

  it('starts no step of a start delivered twice before the worker hears the finish', async () => {
    const api = await startProcess(false);
    await startProcess(true, new TwiceStartedPubSub(socket()));
    await startProcess(true, new TwiceStartedPubSub(socket()));

    const run = await api.getWorkflow('split').createRun();
    await run.startAsync({ inputData: {} });

    await expect
      .poll(() => ended().filter(span => span.type === SpanType.WORKFLOW_RUN).length, { timeout: 10_000 })
      .toBe(1);
    expect(order[0]).toBe('subscribed');
  });

  // The first delivery of the start takes the run, then fails before it opens a run span. The broker delivers it again.
  let watchFailed = false;
  class FailedWatchPubSub extends UnixSocketPubSub {
    publish(...[topic, event]: Parameters<UnixSocketPubSub['publish']>) {
      if (!watchFailed && topic.startsWith('workflow.events.v2.')) {
        watchFailed = true;
        return Promise.reject(new Error('publish failed'));
      }
      return super.publish(topic, event);
    }
  }

  it('nests the steps of every worker under the run span of a start delivered again after it failed', async () => {
    watchFailed = false;
    const api = await startProcess(false);
    await startProcess(true, new FailedWatchPubSub(socket()));
    await startProcess(true, new FailedWatchPubSub(socket()));

    const run = await api.getWorkflow('split').createRun();
    await run.startAsync({ inputData: {} });

    await expectWholeTraces(1);
    expect(watchFailed).toBe(true);
  });

  // A broker can deliver one start to two workers. The second copy opens a run span before the first saves its own.
  const startHandlers: EventCallback[] = [];
  class SharedStartPubSub extends UnixSocketPubSub {
    #shared = new Map<EventCallback, EventCallback>();

    async subscribe(...[topic, cb, options]: Parameters<UnixSocketPubSub['subscribe']>) {
      if (topic === 'workflows-finish') await new Promise(resolve => setTimeout(resolve, 100));
      if (topic === 'workflows') {
        startHandlers.push(cb);
        this.#shared.set(cb, (event, ack) => {
          if (event.type === 'workflow.start')
            for (const other of startHandlers)
              if (other !== cb) setTimeout(() => void other(event, async () => {}), 50);
          return cb(event, ack);
        });
      }
      await super.subscribe(topic, this.#shared.get(cb) ?? cb, options);
    }

    unsubscribe(topic: string, cb: EventCallback) {
      return super.unsubscribe(topic, this.#shared.get(cb) ?? cb);
    }
  }

  it('nests every step under the saved run span when a start reaches two workers', async () => {
    startHandlers.length = 0;
    const api = await startProcess(false);
    await startProcess(true, new SharedStartPubSub(socket()));
    await startProcess(true, new SharedStartPubSub(socket()));

    const run = await api.getWorkflow('split').createRun();
    await run.startAsync({ inputData: {} });

    await expect
      .poll(() => ended().filter(span => span.type === SpanType.WORKFLOW_RUN).length, { timeout: 10_000 })
      .toBe(2);
    const saved = (
      await (await storage.getStore('workflows'))!.loadWorkflowSnapshot({
        workflowName: 'split',
        runId: run.runId,
      })
    )?.tracingContext?.spanId;
    const steps = ended().filter(span => span.type === SpanType.WORKFLOW_STEP);
    expect(steps.length).toBeGreaterThan(0);
    expect(new Set(steps.map(span => span.parentSpanId))).toEqual(new Set([saved]));
  });

  // The suspend is held back: on `workflows`, where a worker handles it, or on `workflows-finish`, where the worker
  // that opened the run span hears of it.
  let suspendHeard: PromiseWithResolvers<void>;
  let heldOn: 'workflows' | 'workflows-finish';
  class HeldSuspendPubSub extends UnixSocketPubSub {
    subscribe(...[topic, cb, options]: Parameters<UnixSocketPubSub['subscribe']>) {
      const held: EventCallback = async (event, ack) => {
        if (event.type === 'workflow.suspend') await suspendHeard.promise;
        return cb(event, ack);
      };
      return super.subscribe(topic, topic === heldOn ? held : cb, options);
    }
  }

  // The run goes on from the API process, or from the worker that holds the run span, whose span it then replaces.
  it.each([
    ['resumed from the API process', 'workflows-finish', 'api', 'resume'],
    ['resumed from the worker that opened its span', 'workflows-finish', 'opener', 'resume'],
    ['time traveled from the API process', 'workflows-finish', 'api', 'timeTravel'],
    ['resumed from the API process', 'workflows', 'api', 'resume'],
  ] as const)('ends the run span of a run %s when the suspend is late on %s', async (_, late, from, how) => {
    suspendHeard = Promise.withResolvers();
    heldOn = late;
    const api = await startProcess(false);
    const workers = [
      await startProcess(true, new HeldSuspendPubSub(socket())),
      await startProcess(true, new HeldSuspendPubSub(socket())),
    ];

    const workflow = api.getWorkflow('paused');
    const run = await workflow.createRun();
    await run.startAsync({ inputData: {} });
    await expect.poll(async () => (await workflow.getWorkflowRunById(run.runId))?.status).toBe('suspended');
    const opener = workers.find(worker => worker.__getRunTracingContext(run.runId));
    expect(opener).toBeDefined();
    const again = await (from === 'api' ? api : opener!).getWorkflow('paused').createRun({ runId: run.runId });
    const result =
      how === 'resume'
        ? await again.resume({ step: 'approval', resumeData: { approved: true } })
        : await again.timeTravel({ step: 'after', inputData: {} });
    expect(result.status).toBe('success');
    suspendHeard.resolve();

    await expect
      .poll(() =>
        ended()
          .filter(span => span.type === SpanType.WORKFLOW_RUN)
          .map(span => span.outcome)
          .sort(),
      )
      .toEqual(['success', 'suspend']);
  });

  // The first end of a run is held back on `workflows`.
  let endHeard: PromiseWithResolvers<void>;
  let endsSeen = 0;
  class HeldEndPubSub extends UnixSocketPubSub {
    subscribe(...[topic, cb, options]: Parameters<UnixSocketPubSub['subscribe']>) {
      const held: EventCallback = async (event, ack) => {
        if (event.type === 'workflow.end' && endsSeen++ === 0) await endHeard.promise;
        return cb(event, ack);
      };
      return super.subscribe(topic, topic === 'workflows' ? held : cb, options);
    }
  }

  it('ends the run span of a run whose end is late when a time travel saves its own span first', async () => {
    endHeard = Promise.withResolvers();
    endsSeen = 0;
    const api = await startProcess(false);
    // With three workers, the run ends on a worker other than the one that opened its span.
    for (let i = 0; i < 3; i++) await startProcess(true, new HeldEndPubSub(socket()));

    const workflow = api.getWorkflow('split');
    const run = await workflow.createRun();
    await run.startAsync({ inputData: {} });
    await expect.poll(async () => (await workflow.getWorkflowRunById(run.runId))?.status).toBe('success');
    const again = await api.getWorkflow('split').createRun({ runId: run.runId });
    expect((await again.timeTravel({ step: 'second', inputData: {} })).status).toBe('success');
    endHeard.resolve();

    await expect
      .poll(() =>
        ended()
          .filter(span => span.type === SpanType.WORKFLOW_RUN)
          .map(span => span.outcome),
      )
      .toEqual(['success', 'success']);
  });

  it('ends the run span of a run as suspended when the finish of its resume is too large to publish', async () => {
    // Only a compact `workflow.publish-failed` reaches `workflows-finish` for the resume.
    class TooLargeResumePubSub extends HeldSuspendPubSub {
      publish(...[topic, event, options]: Parameters<UnixSocketPubSub['publish']>) {
        if (topic === 'workflows-finish' && event.type === 'workflow.end' && event.data.resumeSteps?.length) {
          return Promise.reject(new PublisherQueueLimitError('UnixSocketPubSub publisher queue limit exceeded'));
        }
        return super.publish(topic, event, options);
      }
    }
    suspendHeard = Promise.withResolvers();
    heldOn = 'workflows-finish';
    const api = await startProcess(false);
    await startProcess(true, new TooLargeResumePubSub(socket()));
    await startProcess(true, new TooLargeResumePubSub(socket()));

    const workflow = api.getWorkflow('paused');
    const run = await workflow.createRun();
    await run.startAsync({ inputData: {} });
    await expect.poll(async () => (await workflow.getWorkflowRunById(run.runId))?.status).toBe('suspended');
    const again = await api.getWorkflow('paused').createRun({ runId: run.runId });
    await expect(again.resume({ step: 'approval', resumeData: { approved: true } })).rejects.toThrow();
    suspendHeard.resolve();

    await expect
      .poll(() =>
        ended()
          .filter(span => span.type === SpanType.WORKFLOW_RUN)
          .map(span => span.outcome)
          .sort(),
      )
      .toEqual(['error', 'suspend']);
  });
});
