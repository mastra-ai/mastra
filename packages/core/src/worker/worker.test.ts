import { describe, it, expect, vi, beforeEach } from 'vitest';
import { currentDeliveryOwnership } from '../events/delivery-ownership';
import type { DeliveryOwnership } from '../events/delivery-ownership';
import { MastraWorker } from './worker';
import type { WorkerDeps } from './worker';
import { BackgroundTaskWorker } from './workers/background-task-worker';
import { OrchestrationWorker } from './workers/orchestration-worker';
import { SchedulerWorker } from './workers/scheduler-worker';

// Minimal mock for PubSub
function createMockPubSub() {
  return {
    publish: vi.fn().mockResolvedValue(undefined),
    subscribe: vi.fn().mockResolvedValue(undefined),
    unsubscribe: vi.fn().mockResolvedValue(undefined),
    flush: vi.fn().mockResolvedValue(undefined),
    getHistory: vi.fn().mockResolvedValue([]),
    subscribeWithReplay: vi.fn().mockResolvedValue(undefined),
    subscribeFromOffset: vi.fn().mockResolvedValue(undefined),
  };
}

// Minimal mock for storage
function createMockStorage() {
  return {
    id: 'test-storage',
    stores: {},
    disableInit: false,
    getStore: vi.fn().mockResolvedValue(undefined),
    init: vi.fn().mockResolvedValue(undefined),
  };
}

// Minimal mock for logger
function createMockLogger() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    trackException: vi.fn(),
    getTransports: vi.fn().mockReturnValue(new Map()),
    listLogs: vi.fn().mockResolvedValue({ logs: [], total: 0, page: 0, perPage: 10, hasMore: false }),
    listLogsByRunId: vi.fn().mockResolvedValue({ logs: [], total: 0, page: 0, perPage: 10, hasMore: false }),
  };
}

function createMockDeps(): WorkerDeps & { _pubsub: any; _storage: any; _logger: any } {
  const pubsub = createMockPubSub();
  const storage = createMockStorage();
  const logger = createMockLogger();
  return {
    pubsub: pubsub as any,
    storage: storage as any,
    logger: logger as any,
    _pubsub: pubsub,
    _storage: storage,
    _logger: logger,
  };
}

describe('MastraWorker (abstract)', () => {
  it('defines the expected interface', () => {
    // MastraWorker is abstract — verify it has the expected shape
    const worker = new OrchestrationWorker();
    expect(worker).toBeInstanceOf(MastraWorker);
    expect(worker.name).toBe('orchestration');
    expect(typeof worker.start).toBe('function');
    expect(typeof worker.stop).toBe('function');
    expect(typeof worker.__registerMastra).toBe('function');
  });
});

