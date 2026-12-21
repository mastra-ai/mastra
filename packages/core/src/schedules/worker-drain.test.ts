import { describe, expect, it, vi } from 'vitest';
import { PubSub } from '../events/pubsub';
import type { PubSubDeliveryMode } from '../events/pubsub';
import type { EventCallback } from '../events/types';
import type { Mastra } from '../mastra';
import type { WorkerDeps } from '../worker/worker';
import { AgentScheduleWorker, TOPIC_AGENT_SCHEDULES } from './worker';
import type { AgentScheduleFireEventData } from './worker';

class FakePubSub extends PubSub {
  #subscribers = new Set<EventCallback>();
  #modes: ReadonlyArray<PubSubDeliveryMode>;
  unsubscribeDelayMs = 0;

  constructor(modes: ReadonlyArray<PubSubDeliveryMode>) {
    super();
    this.#modes = modes;
  }

  override get supportedModes(): ReadonlyArray<PubSubDeliveryMode> {
    return this.#modes;
  }

  async publish(_topic: string, event: any): Promise<void> {
    for (const cb of [...this.#subscribers]) {
      cb(
        { id: 'e1', createdAt: new Date(), ...event },
        async () => {},
        async () => {},
      );
    }
  }

  async subscribe(_topic: string, cb: EventCallback): Promise<void> {
    this.#subscribers.add(cb);
  }

  async unsubscribe(_topic: string, cb: EventCallback): Promise<void> {
    if (this.unsubscribeDelayMs) await new Promise(r => setTimeout(r, this.unsubscribeDelayMs));
    this.#subscribers.delete(cb);
  }

  async flush(): Promise<void> {}
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => (resolve = r));
  return { promise, resolve };
}

async function setup(modes: ReadonlyArray<PubSubDeliveryMode>) {
  const events: string[] = [];
  const prepareStarted = deferred();
  const releasePrepare = deferred();
  const recordTrigger = vi.fn(async ({ outcome }: { outcome: string }) => {
    events.push(`trigger:${outcome}`);
  });
  const schedulesStore = { recordTrigger, deleteSchedule: vi.fn(async () => {}) };
  const storage = { getStore: vi.fn(async (name: string) => (name === 'schedules' ? schedulesStore : null)) };
  const logger = { debug: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn() };
  const agent = {
    generate: vi.fn(async () => ({ runId: 'gen-run', text: 'ok' })),
    __getScheduleHooks: () => undefined,
  };
  const mastra = {
    storage,
    getStorage: () => storage,
    getAgentById: () => agent,
    getLogger: () => logger,
    schedules: { get: vi.fn(async () => null) },
    __getScheduleHooks: () => ({
      prepare: async () => {
        events.push('prepare:start');
        prepareStarted.resolve();
        await releasePrepare.promise;
        events.push('prepare:end');
        return null;
      },
      onFinish: ({ outcome }: { outcome: string }) => {
        events.push(`finish:${outcome}`);
      },
    }),
  } as unknown as Mastra;

  const pubsub = new FakePubSub(modes);
  const worker = new AgentScheduleWorker();
  await worker.init({ pubsub, storage, logger, mastra } as unknown as WorkerDeps);
  await worker.start();

  const data: AgentScheduleFireEventData = {
    scheduleId: 's1',
    claimId: 'c1',
    scheduledFireAt: Date.now(),
    target: { type: 'agent', agentId: 'a1', prompt: 'hi' },
    oneOff: true,
  };
  await pubsub.publish(TOPIC_AGENT_SCHEDULES, { type: 'agent-schedule.fire', runId: 'c1', data });
  await prepareStarted.promise;

  return { worker, events, releasePrepare, logger, pubsub };
}

describe.each([
  { mode: 'pull', modes: ['pull'] as const },
  { mode: 'push-only', modes: ['push'] as const },
])('AgentScheduleWorker.stop() drain ($mode)', ({ modes }) => {
  it('waits for an in-flight fire within the caller drainTimeout, including finish hooks and trigger', async () => {
    const { worker, events, releasePrepare } = await setup(modes);

    let stopped = false;
    const stopping = worker.stop({ drainTimeout: 30_000 }).then(() => {
      stopped = true;
    });

    // Longer than the 50 ms fast-wait default the worker used to fall back to.
    await new Promise(r => setTimeout(r, 300));
    expect(stopped).toBe(false);
    expect(events).toEqual(['prepare:start']);

    releasePrepare.resolve();
    await stopping;

    expect(events).toEqual(['prepare:start', 'prepare:end', 'finish:skipped', 'trigger:skipped']);
    expect(worker.isRunning).toBe(false);
  });

  it('stops waiting once a short drainTimeout expires', async () => {
    const { worker, events, releasePrepare } = await setup(modes);

    const started = Date.now();
    await worker.stop({ drainTimeout: 20 });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(events).toEqual(['prepare:start']);
    expect(worker.isRunning).toBe(false);

    releasePrepare.resolve();
  });

  it('returns immediately when the fire already finished', async () => {
    const { worker, events, releasePrepare } = await setup(modes);
    releasePrepare.resolve();
    await vi.waitFor(() => expect(events).toContain('trigger:skipped'));

    const started = Date.now();
    await worker.stop({ drainTimeout: 30_000 });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('rejects an invalid drainTimeout without marking the worker stopped', async () => {
    const { worker, releasePrepare } = await setup(modes);

    await expect(worker.stop({ drainTimeout: Number.NaN })).rejects.toThrow();
    expect(worker.isRunning).toBe(true);

    releasePrepare.resolve();
    await worker.stop({ drainTimeout: 30_000 });
    expect(worker.isRunning).toBe(false);
  });

  it('counts a slow unsubscribe against the drainTimeout', async () => {
    const { worker, releasePrepare, pubsub } = await setup(modes);
    pubsub.unsubscribeDelayMs = 300;

    const started = Date.now();
    await worker.stop({ drainTimeout: 400 });
    // Without a shared deadline the drain restarts after unsubscribe and waits ~700 ms.
    expect(Date.now() - started).toBeLessThan(600);

    releasePrepare.resolve();
  });
});
