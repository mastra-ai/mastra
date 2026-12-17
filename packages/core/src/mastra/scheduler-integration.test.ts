import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { EventEmitterPubSub } from '../events/event-emitter';
import type { EventCallback, SubscribeOptions } from '../events/types';
import { NOTIFICATION_DISPATCH_SCHEDULE_ROW_ID } from '../notifications/workflow';
import { MockStore } from '../storage/mock';
import { createStep as createDefaultStep, createWorkflow as createDefaultWorkflow } from '../workflows';
import { createStep, createWorkflow as createEventedWorkflow } from '../workflows/evented';
import { computeScheduleDefinitionHash } from '../workflows/scheduler';
import { Mastra } from './index';

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 2000,
  intervalMs = 10,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error(`waitUntil predicate did not become true within ${timeoutMs}ms`);
}

async function waitForScheduler(mastra: Mastra): Promise<void> {
  await waitUntil(() => mastra.scheduler?.isRunning === true);
}

/**
 * Drain microtasks + a couple of macrotask turns so any pending async init
 * settles. Used by tests that assert the scheduler intentionally did NOT start,
 * where there is no positive predicate to poll on.
 */
async function flushAsyncInit(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
}

const withoutNotificationDispatch = { notifications: { dispatch: { enabled: false } } } as const;

/**
 * Wrap every method of a store and record its name on each call. Lets a test
 * assert that boot touched the store not at all, instead of naming the one
 * method it happens to know about today.
 */
function recordStoreCalls(store: object): string[] {
  const calls: string[] = [];
  for (const method of Object.getOwnPropertyNames(Object.getPrototypeOf(store))) {
    if (method === 'constructor') continue;
    const original = (store as Record<string, unknown>)[method];
    if (typeof original !== 'function') continue;
    vi.spyOn(store as never, method as never).mockImplementation(((...args: unknown[]) => {
      calls.push(method);
      return (original as (...a: unknown[]) => unknown).apply(store, args);
    }) as never);
  }
  return calls;
}