describe('OrchestrationWorker', () => {
  let worker: OrchestrationWorker;
  let deps: ReturnType<typeof createMockDeps>;

  beforeEach(() => {
    deps = createMockDeps();
  });

  const mastraStub = () =>
    ({
      getWorkflow: vi.fn(),
      getLogger: vi.fn().mockReturnValue(deps._logger),
      __registerWorkflowEventConsumer: vi.fn(),
      __delegateWorkflowEvent: vi.fn(),
    }) as any;

  it('requires Mastra for in-process mode', async () => {
    worker = new OrchestrationWorker();
    await expect(worker.init(deps)).rejects.toThrow('requires Mastra');
  });

  it('subscribes to PubSub in pull mode', async () => {
    worker = new OrchestrationWorker();
    const mastra = mastraStub();
    deps.mastra = mastra;
    await worker.init(deps);
    await worker.start();

    expect(worker.isRunning).toBe(true);
    expect(deps._pubsub.subscribe).toHaveBeenCalledWith('workflows', expect.any(Function), {
      group: 'mastra-orchestration',
    });
  });

  it('subscribes once when start() is called concurrently (#29085)', async () => {
    let releaseSubscribe!: () => void;
    deps._pubsub.subscribe.mockImplementationOnce(() => new Promise<void>(r => (releaseSubscribe = r)));
    const mastra = mastraStub();
    deps.mastra = mastra;
    worker = new OrchestrationWorker();
    await worker.init(deps);

    const first = worker.start();
    const second = worker.start();
    await vi.waitFor(() => expect(releaseSubscribe).toBeDefined());
    releaseSubscribe();
    await Promise.all([first, second]);

    expect(deps._pubsub.subscribe).toHaveBeenCalledTimes(1);
    expect(mastra.__registerWorkflowEventConsumer).toHaveBeenCalledTimes(1);
    expect(worker.isRunning).toBe(true);
  });

  it('can start again after a failed start', async () => {
    deps._pubsub.subscribe.mockRejectedValueOnce(new Error('broker down'));
    deps.mastra = mastraStub();
    worker = new OrchestrationWorker();
    await worker.init(deps);

    await expect(worker.start()).rejects.toThrow('broker down');
    expect(worker.isRunning).toBe(false);

    await worker.start();
    expect(worker.isRunning).toBe(true);
    expect(deps._pubsub.subscribe).toHaveBeenCalledTimes(2);
  });

  it('stop() during an in-flight start() leaves the worker stopped', async () => {
    let releaseSubscribe!: () => void;
    deps._pubsub.subscribe.mockImplementationOnce(() => new Promise<void>(r => (releaseSubscribe = r)));
    deps.mastra = mastraStub();
    worker = new OrchestrationWorker();
    await worker.init(deps);

    const starting = worker.start();
    await vi.waitFor(() => expect(releaseSubscribe).toBeDefined());
    const stopping = worker.stop();
    releaseSubscribe();
    await Promise.all([starting, stopping]);

    expect(worker.isRunning).toBe(false);
    expect(deps._pubsub.unsubscribe).toHaveBeenCalled();
  });

  it('a failed stop() keeps the worker running so a retry removes the subscription', async () => {
    const subscribers = new Set<unknown>();
    deps._pubsub.subscribe.mockImplementation(async (_topic: string, cb: unknown) => {
      subscribers.add(cb);
    });
    deps._pubsub.unsubscribe.mockImplementation(async (_topic: string, cb: unknown) => {
      subscribers.delete(cb);
    });
    deps._pubsub.unsubscribe.mockRejectedValueOnce(new Error('injected early'));
    const consumers = new Set<unknown>();
    const mastra = mastraStub();
    mastra.__registerWorkflowEventConsumer.mockImplementation((consumer: unknown) => {
      consumers.add(consumer);
      return () => consumers.delete(consumer);
    });
    deps.mastra = mastra;
    worker = new OrchestrationWorker();
    await worker.init(deps);
    await worker.start();

    await expect(worker.stop()).rejects.toThrow('injected early');
    expect(worker.isRunning).toBe(true);
    expect(subscribers.size).toBe(1);
    // The delegated-event consumer stays registered alongside the live subscription.
    expect(consumers.size).toBe(1);

    await worker.stop();
    expect(worker.isRunning).toBe(false);
    expect(subscribers.size).toBe(0);
    expect(consumers.size).toBe(0);

    await worker.start();
    await worker.stop();
    expect(subscribers.size).toBe(0);
  });

  it('Mastra.stopWorkers() during an explicit in-flight start leaves nothing subscribed', async () => {
    const { Mastra } = await import('../mastra');
    let releaseSubscribe!: () => void;
    const subscribers = new Set<unknown>();
    const pubsub = {
      supportedModes: ['pull'],
      publish: vi.fn().mockResolvedValue(undefined),
      subscribe: vi.fn(async (_topic: string, cb: unknown) => {
        await new Promise<void>(r => (releaseSubscribe = r));
        subscribers.add(cb);
      }),
      unsubscribe: vi.fn(async (_topic: string, cb: unknown) => {
        subscribers.delete(cb);
      }),
      flush: vi.fn().mockResolvedValue(undefined),
    };
    worker = new OrchestrationWorker();
    const mastra = new Mastra({ logger: false, pubsub: pubsub as any, workers: [worker] });

    const starting = mastra.startWorkers('orchestration');
    await vi.waitFor(() => expect(releaseSubscribe).toBeDefined());
    const stopping = mastra.stopWorkers();
    releaseSubscribe();
    await Promise.allSettled([starting, stopping]);

    expect(worker.isRunning).toBe(false);
    expect(subscribers.size).toBe(0);
  });

  it('does not report local workflow execution while start() is still subscribing', async () => {
    const { Mastra } = await import('../mastra');
    let releaseSubscribe!: () => void;
    const pubsub = {
      supportedModes: ['pull'],
      publish: vi.fn().mockResolvedValue(undefined),
      subscribe: vi.fn(async () => {
        await new Promise<void>(r => (releaseSubscribe = r));
      }),
      unsubscribe: vi.fn().mockResolvedValue(undefined),
      flush: vi.fn().mockResolvedValue(undefined),
    };
    worker = new OrchestrationWorker();
    const mastra = new Mastra({ logger: false, pubsub: pubsub as any, workers: [worker] });

    const starting = mastra.startWorkers('orchestration');
    await vi.waitFor(() => expect(releaseSubscribe).toBeDefined());
    expect(worker.isRunning).toBe(true);
    expect(mastra.__hasLocalWorkflowExecution()).toBe(false);

    releaseSubscribe();
    await starting;
    expect(mastra.__hasLocalWorkflowExecution()).toBe(true);
    await mastra.stopWorkers();
  });

  it('a second Mastra.startWorkers() waits for the in-flight start and sees its failure', async () => {
    const { Mastra } = await import('../mastra');
    let failSubscribe!: (e: Error) => void;
    const pubsub = {
      supportedModes: ['pull'],
      publish: vi.fn().mockResolvedValue(undefined),
      subscribe: vi.fn(() => new Promise<void>((_, reject) => (failSubscribe = reject))),
      unsubscribe: vi.fn().mockResolvedValue(undefined),
      flush: vi.fn().mockResolvedValue(undefined),
    };
    worker = new OrchestrationWorker();
    const mastra = new Mastra({ logger: false, pubsub: pubsub as any, workers: [worker] });

    const first = mastra.startWorkers('orchestration');
    await vi.waitFor(() => expect(failSubscribe).toBeDefined());
    const second = mastra.startWorkers('orchestration');
    let secondSettled = false;
    void second.then(
      () => (secondSettled = true),
      () => (secondSettled = true),
    );
    await new Promise(r => setTimeout(r, 10));
    expect(secondSettled).toBe(false);

    failSubscribe(new Error('broker down'));
    await expect(first).rejects.toThrow('broker down');
    await expect(second).rejects.toThrow('broker down');
    expect(pubsub.subscribe).toHaveBeenCalledTimes(1);
  });

  it('renews the delivery lease while a long event is handled, then acks', async () => {
    vi.useFakeTimers();
    try {
      const { WorkflowEventProcessor } = await import('../workflows/evented/workflow-event-processor');
      let finish!: () => void;
      const handleSpy = vi
        .spyOn(WorkflowEventProcessor.prototype, 'handle')
        .mockImplementation(() => new Promise(r => (finish = () => r({ ok: true }))));

      worker = new OrchestrationWorker({ leaseRenewIntervalMs: 100 });
      deps.mastra = mastraStub();
      await worker.init(deps);
      await worker.start();
      const cb = deps._pubsub.subscribe.mock.calls[0]![1];

      const ack = vi.fn().mockResolvedValue(undefined);
      const extend = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue(undefined);
      cb({ id: 'e1', type: 'workflow.step.run', runId: 'r1', data: {}, createdAt: new Date() }, ack, vi.fn(), extend);

      await vi.advanceTimersByTimeAsync(350);
      expect(extend).toHaveBeenCalledTimes(3);
      expect(ack).not.toHaveBeenCalled();

      finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(ack).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(500);
      expect(extend).toHaveBeenCalledTimes(3);
      handleSpy.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stop unsubscribes and is idempotent', async () => {
    worker = new OrchestrationWorker();
    const mastra = mastraStub();
    deps.mastra = mastra;
    await worker.init(deps);
    await worker.start();
    await worker.stop();
    expect(worker.isRunning).toBe(false);
    await worker.stop(); // idempotent
  });

  it('uses custom group', async () => {
    worker = new OrchestrationWorker({ group: 'my-group' });
    const mastra = mastraStub();
    deps.mastra = mastra;
    await worker.init(deps);
    await worker.start();

    expect(deps._pubsub.subscribe).toHaveBeenCalledWith('workflows', expect.any(Function), { group: 'my-group' });
  });

  describe('resolveMastra', () => {
    const event = (id: string) => ({ id, type: 'workflow.step.run', runId: 'r1', data: {}, createdAt: new Date() });
    const instance = () =>
      ({
        getWorkflow: vi.fn(),
        getLogger: vi.fn(),
        __prepareWorkflowEvent: vi.fn().mockResolvedValue(undefined),
        __delegateWorkflowEvent: vi.fn(),
      }) as any;

    type Config = NonNullable<ConstructorParameters<typeof OrchestrationWorker>[0]>;
    async function startWith(resolveMastra: Config['resolveMastra'], config: Omit<Config, 'resolveMastra'> = {}) {
      const { WorkflowEventProcessor } = await import('../workflows/evented/workflow-event-processor');
      const handled: unknown[] = [];
      const handleSpy = vi
        .spyOn(WorkflowEventProcessor.prototype, 'handle')
        .mockImplementation(async function (this: any) {
          handled.push(this);
          return { ok: true };
        });
      worker = new OrchestrationWorker({ ...config, resolveMastra });
      await worker.init(deps);
      await worker.start();
      const route = deps._pubsub.subscribe.mock.calls[0]![1];
      return { route, handled, restore: () => handleSpy.mockRestore() };
    }

    it('starts without its own Mastra', async () => {
      const { restore } = await startWith(async () => undefined);
      expect(worker.isRunning).toBe(true);
      restore();
    });

    it('runs each event on the resolved instance, keeping one processor per instance, then releases', async () => {
      const a = instance();
      const b = instance();
      const release = vi.fn();
      const { route, handled, restore } = await startWith(async e =>
        e.id === 'b' ? { mastra: b, release } : { mastra: a, release },
      );
      const ack = vi.fn().mockResolvedValue(undefined);
      await route(event('a1'), ack, vi.fn());
      await route(event('a2'), ack, vi.fn());
      await route(event('b'), ack, vi.fn());

      await vi.waitFor(() => expect(ack).toHaveBeenCalledTimes(3));
      expect(handled[0]).toBe(handled[1]);
      expect(handled[2]).not.toBe(handled[0]);
      expect(release).toHaveBeenCalledTimes(3);
      expect(ack).toHaveBeenCalledTimes(3);
      restore();
    });

    it('prepares the resolved instance before each event', async () => {
      const a = instance();
      const { route, restore } = await startWith(async () => ({ mastra: a }));
      const ack = vi.fn().mockResolvedValue(undefined);
      const e = event('a1');
      await route(e, ack, vi.fn());
      await vi.waitFor(() => expect(ack).toHaveBeenCalledTimes(1));
      expect(a.__prepareWorkflowEvent).toHaveBeenCalledWith(e);
      restore();
    });

    it('registers the experiment workflow on a fresh resolved instance', async () => {
      const { Mastra } = await import('../mastra');
      const fresh = new Mastra({ logger: false });
      const { route, handled, restore } = await startWith(async () => ({ mastra: fresh }));
      const ack = vi.fn().mockResolvedValue(undefined);
      expect(fresh.__hasInternalWorkflow('__mastra-experiment')).toBe(false);
      await route({ ...event('x'), data: { workflowId: '__mastra-experiment' } }, ack, vi.fn());
      await vi.waitFor(() => expect(ack).toHaveBeenCalledTimes(1));
      expect(fresh.__hasInternalWorkflow('__mastra-experiment')).toBe(true);
      expect(handled).toHaveLength(1);
      restore();
    });

    it('redelivers and releases once when preparing the instance throws', async () => {
      const a = instance();
      a.__prepareWorkflowEvent.mockRejectedValue(new Error('bad agent'));
      const release = vi.fn();
      const { route, handled, restore } = await startWith(async () => ({ mastra: a, release }));
      const ack = vi.fn().mockResolvedValue(undefined);
      const nack = vi.fn().mockResolvedValue(undefined);
      await route(event('x'), ack, nack);
      await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1));
      expect(nack).toHaveBeenCalledTimes(1);
      expect(ack).not.toHaveBeenCalled();
      expect(handled).toHaveLength(0);
      restore();
    });

    it('renews the lease while the instance resolves, and stops after settling', async () => {
      let finish!: (r: { mastra: any }) => void;
      const { route, restore } = await startWith(() => new Promise(r => (finish = r)), { leaseRenewIntervalMs: 5 });
      const ack = vi.fn().mockResolvedValue(undefined);
      const extend = vi.fn().mockResolvedValue(undefined);
      await route(event('x'), ack, vi.fn(), extend);
      await vi.waitFor(() => expect(extend.mock.calls.length).toBeGreaterThanOrEqual(2));
      expect(ack).not.toHaveBeenCalled();
      finish({ mastra: instance() });
      await vi.waitFor(() => expect(ack).toHaveBeenCalledTimes(1));
      const calls = extend.mock.calls.length;
      await new Promise(r => setTimeout(r, 20));
      expect(extend).toHaveBeenCalledTimes(calls);
      restore();
    });

    it('tells the running handler once the broker hands its delivery to another consumer', async () => {
      const a = instance();
      let ownership: DeliveryOwnership | undefined;
      let proceed!: () => void;
      const checks: boolean[] = [];
      a.__delegateWorkflowEvent.mockImplementation(async () => {
        ownership = currentDeliveryOwnership();
        checks.push(await ownership!.verify());
        await new Promise<void>(r => (proceed = r));
        // Past the confirmation window, as after the process was paused.
        await new Promise(r => setTimeout(r, 1_100));
        checks.push(await ownership!.verify());
        return { ok: true };
      });
      const { route, restore } = await startWith(async () => ({ mastra: a }), { leaseRenewIntervalMs: 60_000 });
      const ack = vi.fn().mockResolvedValue(undefined);
      const extend = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
      await route(event('x'), ack, vi.fn(), extend);
      await vi.waitFor(() => expect(checks).toEqual([true]));
      // The first check asks the broker: being handed the event is not a broker confirmation.
      expect(extend).toHaveBeenCalledTimes(1);
      proceed();
      await vi.waitFor(() => expect(ack).toHaveBeenCalledTimes(1), { timeout: 3_000 });
      expect(checks).toEqual([true, false]);
      expect(ownership!.isLost()).toBe(true);
      expect(currentDeliveryOwnership()).toBeUndefined();
      restore();
    });

    it('settles the delivery before a slow release, without renewing after', async () => {
      const order: string[] = [];
      let releaseDone!: () => void;
      const release = vi.fn(
        () =>
          new Promise<void>(r => {
            order.push('release');
            releaseDone = r;
          }),
      );
      const { route, restore } = await startWith(async () => ({ mastra: instance(), release }), {
        leaseRenewIntervalMs: 5,
      });
      const ack = vi.fn(async () => void order.push('ack'));
      const extend = vi.fn().mockResolvedValue(undefined);
      await route(event('x'), ack, vi.fn(), extend);
      await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1));
      const calls = extend.mock.calls.length;
      await new Promise(r => setTimeout(r, 20));
      expect(extend).toHaveBeenCalledTimes(calls);
      releaseDone();
      expect(order).toEqual(['ack', 'release']);
      restore();
    });

    it('drops an event no instance can run', async () => {
      const { route, handled, restore } = await startWith(async () => undefined);
      const ack = vi.fn().mockResolvedValue(undefined);
      const nack = vi.fn().mockResolvedValue(undefined);
      await route(event('x'), ack, nack);
      await vi.waitFor(() => expect(ack).toHaveBeenCalledTimes(1));
      expect(handled).toHaveLength(0);
      expect(nack).not.toHaveBeenCalled();
      restore();
    });

    it('redelivers an event whose instance fails to resolve', async () => {
      const { route, handled, restore } = await startWith(async () => {
        throw new Error('tenant store down');
      });
      const ack = vi.fn().mockResolvedValue(undefined);
      const nack = vi.fn().mockResolvedValue(undefined);
      await route(event('x'), ack, nack);
      await vi.waitFor(() => expect(nack).toHaveBeenCalledTimes(1));
      expect(handled).toHaveLength(0);
      expect(ack).not.toHaveBeenCalled();
      restore();
    });

    it('redelivers an event whose handler throws, and still releases', async () => {
      const release = vi.fn();
      const { route, restore } = await startWith(async () => ({ mastra: instance(), release }));
      const { WorkflowEventProcessor } = await import('../workflows/evented/workflow-event-processor');
      vi.spyOn(WorkflowEventProcessor.prototype, 'handle').mockRejectedValue(new Error('boom'));
      const ack = vi.fn().mockResolvedValue(undefined);
      const nack = vi.fn().mockResolvedValue(undefined);
      await route(event('x'), ack, nack);
      await vi.waitFor(() => expect(nack).toHaveBeenCalledTimes(1));
      expect(ack).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledTimes(1);
      restore();
    });
  });
});

