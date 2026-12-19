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
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod/v4';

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
    const paused = createWorkflow({ id: 'paused', inputSchema: empty, outputSchema: empty }).then(approval).commit();
    const mastra = new Mastra({
      logger: false,
      storage,
      pubsub,
      workflows: { split: workflow, paused },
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

  it('ends the run span of a startAsync() run when another worker finishes the run', async () => {
    const api = await startProcess(false);
    await startProcess(true);
    await startProcess(true);

    const runs = 6;
    for (let i = 0; i < runs; i++) {
      const run = await api.getWorkflow('split').createRun();
      await run.startAsync({ inputData: {} });
    }

    await expect
      .poll(() => ended().filter(span => span.type === SpanType.WORKFLOW_RUN).length, { timeout: 10_000 })
      .toBe(runs);
    const runSpans = ended().filter(span => span.type === SpanType.WORKFLOW_RUN);
    expect(new Set(runSpans.map(span => span.id)).size).toBe(runs);
    expect(runSpans.map(span => span.outcome)).toEqual(Array(runs).fill('success'));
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

  // The worker that opened the run span hears of the suspend on `workflows-finish`. Here that is held back.
  let suspendHeard: PromiseWithResolvers<void>;
  class HeldSuspendPubSub extends UnixSocketPubSub {
    subscribe(...[topic, cb, options]: Parameters<UnixSocketPubSub['subscribe']>) {
      const held: EventCallback = async (event, ack) => {
        if (event.type === 'workflow.suspend') await suspendHeard.promise;
        return cb(event, ack);
      };
      return super.subscribe(topic, topic === 'workflows-finish' ? held : cb, options);
    }
  }

  it('ends the run span of a run that is resumed before its worker hears of the suspend', async () => {
    suspendHeard = Promise.withResolvers();
    const api = await startProcess(false);
    const workers = [
      await startProcess(true, new HeldSuspendPubSub(socket())),
      await startProcess(true, new HeldSuspendPubSub(socket())),
    ];

    const workflow = api.getWorkflow('paused');
    const run = await workflow.createRun();
    await run.startAsync({ inputData: {} });
    await expect.poll(async () => (await workflow.getWorkflowRunById(run.runId))?.status).toBe('suspended');
    // The resume is called in the process that still holds the run span, so its span replaces that one.
    const opener = workers.find(worker => worker.__getRunTracingContext(run.runId)) ?? workers[0]!;
    const resumed = await opener.getWorkflow('paused').createRun({ runId: run.runId });
    expect((await resumed.resume({ step: 'approval', resumeData: { approved: true } })).status).toBe('success');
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
});
