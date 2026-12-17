import { resolveLeaseProvider, NoopLeaseProvider } from '@mastra/core/events';
import type { LeaseProvider } from '@mastra/core/events';
import { MastraWorker } from '@mastra/core/worker';
import { probeSchedulesAvailable } from '../environment/build-schedule.js';
import type { ScheduleService } from '../environment/build-schedule.js';
import type { IntegrationStorage } from '../storage/domains/integrations/base.js';
import { IntakeSweep, intakeWorkflow } from './intake-sweep-workflow.js';
import type { IntakeSource } from './intake-sweep-workflow.js';

export function cadence(intervals: number[]) {
  const interval = Math.min(...intervals);
  const minutes = interval / 60000;
  if (!intervals.every(ms => ms % interval === 0) || !Number.isInteger(minutes)) return { interval };
  if (60 % minutes === 0) return { interval, cron: minutes === 60 ? '0 * * * *' : `*/${minutes} * * * *` };
  if (minutes % 60 === 0 && 1440 % minutes === 0) return { interval, cron: `0 */${minutes / 60} * * *` };
  return { interval };
}

async function schedule(schedules: ScheduleService, workflowId: string, cron?: string) {
  const id = `schedule_${workflowId}`;
  let row = await schedules.get(id);
  if (!row && cron) {
    try {
      await schedules.create({ id, workflowId, cron, inputData: {} });
      return;
    } catch (error) {
      row = await schedules.get(id);
      if (!row) throw error;
    }
  }
  if (!row) return;
  if (row.agentId !== undefined || row.workflowId !== workflowId) throw new Error('Intake schedule ID conflict');
  if (!cron) {
    await schedules.delete(id);
    return;
  }
  if (row.cron !== cron) await schedules.update(id, { cron });
  if (row.status === 'paused') await schedules.resume(id);
}

export class IntakeRunner extends MastraWorker {
  readonly workflow;
  readonly sweep: IntakeSweep;
  #started = false;
  #timer?: ReturnType<typeof setTimeout>;
  #boot?: ReturnType<typeof setTimeout>;
  #requests?: ReturnType<typeof setInterval>;
  #cancel?: () => Promise<void>;
  #launch?: Promise<void>;
  #leases: LeaseProvider = NoopLeaseProvider;
  #active = new Set<Promise<unknown>>();
  constructor(
    readonly name: string,
    id: string,
    storage: IntegrationStorage,
    source: IntakeSource,
    private readonly leaseKey: string,
    private readonly onStart?: () => void,
  ) {
    super();
    this.sweep = new IntakeSweep(id, storage, {
      intervals: source.intervals,
      discover: batch => this.#track(source.discover(batch)),
      execute: (target, check) => this.#track(this.#leased(check, verify => source.execute(target, verify))),
    });
    this.workflow = intakeWorkflow(
      this.sweep,
      () => this.#started,
      async () => {
        if (this.#started && (await this.sweep.pending())) this.wake();
      },
    );
  }
  get isRunning() {
    return this.#started;
  }
  async #track<T>(promise: Promise<T>) {
    this.#active.add(promise);
    try {
      return await promise;
    } finally {
      this.#active.delete(promise);
    }
  }
  async #leased<T>(check: () => Promise<void>, work: (verify: () => Promise<void>) => Promise<T>) {
    const token = crypto.randomUUID();
    const key = this.leaseKey;
    const ttl = 60000;
    const leases = this.#leases;
    if (!(await leases.acquireLease(key, token, ttl)).acquired) throw new Error('Legacy sweep active');
    let lost = false;
    const timer = setInterval(
      () =>
        void leases
          .renewLease(key, token, ttl)
          .then(ok => {
            if (!ok) lost = true;
          })
          .catch(() => {
            lost = true;
          }),
      ttl / 3,
    );
    const verify = async () => {
      await check();
      if (lost || !this.#started) throw new Error('Intake worker stopped');
    };
    try {
      await verify();
      return await work(verify);
    } finally {
      clearInterval(timer);
      await leases.releaseLease(key, token).catch(() => undefined);
    }
  }
  async start() {
    if (this.#started) return;
    if (!this.mastra || !this.deps) throw new Error('Initialize intake worker before starting');
    const { pubsub } = this.deps;
    this.#leases = resolveLeaseProvider(pubsub);
    const { interval, cron } = cadence(Object.values(this.sweep.source.intervals));
    const schedules = this.mastra.schedules;
    const available = await probeSchedulesAvailable(schedules);
    const filtered = process.env.MASTRA_WORKERS?.split(',')
      .map(name => name.trim())
      .filter(Boolean);
    const managed = available && cron && (!filtered?.length || filtered.includes('scheduler'));
    if (available) await schedule(schedules, this.workflow.id, managed ? cron : undefined);
    this.sweep.cronInterval = managed ? interval : undefined;
    this.#started = true;
    // API-only replicas persist requests without running workers. Read without
    // writing a revision or creating a workflow run on idle ticks.
    this.#requests = setInterval(
      () =>
        void this.sweep
          .pending()
          .then(pending => {
            if (pending) this.wake();
          })
          .catch(() => this.deps?.logger.warn('Failed to check intake requests')),
      2000,
    );
    this.#requests.unref?.();
    this.onStart?.();
    this.#boot = setTimeout(() => this.wake(), 0);
    this.#boot.unref?.();
    if (!managed) {
      const tick = () => {
        if (!this.#started) return;
        this.#timer = setTimeout(tick, interval);
        this.#timer.unref?.();
        this.wake();
      };
      this.#timer = setTimeout(tick, interval);
      this.#timer.unref?.();
    }
  }
  async stop() {
    this.#started = false;
    clearTimeout(this.#boot);
    clearTimeout(this.#timer);
    clearInterval(this.#requests);
    await this.#cancel?.();
    await Promise.allSettled([...this.#active, this.#launch]);
  }
  requestRun() {
    void this.request().catch(() => this.deps?.logger.warn('Failed to queue intake sweep'));
  }
  async request(backlog?: string[]) {
    await this.sweep.request(backlog);
    this.wake();
  }
  wake() {
    if (!this.#started || this.#launch) return;
    this.#launch = this.#run()
      .catch(() => this.deps?.logger.warn('Failed to launch intake workflow'))
      .finally(() => {
        this.#launch = undefined;
      });
  }
  async #run() {
    if (!(await this.sweep.pending(true))) return;
    do {
      const run = await this.workflow.createRun();
      if (!this.#started) return;
      this.#cancel = async () => { await run.cancel(); };
      try { await run.start({ inputData: {} }); } finally { this.#cancel = undefined; }
    } while (this.#started && (await this.sweep.pending()));
  }
}