describe('SchedulerWorker', () => {
  it('gracefully skips when no schedules store', async () => {
    const worker = new SchedulerWorker();
    const deps = createMockDeps();
    await worker.init(deps);
    await worker.start();
    expect(worker.isRunning).toBe(true);
    expect(deps._logger.warn).toHaveBeenCalledWith(expect.stringContaining('no schedules store'));
  });

  it('start/stop are idempotent', async () => {
    const worker = new SchedulerWorker();
    const deps = createMockDeps();
    await worker.init(deps);
    await worker.start();
    await worker.start(); // idempotent
    await worker.stop();
    expect(worker.isRunning).toBe(false);
    await worker.stop(); // idempotent
  });
});

describe('BackgroundTaskWorker', () => {
  it('init constructs the manager but does not subscribe; start subscribes; stop tears down', async () => {
    const worker = new BackgroundTaskWorker();
    const deps = createMockDeps();
    deps._storage.getStore.mockResolvedValue({});
    deps.mastra = {
      getLogger: vi.fn().mockReturnValue(deps._logger),
      __hasInternalWorkflow: vi.fn().mockReturnValue(false),
      __registerInternalWorkflow: vi.fn(),
    } as any;

    await worker.init(deps);
    expect(worker.manager).toBeDefined();
    expect(worker.isRunning).toBe(false);
    // init() must not touch pubsub — that's what start() is for.
    expect(deps._pubsub.subscribe).not.toHaveBeenCalled();

    await worker.start();
    expect(worker.isRunning).toBe(true);
    // start() owns the manager here, so init(pubsub) ran and subscribed.
    expect(deps._pubsub.subscribe).toHaveBeenCalled();

    await worker.stop();
    expect(worker.isRunning).toBe(false);
    expect(deps._pubsub.unsubscribe).toHaveBeenCalled();
  });

  it('start() before init() throws', async () => {
    const worker = new BackgroundTaskWorker();
    await expect(worker.start()).rejects.toThrow('call init() before start()');
  });

  it('creates a fresh manager when restarted after stop', async () => {
    const worker = new BackgroundTaskWorker();
    const deps = createMockDeps();
    deps._storage.getStore.mockResolvedValue({});
    deps.mastra = {
      getLogger: vi.fn().mockReturnValue(deps._logger),
      __hasInternalWorkflow: vi.fn().mockReturnValue(false),
      __registerInternalWorkflow: vi.fn(),
    } as any;

    await worker.init(deps);
    await worker.start();
    const firstManager = worker.manager;
    await worker.stop();
    await worker.start();

    expect(worker.isRunning).toBe(true);
    expect(worker.manager).not.toBe(firstManager);
    await worker.stop();
  });
});