describe('Mastra — workflow scheduler integration', () => {
  it('auto-instantiates the scheduler when a workflow declares a schedule', async () => {
    const wf = createEventedWorkflow({
      id: 'scheduled-wf',
      inputSchema: z.object({}),
      outputSchema: z.object({}),
      schedule: { cron: '*/5 * * * *', inputData: { hello: 'world' } },
    });
    wf.then(
      createStep({
        id: 'noop',
        inputSchema: z.object({}),
        outputSchema: z.object({}),
        execute: async () => ({}),
      }) as any,
    ).commit();

    const mastra = new Mastra({
      logger: false,
      ...withoutNotificationDispatch,
      storage: new MockStore(),
      workflows: { wf } as any,
    });

    // Start workers — the SchedulerWorker initializes and starts the tick loop.
    await mastra.startWorkers();
    await waitForScheduler(mastra);

    const scheduler = mastra.scheduler;
    expect(scheduler).toBeDefined();
    expect(scheduler!.isRunning).toBe(true);

    const schedulesStore = await mastra.getStorage()!.getStore('schedules');
    const schedules = await schedulesStore!.listSchedules();
    expect(schedules.find(s => s.id === 'wf_scheduled-wf')).toBeDefined();

    await mastra.shutdown();
    expect(scheduler!.isRunning).toBe(false);
  });

  it('does not instantiate the scheduler or poll storage when no schedules are configured', async () => {
    const storage = new MockStore();
    const schedulesStore = (await storage.getStore('schedules'))!;
    const calls = recordStoreCalls(schedulesStore);

    const mastra = new Mastra({
      logger: false,
      ...withoutNotificationDispatch,
      storage,
      scheduler: { tickIntervalMs: 20 },
    });

    await mastra.startWorkers();
    // Several tick intervals: if a scheduler were running it would have
    // polled `listDueSchedules` many times by now.
    await new Promise(resolve => setTimeout(resolve, 200));

    // An idle app with storage must not keep the database awake — a
    // permanent poll loop breaks scale-to-zero on serverless hosts. The
    // only permitted read is the one-shot boot probe for persisted rows.
    expect(mastra.scheduler).toBeUndefined();
    expect(calls.filter(m => m === 'listDueSchedules')).toHaveLength(0);
    expect(calls.filter(m => m === 'listSchedules').length).toBeLessThanOrEqual(1);

    await mastra.shutdown();
  });

  it('does not instantiate the scheduler when only unscheduled workflows are registered', async () => {
    const storage = new MockStore();

    const wf = createDefaultWorkflow({
      id: 'plain-wf',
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

    const mastra = new Mastra({
      logger: false,
      ...withoutNotificationDispatch,
      storage,
      workflows: { wf } as any,
    });

    await mastra.startWorkers();
    await flushAsyncInit();

    // Boot-time cold rehydration may probe the schedules store; the
    // invariant under test is that no scheduler worker is created.
    expect(mastra.scheduler).toBeUndefined();

    await mastra.shutdown();
  });

  describe('scheduled default workflows (#18807)', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    const echoSchema = z.object({ hello: z.string() });

    const buildScheduledDefault = (id: string, execute = vi.fn(async ({ inputData }: any) => inputData)) => {
      const wf = createDefaultWorkflow({
        id,
        inputSchema: echoSchema,
        outputSchema: echoSchema,
        schedule: { cron: '*/5 * * * *', inputData: { hello: 'world' } },
      })
        .then(createDefaultStep({ id: 'echo', inputSchema: echoSchema, outputSchema: echoSchema, execute }))
        .commit();
      return { wf, execute };
    };

    const withTimeout = <T>(promise: Promise<T>, ms = 3000): Promise<T> =>
      Promise.race([
        promise,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms)),
      ]);

    const warnLogger = () => {
      const warn = vi.fn();
      return {
        warn,
        logger: { warn, info: vi.fn(), debug: vi.fn(), error: vi.fn(), trackException: vi.fn() } as any,
      };
    };

    /** Make the declarative row due now and return its fire time and the run id the fire claims. */
    const makeDue = async (storage: InstanceType<typeof MockStore>, workflowId: string) => {
      const schedulesStore = (await storage.getStore('schedules'))!;
      const due = Date.now() - 5_000;
      await schedulesStore.updateSchedule(`wf_${workflowId}`, { nextFireAt: due });
      return { runId: `sched_wf_${workflowId}_${due}`, due };
    };

    const stepRunPublishes = (publish: { mock: { calls: unknown[][] } }) =>
      publish.mock.calls.filter(
        ([topic, event]) => topic === 'workflows' && (event as any)?.type === 'workflow.step.run',
      );

    it('runs a scheduled workflow started directly (e.g. over HTTP) without any workers', async () => {
      vi.stubEnv('MASTRA_WORKERS', undefined);
      const { wf } = buildScheduledDefault('http-started-wf');
      new Mastra({ logger: false, ...withoutNotificationDispatch, storage: new MockStore(), workflows: { wf } });

      expect(wf.engineType).toBe('default');

      // The reported hang: `start()` never resolved because nothing consumed
      // the evented engine's `workflows` topic. The timeout turns a regression
      // into a failure instead of a stuck test.
      const run = await wf.createRun();
      const result = await withTimeout(run.start({ inputData: { hello: 'http' } }));

      expect(result.status).toBe('success');
      expect((result as any).result).toEqual({ hello: 'http' });
      expect((await wf.getWorkflowRunById(run.runId))?.status).toBe('success');
    });

    it('runs scheduler fires for default-engine workflows in-process through the workflow event processor', async () => {
      vi.stubEnv('MASTRA_WORKERS', undefined);
      const storage = new MockStore();
      const pubsub = new EventEmitterPubSub();
      const { wf, execute } = buildScheduledDefault('in-process-wf');
      const mastra = new Mastra({ logger: false, ...withoutNotificationDispatch, storage, pubsub, workflows: { wf } });

      try {
        await mastra.startWorkers();
        await waitForScheduler(mastra);

        const publish = vi.spyOn(pubsub, 'publish');
        const { runId, due } = await makeDue(storage, 'in-process-wf');
        await mastra.scheduler!.tick();

        await waitUntil(async () => (await wf.getWorkflowRunById(runId))?.status === 'success');
        expect(publish).toHaveBeenCalledWith(
          'workflows',
          expect.objectContaining({
            type: 'workflow.start',
            runId,
            data: expect.objectContaining({
              scheduleTrigger: { scheduleId: 'wf_in-process-wf', scheduledFireAt: due, triggerKind: 'schedule-fire' },
            }),
          }),
          { localOnly: true },
        );
        expect(stepRunPublishes(publish)).toHaveLength(0);
        expect(execute).toHaveBeenCalledTimes(1);
        expect(execute.mock.calls[0]![0].inputData).toEqual({ hello: 'world' });
      } finally {
        await mastra.shutdown();
      }
    });

    it.each([
      'colocated',
      'copied payload',
      'local fan-out',
      'unnumbered retry',
      'unnumbered rejection',
      'split',
    ] as const)('runs the scheduled fire once with %s workers', async topology => {
      vi.stubEnv('MASTRA_WORKERS', undefined);
      // Exercise the local delivery shape of adapters such as Redis Streams, which fan out
      // locally even though their broker subscriptions use a consumer group.
      class LocalFanoutPubSub extends EventEmitterPubSub {
        override subscribe(topic: string, cb: EventCallback, options?: SubscribeOptions): Promise<void> {
          return super.subscribe(topic, cb, topic === 'workflows' ? { ...options, group: undefined } : options);
        }
      }
      let unnumberedNacks = 0;
      class UnnumberedPubSub extends EventEmitterPubSub {
        #wrappers = new WeakMap<EventCallback, EventCallback>();

        override subscribe(topic: string, cb: EventCallback, options?: SubscribeOptions): Promise<void> {
          if (topic !== 'workflows') return super.subscribe(topic, cb, options);
          const wrapper: EventCallback = (event, ack, nack, extend) => {
            if (event.type !== 'workflow.start') return cb(event, ack, nack, extend);
            return cb(
              { ...event, deliveryAttempt: undefined },
              ack,
              async () => {
                if (++unnumberedNacks === 1) await nack?.();
                else await ack?.();
              },
              extend,
            );
          };
          this.#wrappers.set(cb, wrapper);
          return super.subscribe(topic, wrapper, options);
        }

        override unsubscribe(topic: string, cb: EventCallback): Promise<void> {
          return super.unsubscribe(topic, this.#wrappers.get(cb) ?? cb);
        }
      }
      const pubsub =
        topology === 'local fan-out'
          ? new LocalFanoutPubSub()
          : topology === 'unnumbered retry' || topology === 'unnumbered rejection'
            ? new UnnumberedPubSub()
            : new EventEmitterPubSub();
      const deliver = pubsub.publish.bind(pubsub);
      const publish = vi.spyOn(pubsub, 'publish');
      if (topology === 'copied payload') {
        publish.mockImplementation((topic, event, options) =>
          deliver(topic, event.type === 'workflow.start' ? { ...event, data: { ...event.data } } : event, options),
        );
      }
      const storage = new MockStore();
      const makeInstance = (answer: string) => {
        const { wf, execute } = buildScheduledDefault(
          'shared-scheduled-wf',
          vi.fn(async (_args: any) => ({ hello: answer })),
        );
        const mastra = new Mastra({
          logger: false,
          ...withoutNotificationDispatch,
          storage,
          pubsub,
          workflows: { wf },
        });
        return { wf, execute, mastra };
      };
      const sibling = makeInstance('sibling');
      if (topology === 'split') vi.stubEnv('MASTRA_WORKERS', 'scheduler');
      const owner = makeInstance('owner');
      if (topology === 'unnumbered rejection') {
        const register = owner.mastra.__registerWorkflowEventConsumer.bind(owner.mastra);
        let rejectNextStart = true;
        vi.spyOn(owner.mastra, '__registerWorkflowEventConsumer').mockImplementation(consumer =>
          register(async event => {
            if (event.type === 'workflow.start' && rejectNextStart) {
              rejectNextStart = false;
              throw new Error('Temporary consumer failure');
            }
            return consumer(event);
          }),
        );
      }
      try {
        await sibling.mastra.startWorkers('orchestration');
        await owner.mastra.startWorkers();
        await waitForScheduler(owner.mastra);
        const { runId } = await makeDue(storage, owner.wf.id);
        let injectedFailure = false;
        const workflowsStore = (await storage.getStore('workflows'))!;
        const load = workflowsStore.loadWorkflowSnapshot.bind(workflowsStore);
        if (topology === 'unnumbered retry') {
          vi.spyOn(workflowsStore, 'loadWorkflowSnapshot').mockImplementation(args => {
            if (args.runId === runId && !injectedFailure) {
              injectedFailure = true;
              return Promise.reject(new Error('Temporary snapshot read failure'));
            }
            return load(args);
          });
        }
        await owner.mastra.scheduler!.tick();

        const [expected, unexpected] = topology === 'split' ? [sibling, owner] : [owner, sibling];
        await waitUntil(() => owner.execute.mock.calls.length + sibling.execute.mock.calls.length > 0);
        expect(unexpected.execute).not.toHaveBeenCalled();
        await waitUntil(async () => (await expected.wf.getWorkflowRunById(runId))?.status === 'success');
        expect(expected.execute).toHaveBeenCalledTimes(1);
        expect(publish).toHaveBeenCalledWith(
          'workflows',
          expect.objectContaining({ type: 'workflow.start', runId }),
          topology === 'split' ? undefined : { localOnly: true },
        );
      } finally {
        await Promise.all([sibling.mastra.stopWorkers(), owner.mastra.stopWorkers()]);
        await pubsub.close();
      }
    });

    it('delivers the boot warm-up fire in-process', async () => {
      vi.stubEnv('MASTRA_WORKERS', undefined);
      const storage = new MockStore();

      // First boot writes the declarative row; the second boot finds it overdue.
      const first = new Mastra({
        logger: false,
        ...withoutNotificationDispatch,
        storage,
        workflows: { wf: buildScheduledDefault('warm-up-wf').wf },
      });
      await first.startWorkers();
      await waitForScheduler(first);
      await first.shutdown();
      const { runId, due } = await makeDue(storage, 'warm-up-wf');

      const { wf, execute } = buildScheduledDefault('warm-up-wf');
      const pubsub = new EventEmitterPubSub();
      const publish = vi.spyOn(pubsub, 'publish');
      const second = new Mastra({ logger: false, ...withoutNotificationDispatch, storage, pubsub, workflows: { wf } });
      try {
        await second.startWorkers();

        // The warm-up tick claims the fire during startWorkers(); the
        // orchestration worker exists from construction, so it is already
        // consuming `workflows` when the fire is published.
        const schedulesStore = (await storage.getStore('schedules'))!;
        await waitUntil(async () => (await schedulesStore.getSchedule('wf_warm-up-wf'))?.lastRunId === runId);
        await waitUntil(async () => (await wf.getWorkflowRunById(runId))?.status === 'success');
        expect(publish).toHaveBeenCalledWith(
          'workflows',
          expect.objectContaining({
            type: 'workflow.start',
            runId,
            data: expect.objectContaining({
              scheduleTrigger: { scheduleId: 'wf_warm-up-wf', scheduledFireAt: due, triggerKind: 'schedule-fire' },
            }),
          }),
          { localOnly: true },
        );
        expect(stepRunPublishes(publish)).toHaveLength(0);
        expect(execute).toHaveBeenCalledTimes(1);
      } finally {
        await second.shutdown();
      }
    });

    it('delivers the warm-up fire in-process when the scheduler starts lazily after boot', async () => {
      vi.stubEnv('MASTRA_WORKERS', undefined);
      const storage = new MockStore();
      const pubsub = new EventEmitterPubSub();
      const execute = vi.fn(async ({ inputData }: any) => inputData);
      const wf = createDefaultWorkflow({ id: 'lazy-wf', inputSchema: echoSchema, outputSchema: echoSchema })
        .then(createDefaultStep({ id: 'echo', inputSchema: echoSchema, outputSchema: echoSchema, execute }))
        .commit();
      const mastra = new Mastra({ logger: false, ...withoutNotificationDispatch, storage, pubsub, workflows: { wf } });

      try {
        // No schedule exists at boot, so startWorkers() leaves the scheduler off.
        await mastra.startWorkers();
        expect(mastra.scheduler).toBeUndefined();

        const schedulesStore = (await storage.getStore('schedules'))!;
        const due = Date.now() - 5_000;
        await schedulesStore.createSchedule({
          id: 'lazy-sched',
          target: { type: 'workflow', workflowId: 'lazy-wf', inputData: { hello: 'lazy' } },
          cron: '*/5 * * * *',
          status: 'active',
          nextFireAt: due,
          createdAt: due,
          updatedAt: due,
        });
        const runId = `sched_lazy-sched_${due}`;

        const publish = vi.spyOn(pubsub, 'publish');
        await mastra.__ensureScheduleRuntimeReady();

        await waitUntil(async () => (await wf.getWorkflowRunById(runId))?.status === 'success');
        expect(publish).toHaveBeenCalledWith(
          'workflows',
          expect.objectContaining({
            type: 'workflow.start',
            runId,
            data: expect.objectContaining({
              scheduleTrigger: { scheduleId: 'lazy-sched', scheduledFireAt: due, triggerKind: 'schedule-fire' },
            }),
          }),
          { localOnly: true },
        );
        expect(stepRunPublishes(publish)).toHaveLength(0);
        expect(execute).toHaveBeenCalledTimes(1);
      } finally {
        await mastra.shutdown();
      }
    });

    it('promotes to evented when MASTRA_WORKERS is set, warns once, and fires through the workflow event processor', async () => {
      vi.stubEnv('MASTRA_WORKERS', 'scheduler,orchestration');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const storage = new MockStore();
      const pubsub = new EventEmitterPubSub();
      const { wf, execute } = buildScheduledDefault('split-wf');
      const explicit = createEventedWorkflow({
        id: 'explicit-evented-wf',
        inputSchema: z.object({}),
        outputSchema: z.object({}),
        schedule: { cron: '0 * * * *' },
      });
      explicit
        .then(
          createStep({
            id: 'noop',
            inputSchema: z.object({}),
            outputSchema: z.object({}),
            execute: async () => ({}),
          }) as any,
        )
        .commit();
      const mastra = new Mastra({
        logger: false,
        ...withoutNotificationDispatch,
        storage,
        pubsub,
        workflows: { wf, explicit } as any,
      });

      // Only the auto-promoted workflow warns; the explicit evented import does not.
      const promotionWarnings = warn.mock.calls.filter(([message]) =>
        String(message).includes('MASTRA_WORKERS is set'),
      );
      expect(wf.engineType).toBe('evented');
      expect(promotionWarnings).toHaveLength(1);
      expect(String(promotionWarnings[0]![0])).toContain('"split-wf"');
      warn.mockRestore();

      try {
        await mastra.startWorkers();
        await waitForScheduler(mastra);

        const publish = vi.spyOn(pubsub, 'publish');
        const { runId } = await makeDue(storage, 'split-wf');
        await mastra.scheduler!.tick();

        await waitUntil(async () => (await wf.getWorkflowRunById(runId))?.status === 'success');
        expect(publish).toHaveBeenCalledWith(
          'workflows',
          expect.objectContaining({ type: 'workflow.start', runId }),
          expect.anything(),
        );
        // Promoted workflows are evented, so the processor steps them instead of
        // running them in-process.
        expect(stepRunPublishes(publish).length).toBeGreaterThan(0);
        expect(execute).toHaveBeenCalledTimes(1);
      } finally {
        await mastra.shutdown();
      }
    });

    it('resumes a run suspended on the evented engine after the workflow moves to the default engine', async () => {
      vi.stubEnv('MASTRA_WORKERS', undefined);
      const storage = new MockStore();
      const approvalStep = createDefaultStep({
        id: 'approval',
        inputSchema: echoSchema,
        outputSchema: z.object({ approved: z.boolean() }),
        resumeSchema: z.object({ approved: z.boolean() }),
        execute: async ({ resumeData, suspend }) => {
          if (!resumeData) return suspend({});
          return { approved: resumeData.approved };
        },
      });
      const schedule = { cron: '*/5 * * * *', inputData: { hello: 'world' } };
      const runId = 'upgrade-run';

      // Before the upgrade, a scheduled `createWorkflow` ran on the evented engine.
      const before = createEventedWorkflow({
        id: 'upgrade-wf',
        inputSchema: echoSchema,
        outputSchema: z.object({ approved: z.boolean() }),
        schedule,
      })
        .then(approvalStep as any)
        .commit();
      const oldMastra = new Mastra({
        logger: false,
        ...withoutNotificationDispatch,
        storage,
        workflows: { wf: before } as any,
      });
      await oldMastra.startWorkers();
      try {
        const run = await before.createRun({ runId });
        const started = await withTimeout(run.start({ inputData: { hello: 'world' } }));
        expect(started.status).toBe('suspended');
      } finally {
        await oldMastra.shutdown();
      }

      // After the upgrade, the same declaration builds a default-engine workflow.
      const after = createDefaultWorkflow({
        id: 'upgrade-wf',
        inputSchema: echoSchema,
        outputSchema: z.object({ approved: z.boolean() }),
        schedule,
      })
        .then(approvalStep)
        .commit();
      expect(after.engineType).toBe('default');
      new Mastra({ logger: false, ...withoutNotificationDispatch, storage, workflows: { wf: after } });

      const resumed = await withTimeout(
        (await after.createRun({ runId })).resume({ step: 'approval', resumeData: { approved: true } }),
      );
      expect(resumed.status).toBe('success');
      expect((resumed as any).result).toEqual({ approved: true });
    });

    it('ignores `schedule` on engines the Mastra scheduler does not dispatch, with a warning', async () => {
      vi.stubEnv('MASTRA_WORKERS', undefined);
      const storage = new MockStore();
      const { wf } = buildScheduledDefault('inngest-like-wf');
      // Stand-in for an Inngest/Temporal workflow that inherited `schedule`.
      (wf as any).engineType = 'inngest';
      const { warn, logger } = warnLogger();
      const mastra = new Mastra({
        logger,
        ...withoutNotificationDispatch,
        storage,
        scheduler: { enabled: true },
        workflows: { wf } as any,
      });

      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('runs on the inngest engine'),
        expect.objectContaining({ workflowId: 'inngest-like-wf' }),
      );

      try {
        await mastra.startWorkers();
        await waitForScheduler(mastra);
        const schedules = await (await storage.getStore('schedules'))!.listSchedules();
        expect(schedules.find(s => s.id === 'wf_inngest-like-wf')).toBeUndefined();
      } finally {
        await mastra.shutdown();
      }
    });
  });

  it('starts the scheduler when scheduler.enabled is true even with no scheduled workflows', async () => {
    const mastra = new Mastra({
      logger: false,
      ...withoutNotificationDispatch,
      storage: new MockStore(),
      scheduler: { enabled: true },
    });

    await mastra.startWorkers();
    await waitForScheduler(mastra);
    expect(mastra.scheduler).toBeDefined();
    expect(mastra.scheduler!.isRunning).toBe(true);

    await mastra.shutdown();
    expect(mastra.scheduler!.isRunning).toBe(false);
  });

  it('keeps one scheduler across repeated startWorkers calls and stops it', async () => {
    const mastra = new Mastra({
      logger: false,
      ...withoutNotificationDispatch,
      storage: new MockStore(),
      scheduler: { enabled: true, tickIntervalMs: 20 },
    });

    let originalScheduler: Mastra['scheduler'];
    let exposedAfterSecondStart: Mastra['scheduler'];
    try {
      await mastra.startWorkers();
      await waitForScheduler(mastra);
      originalScheduler = mastra.scheduler;
      expect(originalScheduler).toBeDefined();

      // A second sequential startup must not replace the active scheduler with
      // a fresh, unreferenced instance (the #31010 orphan): the replacement is
      // never started, so `stopWorkers()` can only stop it while the original
      // object keeps its tick loop alive.
      await mastra.startWorkers();
      exposedAfterSecondStart = mastra.scheduler;

      await mastra.stopWorkers();

      expect(exposedAfterSecondStart).toBe(originalScheduler);
      expect(originalScheduler!.isRunning).toBe(false);
      expect(mastra.getWorker('scheduler')?.isRunning).toBe(false);
    } finally {
      // Direct cleanup is mandatory: on the unfixed baseline the second
      // startWorkers() orphans the original scheduler, so stopWorkers() only
      // stops the replacement and the original keeps its timer alive. Without
      // stopping it here the red regression would leak an active interval.
      await mastra.stopWorkers().catch(() => {});
      if (originalScheduler?.isRunning) await originalScheduler.stop().catch(() => {});
      if (
        exposedAfterSecondStart &&
        exposedAfterSecondStart !== originalScheduler &&
        exposedAfterSecondStart.isRunning
      ) {
        await exposedAfterSecondStart.stop().catch(() => {});
      }
    }
  });

  describe('upsert on redeploy', () => {
    const buildScheduledWorkflow = (cfg: {
      cron: string;
      timezone?: string;
      inputData?: Record<string, unknown>;
      metadata?: Record<string, unknown>;
    }) => {
      const wf = createEventedWorkflow({
        id: 'rolling-wf',
        inputSchema: z.object({}),
        outputSchema: z.object({}),
        schedule: cfg as any,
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
    };

    const boot = async (storage: InstanceType<typeof MockStore>, wf: ReturnType<typeof buildScheduledWorkflow>) => {
      const mastra = new Mastra({
        logger: false,
        ...withoutNotificationDispatch,
        storage,
        workflows: { wf } as any,
      });
      await mastra.startWorkers();
      await waitForScheduler(mastra);
      return mastra;
    };

    it('rewrites cron and recomputes nextFireAt when the cron expression changes', async () => {
      const storage = new MockStore();

      // Use crons with deliberately different cadences that cannot land on
      // the same next-fire minute regardless of when the test runs.
      const first = await boot(storage, buildScheduledWorkflow({ cron: '0 9 * * 1' })); // Mondays 09:00
      const schedulesStore = (await storage.getStore('schedules'))!;
      const initial = await schedulesStore.getSchedule('wf_rolling-wf');
      expect(initial?.cron).toBe('0 9 * * 1');
      const initialNextFireAt = initial!.nextFireAt;
      await first.shutdown();

      const second = await boot(storage, buildScheduledWorkflow({ cron: '30 14 * * 5' })); // Fridays 14:30
      const updated = await schedulesStore.getSchedule('wf_rolling-wf');
      expect(updated?.cron).toBe('30 14 * * 5');
      // nextFireAt was anchored to the old cron; cron change must invalidate it.
      expect(updated!.nextFireAt).not.toBe(initialNextFireAt);
      await second.shutdown();
    });

    it('registers a declarative schedule whose cron has no future occurrence as completed', async () => {
      const storage = new MockStore();

      const mastra = await boot(storage, buildScheduledWorkflow({ cron: '0 0 10 23 9 * 2020' }));
      const schedulesStore = (await storage.getStore('schedules'))!;
      const row = await schedulesStore.getSchedule('wf_rolling-wf');

      expect(row?.status).toBe('completed');
      expect(row?.cron).toBe('0 0 10 23 9 * 2020');
      await mastra.shutdown();
    });

    it('completes a declarative schedule when a redeploy passes an exhausted cron, and re-arms it when the cron can fire again', async () => {
      const storage = new MockStore();
      const schedulesStore = (await storage.getStore('schedules'))!;

      const first = await boot(storage, buildScheduledWorkflow({ cron: '*/5 * * * *' }));
      expect((await schedulesStore.getSchedule('wf_rolling-wf'))?.status).toBe('active');
      await first.shutdown();

      // Exhausted cron: the row is completed instead of skipping the write, so
      // the rest of the patch (target payload here) still lands.
      const second = await boot(storage, buildScheduledWorkflow({ cron: '0 0 10 23 9 * 2020', inputData: { v: 2 } }));
      const completed = await schedulesStore.getSchedule('wf_rolling-wf');
      expect(completed?.status).toBe('completed');
      expect(completed?.cron).toBe('0 0 10 23 9 * 2020');
      expect((completed!.target as any).inputData).toEqual({ v: 2 });
      await second.shutdown();

      // A cadence that can fire again reactivates the completed row.
      const third = await boot(storage, buildScheduledWorkflow({ cron: '*/5 * * * *' }));
      const reactivated = await schedulesStore.getSchedule('wf_rolling-wf');
      expect(reactivated?.status).toBe('active');
      expect(reactivated!.nextFireAt).toBeGreaterThan(Date.now());
      await third.shutdown();
    });

    it('updates the target payload when inputData changes', async () => {
      const storage = new MockStore();

      const first = await boot(storage, buildScheduledWorkflow({ cron: '*/5 * * * *', inputData: { v: 1 } }));
      await first.shutdown();

      const second = await boot(storage, buildScheduledWorkflow({ cron: '*/5 * * * *', inputData: { v: 2 } }));
      const schedulesStore = (await storage.getStore('schedules'))!;
      const updated = await schedulesStore.getSchedule('wf_rolling-wf');
      expect((updated!.target as any).inputData).toEqual({ v: 2 });
      await second.shutdown();
    });

    it('does not unpause a schedule that was paused out-of-band', async () => {
      const storage = new MockStore();

      const first = await boot(storage, buildScheduledWorkflow({ cron: '*/5 * * * *' }));
      const schedulesStore = (await storage.getStore('schedules'))!;
      await schedulesStore.updateSchedule('wf_rolling-wf', { status: 'paused' });
      await first.shutdown();

      // Redeploy with a config change — must not flip status back to 'active'.
      const second = await boot(storage, buildScheduledWorkflow({ cron: '0 * * * *' }));
      const after = await schedulesStore.getSchedule('wf_rolling-wf');
      expect(after?.status).toBe('paused');
      expect(after?.cron).toBe('0 * * * *');
      await second.shutdown();
    });

    it('does not write when nothing has changed', async () => {
      const storage = new MockStore();

      const first = await boot(storage, buildScheduledWorkflow({ cron: '*/5 * * * *', inputData: { v: 1 } }));
      const schedulesStore = (await storage.getStore('schedules'))!;
      const initial = await schedulesStore.getSchedule('wf_rolling-wf');
      await first.shutdown();

      const updateSpy = vi.spyOn(schedulesStore, 'updateSchedule');
      const second = await boot(storage, buildScheduledWorkflow({ cron: '*/5 * * * *', inputData: { v: 1 } }));
      expect(updateSpy).not.toHaveBeenCalled();
      const after = await schedulesStore.getSchedule('wf_rolling-wf');
      expect(after?.updatedAt).toBe(initial?.updatedAt);
      await second.shutdown();
    });

    it('registers a declarative one-off runAt and never resurrects it once completed', async () => {
      const storage = new MockStore();
      const runAt = Date.now() + 60 * 60_000;

      const first = await boot(storage, buildScheduledWorkflow({ runAt } as any));
      const schedulesStore = (await storage.getStore('schedules'))!;
      const created = await schedulesStore.getSchedule('wf_rolling-wf');
      expect(created).toMatchObject({ cron: '', runAt, nextFireAt: runAt, status: 'active' });
      await schedulesStore.updateSchedule('wf_rolling-wf', { status: 'completed' });
      await first.shutdown();

      const second = await boot(storage, buildScheduledWorkflow({ runAt } as any));
      expect((await schedulesStore.getSchedule('wf_rolling-wf'))?.status).toBe('completed');
      await second.shutdown();

      const newRunAt = runAt + 60_000;
      const third = await boot(storage, buildScheduledWorkflow({ runAt: new Date(newRunAt) } as any));
      expect(await schedulesStore.getSchedule('wf_rolling-wf')).toMatchObject({
        runAt: newRunAt,
        nextFireAt: newRunAt,
        status: 'active',
      });
      await third.shutdown();
    });

    it('records a declarative one-off whose runAt already passed as completed without firing', async () => {
      const storage = new MockStore();
      const mastra = await boot(storage, buildScheduledWorkflow({ runAt: Date.now() - 60_000 } as any));
      const row = await (await storage.getStore('schedules'))!.getSchedule('wf_rolling-wf');
      expect(row?.status).toBe('completed');
      await mastra.shutdown();
    });

    it('stores a declarative endAt and switches cron to one-off by clearing cron', async () => {
      const storage = new MockStore();
      const endAt = Date.now() + 7 * 24 * 60 * 60_000;
      const first = await boot(storage, buildScheduledWorkflow({ cron: '*/5 * * * *', endAt } as any));
      const schedulesStore = (await storage.getStore('schedules'))!;
      expect(await schedulesStore.getSchedule('wf_rolling-wf')).toMatchObject({ endAt, status: 'active' });
      await first.shutdown();

      const runAt = Date.now() + 60 * 60_000;
      const second = await boot(storage, buildScheduledWorkflow({ runAt } as any));
      const row = await schedulesStore.getSchedule('wf_rolling-wf');
      expect(row).toMatchObject({ cron: '', runAt, nextFireAt: runAt, status: 'active' });
      expect(row?.endAt).toBeUndefined();
      await second.shutdown();
    });

    it('stamps the step-graph definition hash on create and rewrites it when the graph changes (#19169)', async () => {
      const storage = new MockStore();

      const buildWithSteps = (stepIds: string[]) => {
        const wf = createEventedWorkflow({
          id: 'rolling-wf',
          inputSchema: z.object({}),
          outputSchema: z.object({}),
          schedule: { cron: '*/5 * * * *' } as any,
        });
        for (const id of stepIds) {
          wf.then(
            createStep({
              id,
              inputSchema: z.object({}),
              outputSchema: z.object({}),
              execute: async () => ({}),
            }) as any,
          );
        }
        wf.commit();
        return wf;
      };

      const firstWf = buildWithSteps(['step-a']);
      const first = await boot(storage, firstWf);
      const schedulesStore = (await storage.getStore('schedules'))!;
      const initial = await schedulesStore.getSchedule('wf_rolling-wf');
      const initialHash = (initial!.target as any).definitionHash;
      expect(initialHash).toMatch(/^[0-9a-f]{16}$/);
      expect(initialHash).toBe(computeScheduleDefinitionHash(firstWf.serializedStepGraph));
      await first.shutdown();

      // Same schedule config, different step graph (a gate step added in
      // front) — reconcile must rewrite the stored hash on redeploy.
      const second = await boot(storage, buildWithSteps(['gate', 'step-a']));
      const updated = await schedulesStore.getSchedule('wf_rolling-wf');
      const updatedHash = (updated!.target as any).definitionHash;
      expect(updatedHash).toMatch(/^[0-9a-f]{16}$/);
      expect(updatedHash).not.toBe(initialHash);
      await second.shutdown();
    });

    it('refuses to claim a due fire when the row hash does not match the local build (#19169)', async () => {
      const storage = new MockStore();
      const mastra = await boot(storage, buildScheduledWorkflow({ cron: '*/5 * * * *' }));
      const schedulesStore = (await storage.getStore('schedules'))!;
      const row = (await schedulesStore.getSchedule('wf_rolling-wf'))!;
      const localHash = (row.target as any).definitionHash as string;
      expect(localHash).toMatch(/^[0-9a-f]{16}$/);

      // Simulate a *newer* deploy having rewritten the row hash while this
      // (now stale) instance keeps ticking: the row carries a hash that no
      // longer matches this instance's local step graph.
      const due = Date.now() - 5_000;
      await schedulesStore.updateSchedule('wf_rolling-wf', {
        target: { ...(row.target as any), definitionHash: 'ffffffffffffffff' },
        nextFireAt: due,
      });

      await mastra.scheduler!.tick();

      // Fire left unclaimed for an instance running the current build.
      let after = (await schedulesStore.getSchedule('wf_rolling-wf'))!;
      expect(after.nextFireAt).toBe(due);
      expect(after.lastRunId).toBeUndefined();

      // Restore the matching hash (what reconcile does on the current
      // build) — the same instance now claims the fire.
      await schedulesStore.updateSchedule('wf_rolling-wf', {
        target: { ...(after.target as any), definitionHash: localHash },
      });
      await mastra.scheduler!.tick();

      after = (await schedulesStore.getSchedule('wf_rolling-wf'))!;
      expect(after.nextFireAt).toBeGreaterThan(due);
      expect(after.lastRunId).toBe(`sched_wf_rolling-wf_${due}`);

      await mastra.shutdown();
    });

    it('a stale consumer refuses a fire published by a scheduler running the current build (#19169)', async () => {
      // End-to-end split topology, which is the shape the issue was reported
      // in: the scheduler process cannot pin the fire locally, so it lands on
      // the shared topic where a not-yet-cycled instance from the previous
      // deploy can pick it up. This asserts the two halves actually agree —
      // the hash reconcile writes is the hash the consumer compares against.
      const buildWithSteps = (stepIds: string[]) => {
        const wf = createEventedWorkflow({
          id: 'rolling-wf',
          inputSchema: z.object({}),
          outputSchema: z.object({}),
          schedule: { cron: '*/5 * * * *' } as any,
        });
        for (const id of stepIds) {
          wf.then(
            createStep({
              id,
              inputSchema: z.object({}),
              outputSchema: z.object({}),
              execute: async () => ({}),
            }) as any,
          );
        }
        wf.commit();
        return wf;
      };

      const storage = new MockStore();
      // Current build reconciles the row, stamping its graph hash.
      const current = await boot(storage, buildWithSteps(['gate', 'side-effect']));
      const schedulesStore = (await storage.getStore('schedules'))!;
      const rowHash = (await schedulesStore.getSchedule('wf_rolling-wf'))!.target as any;

      // The straggler: same workflow id, older graph with no gate step.
      const stale = new Mastra({
        logger: false,
        ...withoutNotificationDispatch,
        storage: new MockStore(),
        workflows: { wf: buildWithSteps(['side-effect']) } as any,
      });

      const runId = 'sched_wf_rolling-wf_1700000000000';
      const started: unknown[] = [];
      void stale.pubsub.subscribe(`workflow.events.v2.${runId}`, async event => {
        if ((event.data as any)?.type === 'workflow-start') started.push(event);
      });

      await stale.handleWorkflowEvent({
        type: 'workflow.start',
        runId,
        data: {
          workflowId: 'rolling-wf',
          runId,
          executionPath: [0],
          stepResults: {},
          prevResult: { status: 'success', output: {} },
          activeSteps: {},
          requestContext: {},
          scheduleDefinitionHash: rowHash.definitionHash,
        },
      } as any);

      // The stale graph would have run `side-effect` without the gate the
      // current build added — exactly the reported failure.
      expect(started).toHaveLength(0);

      await stale.shutdown();
      await current.shutdown();
    });
  });

  describe('multi-schedule (array form)', () => {
    const buildMultiScheduledWorkflow = (
      schedules: Array<{ id: string; cron: string; inputData?: Record<string, unknown> }>,
    ) => {
      const wf = createEventedWorkflow({
        id: 'multi-wf',
        inputSchema: z.object({}),
        outputSchema: z.object({}),
        schedule: schedules as any,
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
    };

    const boot = async (
      storage: InstanceType<typeof MockStore>,
      wf: ReturnType<typeof buildMultiScheduledWorkflow>,
    ) => {
      const mastra = new Mastra({
        logger: false,
        ...withoutNotificationDispatch,
        storage,
        workflows: { wf } as any,
      });
      await mastra.startWorkers();
      await waitForScheduler(mastra);
      return mastra;
    };

    it('registers one storage row per array entry, keyed by `wf_<workflowId>__<scheduleId>`', async () => {
      const storage = new MockStore();
      const mastra = await boot(
        storage,
        buildMultiScheduledWorkflow([
          { id: 'morning', cron: '0 9 * * *', inputData: { window: 'morning' } },
          { id: 'evening', cron: '0 18 * * *', inputData: { window: 'evening' } },
        ]),
      );

      const schedulesStore = (await storage.getStore('schedules'))!;
      const rows = await schedulesStore.listSchedules();
      const ids = rows.map(r => r.id).sort();
      expect(ids).toEqual(['wf_multi-wf__evening', 'wf_multi-wf__morning']);

      const morning = rows.find(r => r.id === 'wf_multi-wf__morning')!;
      expect(morning.cron).toBe('0 9 * * *');
      expect((morning.target as any).inputData).toEqual({ window: 'morning' });

      await mastra.shutdown();
    });

    it('deletes orphan rows when an array entry is removed across redeploys', async () => {
      const storage = new MockStore();
      const first = await boot(
        storage,
        buildMultiScheduledWorkflow([
          { id: 'a', cron: '0 9 * * *' },
          { id: 'b', cron: '0 18 * * *' },
        ]),
      );
      const schedulesStore = (await storage.getStore('schedules'))!;
      expect((await schedulesStore.listSchedules()).map(r => r.id).sort()).toEqual([
        'wf_multi-wf__a',
        'wf_multi-wf__b',
      ]);
      await first.shutdown();

      // Redeploy with `b` removed. The orphan row should be deleted.
      const second = await boot(storage, buildMultiScheduledWorkflow([{ id: 'a', cron: '0 9 * * *' }]));
      const remaining = (await schedulesStore.listSchedules()).map(r => r.id);
      expect(remaining).toEqual(['wf_multi-wf__a']);
      await second.shutdown();
    });

    it('migrates from single-form to array-form by deleting the legacy `wf_<id>` row', async () => {
      const storage = new MockStore();
      // Boot 1: single-form schedule produces `wf_multi-wf` row.
      const wfSingle = createEventedWorkflow({
        id: 'multi-wf',
        inputSchema: z.object({}),
        outputSchema: z.object({}),
        schedule: { cron: '0 9 * * *' },
      });
      wfSingle
        .then(
          createStep({
            id: 'noop',
            inputSchema: z.object({}),
            outputSchema: z.object({}),
            execute: async () => ({}),
          }) as any,
        )
        .commit();
      const first = new Mastra({
        logger: false,
        ...withoutNotificationDispatch,
        storage,
        workflows: { wfSingle } as any,
      });
      await first.startWorkers();
      await waitForScheduler(first);
      const schedulesStore = (await storage.getStore('schedules'))!;
      expect((await schedulesStore.listSchedules()).map(r => r.id)).toEqual(['wf_multi-wf']);
      await first.shutdown();

      // Boot 2: same workflow id but now array-form. The legacy row is owned
      // by this workflow and not in the new declared set, so it gets deleted.
      const second = await boot(
        storage,
        buildMultiScheduledWorkflow([
          { id: 'morning', cron: '0 9 * * *' },
          { id: 'evening', cron: '0 18 * * *' },
        ]),
      );
      const ids = (await schedulesStore.listSchedules()).map(r => r.id).sort();
      expect(ids).toEqual(['wf_multi-wf__evening', 'wf_multi-wf__morning']);
      await second.shutdown();
    });

    it('deletes declarative `wf_`-prefixed rows for workflows no longer registered in code', async () => {
      const storage = new MockStore();
      const mastra = await boot(storage, buildMultiScheduledWorkflow([{ id: 'a', cron: '0 9 * * *' }]));
      const schedulesStore = (await storage.getStore('schedules'))!;

      // Simulate a previous deploy that declared a schedule for a workflow
      // that has since been removed from code entirely.
      await schedulesStore.createSchedule({
        id: 'wf_removed-wf__job',
        target: { type: 'workflow', workflowId: 'removed-wf' },
        cron: '0 0 * * *',
        status: 'active',
        nextFireAt: Date.now() + 60_000,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      await mastra.shutdown();

      // Reboot without `removed-wf`. Its declarative row must be cleaned up
      // so the scheduler doesn't keep firing events the processor can't
      // resolve (which would otherwise cause infinite event redelivery).
      const second = await boot(storage, buildMultiScheduledWorkflow([{ id: 'a', cron: '0 9 * * *' }]));
      const ids = (await schedulesStore.listSchedules()).map(r => r.id).sort();
      expect(ids).not.toContain('wf_removed-wf__job');
      expect(ids).toEqual(['wf_multi-wf__a']);
      await second.shutdown();
    });

    it('keeps colliding legacy owners separate with injective row ids', async () => {
      const storage = new MockStore();
      const makeWorkflow = (id: string, schedule: unknown) => {
        const workflow = createEventedWorkflow({
          id,
          inputSchema: z.object({}),
          outputSchema: z.object({}),
          schedule: schedule as any,
        });
        workflow
          .then(
            createStep({
              id: 'noop',
              inputSchema: z.object({}),
              outputSchema: z.object({}),
              execute: async () => ({}),
            }) as any,
          )
          .commit();
        return workflow;
      };
      const single = makeWorkflow('foo__bar', { cron: '0 9 * * *' });
      const array = makeWorkflow('foo', [{ id: 'bar', cron: '0 18 * * *' }]);
      const mastra = new Mastra({
        logger: false,
        ...withoutNotificationDispatch,
        storage,
        workflows: { single, array } as any,
      });

      await mastra.startWorkers();
      await waitForScheduler(mastra);

      const schedulesStore = (await storage.getStore('schedules'))!;
      const rows = await schedulesStore.listSchedules();
      expect(rows.map(row => row.id).sort()).toEqual(['wf_foo%5F%5Fbar', 'wf_foo__bar']);
      expect(rows.find(row => row.id === 'wf_foo%5F%5Fbar')?.target).toMatchObject({ workflowId: 'foo__bar' });
      expect(rows.find(row => row.id === 'wf_foo__bar')?.target).toMatchObject({ workflowId: 'foo' });
      await mastra.shutdown();
    });

    it('keeps a matching legacy row id and its paused status across redeploy', async () => {
      const storage = new MockStore();
      const schedulesStore = (await storage.getStore('schedules'))!;
      const now = Date.now();
      await schedulesStore.createSchedule({
        id: 'wf_legacy_under',
        target: { type: 'workflow', workflowId: 'legacy_under' },
        cron: '0 9 * * *',
        status: 'paused',
        nextFireAt: now + 60_000,
        createdAt: now,
        updatedAt: now,
      });
      const workflow = createEventedWorkflow({
        id: 'legacy_under',
        inputSchema: z.object({}),
        outputSchema: z.object({}),
        schedule: { cron: '0 9 * * *' },
      });
      workflow
        .then(
          createStep({
            id: 'noop',
            inputSchema: z.object({}),
            outputSchema: z.object({}),
            execute: async () => ({}),
          }) as any,
        )
        .commit();
      const mastra = new Mastra({
        logger: false,
        ...withoutNotificationDispatch,
        storage,
        workflows: { workflow } as any,
      });

      await mastra.startWorkers();
      await waitForScheduler(mastra);

      expect((await schedulesStore.listSchedules()).map(row => row.id)).toEqual(['wf_legacy_under']);
      expect((await schedulesStore.getSchedule('wf_legacy_under'))?.status).toBe('paused');
      await mastra.shutdown();
    });

    it('does not delete user-created (non-`wf_`-prefixed) schedule rows', async () => {
      const storage = new MockStore();
      const mastra = await boot(storage, buildMultiScheduledWorkflow([{ id: 'a', cron: '0 9 * * *' }]));
      const schedulesStore = (await storage.getStore('schedules'))!;

      // A schedule created via the schedules API (not via declarative config)
      // does not use the `wf_` prefix and must be left alone on reboot even
      // when its target workflow isn't currently registered.
      await schedulesStore.createSchedule({
        id: 'user-created-schedule',
        target: { type: 'workflow', workflowId: 'unrelated' },
        cron: '0 0 * * *',
        status: 'active',
        nextFireAt: Date.now() + 60_000,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      await mastra.shutdown();

      const second = await boot(storage, buildMultiScheduledWorkflow([{ id: 'a', cron: '0 9 * * *' }]));
      const ids = (await schedulesStore.listSchedules()).map(r => r.id).sort();
      expect(ids).toContain('user-created-schedule');
      await second.shutdown();
    });
  });

  describe('ghost-workflow cleanup (end-to-end)', () => {
    it('deletes a due schedule after N ticks when its target workflow is not registered', async () => {
      const storage = new MockStore();

      // Boot Mastra with scheduler enabled (no workflows). Declarative
      // reconciliation runs on boot and won't touch schedules we insert
      // afterwards — this exercises the tick-based ghost-workflow cleanup
      // wired end-to-end through SchedulerWorker → isWorkflowRegistered
      // → mastra.getWorkflowById.
      const mastra = new Mastra({
        logger: false,
        ...withoutNotificationDispatch,
        storage,
        scheduler: { enabled: true, tickIntervalMs: 600_000, missesBeforeDelete: 2 },
      });
      await mastra.startWorkers();
      await waitForScheduler(mastra);

      // Insert a ghost schedule AFTER boot so declarative reconciliation
      // doesn't clean it up — only the tick loop's existence check can.
      const schedulesStore = (await storage.getStore('schedules'))!;
      const past = Date.now() - 5_000;
      await schedulesStore.createSchedule({
        id: 'ghost-sched',
        target: { type: 'workflow', workflowId: 'does-not-exist' },
        cron: '0 0 1 1 *',
        status: 'active',
        nextFireAt: past,
        createdAt: past,
        updatedAt: past,
      });

      // Tick 1: schedule is due, workflow missing → miss count = 1.
      await mastra.scheduler!.tick();
      const afterTick1 = await schedulesStore.getSchedule('ghost-sched');
      expect(afterTick1).not.toBeNull(); // Still alive — within grace window.

      // Tick 2: miss count reaches limit (2) → schedule deleted.
      await mastra.scheduler!.tick();
      const afterTick2 = await schedulesStore.getSchedule('ghost-sched');
      expect(afterTick2).toBeNull();

      await mastra.shutdown();
    });

    it('does not delete a ghost schedule that is not yet due', async () => {
      const storage = new MockStore();

      const mastra = new Mastra({
        logger: false,
        ...withoutNotificationDispatch,
        storage,
        scheduler: { enabled: true, tickIntervalMs: 600_000, missesBeforeDelete: 1 },
      });
      await mastra.startWorkers();
      await waitForScheduler(mastra);

      // Insert a ghost schedule with nextFireAt far in the future.
      // The tick loop should never pick it up (not due) so the miss
      // counter never fires.
      const schedulesStore = (await storage.getStore('schedules'))!;
      const future = Date.now() + 3_600_000;
      await schedulesStore.createSchedule({
        id: 'future-ghost',
        target: { type: 'workflow', workflowId: 'does-not-exist' },
        cron: '0 0 1 1 *',
        status: 'active',
        nextFireAt: future,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });

      // Multiple ticks — schedule is never due, so it stays untouched.
      await mastra.scheduler!.tick();
      await mastra.scheduler!.tick();
      await mastra.scheduler!.tick();

      const afterTicks = await schedulesStore.getSchedule('future-ghost');
      expect(afterTicks).not.toBeNull();

      await mastra.shutdown();
    });
  });

  describe('stored-agent readiness (end-to-end)', () => {
    function makeEditor(getById: (id: string) => Promise<unknown>) {
      return {
        registerWithMastra: () => {},
        agent: { getById },
      } as unknown as NonNullable<ConstructorParameters<typeof Mastra>[0]>['editor'];
    }

    async function bootWithEditor(
      storage: InstanceType<typeof MockStore>,
      getById: (id: string) => Promise<unknown>,
      missesBeforeDelete: number,
    ): Promise<Mastra> {
      const mastra = new Mastra({
        logger: false,
        ...withoutNotificationDispatch,
        storage,
        scheduler: { enabled: true, tickIntervalMs: 600_000, missesBeforeDelete },
        editor: makeEditor(getById),
      });
      await mastra.startWorkers();
      await waitForScheduler(mastra);
      return mastra;
    }

    async function insertDueAgentSchedule(
      storage: InstanceType<typeof MockStore>,
      id: string,
      agentId: string,
    ): Promise<number> {
      const schedulesStore = (await storage.getStore('schedules'))!;
      const past = Date.now() - 5_000;
      await schedulesStore.createSchedule({
        id,
        target: { type: 'agent', agentId, prompt: 'check in' },
        cron: '0 0 1 1 *',
        status: 'active',
        nextFireAt: past,
        createdAt: past,
        updatedAt: past,
      });
      return past;
    }

    it('does not delete a schedule for a stored agent that only the editor can resolve', async () => {
      const storage = new MockStore();
      // Simulates a cold start: the agent is NOT in the Mastra registry, only
      // resolvable through the editor (stored agents hydrate lazily).
      const editorGetById = vi.fn(async (id: string) =>
        id === 'stored-a1' ? { generate: vi.fn().mockResolvedValue({ runId: 'run-1' }) } : null,
      );
      const mastra = await bootWithEditor(storage, editorGetById, 2);
      const past = await insertDueAgentSchedule(storage, 'stored-agent-sched', 'stored-a1');
      const schedulesStore = (await storage.getStore('schedules'))!;

      // More ticks than missesBeforeDelete — before the fix the registry-only
      // predicate deleted the row here without ever publishing a fire.
      await mastra.scheduler!.tick();
      await mastra.scheduler!.tick();
      await mastra.scheduler!.tick();
      await flushAsyncInit();

      const row = await schedulesStore.getSchedule('stored-agent-sched');
      expect(row).not.toBeNull();
      expect(row!.nextFireAt).toBeGreaterThan(past); // the fire was claimed & published
      expect(editorGetById).toHaveBeenCalledWith('stored-a1', undefined);

      await mastra.shutdown();
    });

    it('does not burn grace misses when the editor lookup fails transiently', async () => {
      const storage = new MockStore();
      const editorGetById = vi.fn(async () => {
        throw new Error('storage down');
      });
      const mastra = await bootWithEditor(storage, editorGetById, 1);
      await insertDueAgentSchedule(storage, 'flaky-editor-sched', 'stored-a1');
      const schedulesStore = (await storage.getStore('schedules'))!;

      // missesBeforeDelete is 1, so a single counted miss would delete the
      // row. A throwing editor must not count as a miss.
      await mastra.scheduler!.tick();
      await mastra.scheduler!.tick();
      await flushAsyncInit();

      expect(await schedulesStore.getSchedule('flaky-editor-sched')).not.toBeNull();

      await mastra.shutdown();
    });

    it('still deletes a schedule when the editor confirms the agent is gone', async () => {
      const storage = new MockStore();
      const editorGetById = vi.fn(async () => null);
      const mastra = await bootWithEditor(storage, editorGetById, 2);
      await insertDueAgentSchedule(storage, 'gone-agent-sched', 'deleted-a1');
      const schedulesStore = (await storage.getStore('schedules'))!;

      await mastra.scheduler!.tick();
      expect(await schedulesStore.getSchedule('gone-agent-sched')).not.toBeNull();
      await mastra.scheduler!.tick();
      expect(await schedulesStore.getSchedule('gone-agent-sched')).toBeNull();

      await mastra.shutdown();
    });
  });

  describe('storage init ordering (#17905)', () => {
    /**
     * Models a SQL store whose tables only exist after init(): writing a
     * workflow snapshot before init() has run throws "no such table", exactly
     * like libSQL/SQLite. The default notification dispatcher is a scheduled
     * workflow whose warm-up tick persists a snapshot at startup, so if
     * startWorkers() doesn't await storage.init() first, that write races
     * table creation and fails.
     */
    class InitOrderProbeStore extends MockStore {
      initialized = false;
      // True if persistWorkflowSnapshot was ever called before init() finished
      // — i.e. the warm-up snapshot write raced table creation.
      sawWriteBeforeInit = false;

      constructor() {
        super();
        // Undo InMemoryStore's "already initialized" shortcut so init() must
        // actually run before the snapshot "table" is considered to exist.
        this.hasInitialized = null as unknown as Promise<boolean>;
        this.shouldCacheInit = true;

        const workflows = this.stores.workflows;
        const realPersist = workflows.persistWorkflowSnapshot.bind(workflows);
        workflows.persistWorkflowSnapshot = async (args: Parameters<typeof realPersist>[0]) => {
          if (!this.initialized) {
            // Record the race and reproduce the libSQL/SQLite symptom.
            this.sawWriteBeforeInit = true;
            throw new Error('no such table: mastra_workflow_snapshot');
          }
          return realPersist(args);
        };
      }

      async init(): Promise<void> {
        await super.init();
        this.initialized = true;
      }
    }

    it('awaits storage.init() before workers start so the scheduler warm-up tick cannot race table creation', async () => {
      const storage = new InitOrderProbeStore();

      // No `notifications.dispatch.enabled: false` — we WANT the default
      // notification dispatcher (a scheduled workflow) registered so the
      // scheduler runs and its warm-up tick persists a snapshot at startup.
      const mastra = new Mastra({ logger: false, storage });

      await mastra.startWorkers();

      // The fix guarantees storage.init() ran before any worker started.
      expect(storage.initialized).toBe(true);

      // Force a scheduler tick and let the fire-and-forget event handling
      // settle, so any snapshot write the dispatcher triggers has run.
      await mastra.scheduler?.tick();
      await flushAsyncInit();

      // Before the fix, the warm-up snapshot write happens while init() is
      // still in flight → "no such table". After the fix, init() is awaited
      // first, so no write ever lands on an uninitialized store.
      expect(storage.sawWriteBeforeInit).toBe(false);

      await mastra.shutdown();
    });
  });

  describe('explicit scheduler opt-out (#20550)', () => {
    // Default notification dispatch on purpose: it is the configuration most
    // apps run, and it drove a second boot-time read of the same store.
    it('does not touch the schedules store on boot when scheduler.enabled is false', async () => {
      const storage = new MockStore();
      const schedulesStore = (await storage.getStore('schedules'))!;
      const calls = recordStoreCalls(schedulesStore);

      const mastra = new Mastra({
        logger: false,
        storage,
        scheduler: { enabled: false },
      });

      await mastra.startWorkers();
      await flushAsyncInit();

      expect(calls).toEqual([]);
      expect(mastra.scheduler).toBeUndefined();

      await mastra.shutdown();
    });

    it('does not touch the schedules store on boot when workers are disabled', async () => {
      const storage = new MockStore();
      const schedulesStore = (await storage.getStore('schedules'))!;
      const calls = recordStoreCalls(schedulesStore);

      const mastra = new Mastra({
        logger: false,
        storage,
        workers: false,
      });

      await mastra.startWorkers();
      await flushAsyncInit();

      expect(calls).toEqual([]);
      expect(mastra.scheduler).toBeUndefined();

      await mastra.shutdown();
    });

    it('still detects existing agent schedules when the scheduler is not explicitly disabled', async () => {
      const storage = new MockStore();
      const schedulesStore = (await storage.getStore('schedules'))!;
      const listSchedules = vi.spyOn(schedulesStore, 'listSchedules');
      // Simulate a row persisted by another process before worker boot.
      const future = Date.now() + 3_600_000;
      await schedulesStore.createSchedule({
        id: 'cold-boot-agent-sched',
        target: { type: 'agent', agentId: 'a1', prompt: 'check in' },
        cron: '0 0 1 1 *',
        status: 'active',
        nextFireAt: future,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        ownerType: 'agent',
        ownerId: 'a1',
      });

      const mastra = new Mastra({
        logger: false,
        ...withoutNotificationDispatch,
        storage,
        scheduler: { tickIntervalMs: 600_000 },
      });

      await mastra.startWorkers();
      await waitForScheduler(mastra);

      expect(listSchedules).toHaveBeenCalled();
      expect(mastra.scheduler).toBeDefined();

      await mastra.shutdown();
    });

    it('detects an imperative workflow schedule persisted by a previous process', async () => {
      const storage = new MockStore();
      const schedulesStore = (await storage.getStore('schedules'))!;
      // `schedules.create({ workflowId })` rows carry no `ownerType`, so a probe
      // filtered on `ownerType: 'agent'` would miss them and the schedule would
      // never fire after a restart.
      const future = Date.now() + 3_600_000;
      // `schedule_` is the imperative id prefix; `wf_` is reserved for
      // declarative rows, which init() would treat as an orphan and delete.
      await schedulesStore.createSchedule({
        id: 'schedule_cold-boot-workflow-sched',
        target: { type: 'workflow', workflowId: 'some-wf' },
        cron: '0 0 1 1 *',
        status: 'active',
        nextFireAt: future,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });

      const mastra = new Mastra({
        logger: false,
        ...withoutNotificationDispatch,
        storage,
        scheduler: { tickIntervalMs: 600_000 },
      });

      await mastra.startWorkers();
      await waitForScheduler(mastra);
      expect(mastra.scheduler).toBeDefined();
      expect(await schedulesStore.getSchedule('schedule_cold-boot-workflow-sched')).toBeTruthy();

      await mastra.shutdown();
    });

    it('ignores a leftover dispatcher row when notification dispatch is disabled', async () => {
      const storage = new MockStore();
      const schedulesStore = (await storage.getStore('schedules'))!;
      await schedulesStore.createSchedule({
        id: NOTIFICATION_DISPATCH_SCHEDULE_ROW_ID,
        target: { type: 'workflow', workflowId: 'notification-dispatch' },
        cron: '*/1 * * * *',
        status: 'active',
        nextFireAt: Date.now() + 60_000,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });

      const mastra = new Mastra({
        logger: false,
        ...withoutNotificationDispatch,
        storage,
      });

      await mastra.startWorkers();
      await flushAsyncInit();
      expect(mastra.scheduler).toBeUndefined();

      await mastra.shutdown();
    });
  });
});
