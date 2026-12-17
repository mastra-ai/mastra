import { resolveLeaseProvider, NoopLeaseProvider } from '@mastra/core/events';
import type { LeaseProvider } from '@mastra/core/events';
import { MastraWorker } from '@mastra/core/worker';
import { probeSchedulesAvailable } from '../environment/build-schedule.js';
import type { ScheduleService } from '../environment/build-schedule.js';
import type { IntegrationStorage } from '../storage/domains/integrations/base.js';
import { IntakeLeaseLost, IntakeSweep, intakeWorkflow } from './intake-sweep-workflow.js';
import type { IntakeExecutor, IntakeSource } from './intake-sweep-workflow.js';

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
  backlog?: IntakeExecutor;
  readonly workflow;
  readonly sweep: IntakeSweep;
  #started = false;
  #fallback = false;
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
      discover: batch =>
        this.#track(
          (async () => {
            const operations =
              id === 'gitlab' ? ['backlog-pulls', 'backlog-issues'] : ['backlog-issues', 'backlog-pulls'];
            return [
              ...batch.backlog.flatMap(key => operations.map(operation => ({ key, operation }))),
              ...(await source.discover(batch)),
            ];
          })(),
        ),
      execute: (target, check) =>
        this.#track(
          this.#leased(check, verify =>
            target.operation.startsWith('backlog-') && this.backlog
              ? this.backlog(target, verify)
              : source.execute(target, verify),
          ),
        ),
    });
    this.workflow = intakeWorkflow(
      this.sweep,
      () => this.#started,
      async () => {
        this.#cleanup();
        void this.#rearm();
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
    const lease = await leases.acquireLease(key, token, ttl).catch(() => undefined);
    if (!lease?.acquired) throw new IntakeLeaseLost('Legacy sweep lease unavailable');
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
      if (lost || !this.#started) throw new IntakeLeaseLost('Intake worker stopped');
    };
    try {
      await verify();
      try {
        return await work(verify);
      } finally {
        await verify();
      }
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
    this.#cleanup();
    this.onStart?.();
    this.#boot = setTimeout(() => this.wake(), 0);
    this.#boot.unref?.();
    this.#fallback = !managed && Number.isFinite(interval);
  }
  async #rearm() {
    if (!this.#fallback || !this.#started) return;
    const delay = await this.sweep.delayUntilDue().catch(() => 2000);
    if (!this.#started) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.wake(), Math.min(delay, 2147483647));
    this.#timer.unref?.();
  }
  #pruning?: Promise<void>;
  #cleanup() {
    if (!this.#started || this.#pruning) return;
    this.#pruning = this.prune()
      .catch(() => this.deps?.logger.warn('Failed to prune intake runs'))
      .finally(() => {
        this.#pruning = undefined;
      });
  }
  async prune() {
    const store = await this.deps?.storage.getStore('workflows');
    if (!store?.supportsGuardedRunDeletes()) {
      this.deps?.logger.warn('Cannot safely prune intake runs without guarded workflow deletes');
      return;
    }
    const workflowName = this.workflow.id;
    const terminal = ['success', 'failed', 'skipped', 'canceled', 'bailed', 'tripwire'] as const;
    let last: string | undefined;
    while (this.#started) {
      let kept = 0;
      const victims: string[] = [];
      for (let page = 0; victims.length < 32; page++) {
        const { runs, total } = await store.listWorkflowRuns({ workflowName, page, perPage: 64, summary: true });
        if (total <= 288) return;
        for (const row of runs) {
          const snapshot = typeof row.snapshot === 'string' ? JSON.parse(row.snapshot) : row.snapshot;
          if (row.workflowName !== workflowName || !terminal.some(status => status === snapshot?.status)) continue;
          if (++kept > 288) victims.push(row.runId);
          if (victims.length === 32) break;
        }
        if (!runs.length || (page + 1) * 64 >= total) break;
      }
      if (!victims.length) return;
      if (last === victims.join(',')) throw new Error('Intake retention made no progress');
      last = victims.join(',');
      for (const runId of victims)
        await store.deleteWorkflowRunById({ workflowName, runId, expectedStatus: [...terminal] });
    }
  }
  async stop() {
    this.#started = false;
    clearTimeout(this.#boot);
    clearTimeout(this.#timer);
    clearInterval(this.#requests);
    await this.#cancel?.();
    await Promise.allSettled([...this.#active, this.#launch, this.#pruning]);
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
        void this.#rearm();
      });
  }
  async #run() {
    if (!(await this.sweep.pending(true))) return;
    do {
      const run = await this.workflow.createRun();
      if (!this.#started) return;
      this.#cancel = async () => {
        await run.cancel();
      };
      try {
        await run.start({ inputData: {} });
      } finally {
        this.#cancel = undefined;
      }
    } while (this.#started && (await this.sweep.pending()));
  }
}
