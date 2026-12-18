import { MastraNonRetryableError } from '@mastra/core/error';
import { MastraWorker } from '@mastra/core/worker';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import { probeSchedulesAvailable } from '../environment/build-schedule.js';
import type { DiscoveryRequest, DiscoveryRequests } from '../storage/domains/intake/discovery.js';

export const DISCOVERY_ID = 'factory-intake-discovery';
const input = z.object({ integration: z.string(), periodic: z.boolean(), managed: z.boolean().optional() });
const target = z.object({
  integration: z.string(),
  operation: z.string(),
  id: z.string(),
  available: z.number().optional(),
});
const outcome = z.object({ operation: z.string(), failed: z.boolean(), attempts: z.number() });

export interface DiscoverySource {
  integration: string;
  intervals: Record<string, number>;
  targets(): Promise<string[]>;
  started?(operation: string): void;
  scan(operation: string, id: string, check: () => Promise<void>, runId: string): Promise<void>;
  backlog(request: DiscoveryRequest, check: () => Promise<void>): Promise<void>;
  completed?(operation: string, ok: boolean): void;
}

export function discoveryWorkflow(requests: DiscoveryRequests, sources: Map<string, DiscoverySource>) {
  const list = createStep({
    id: 'resolve-targets',
    inputSchema: input,
    outputSchema: z.array(target),
    retries: 2,
    execute: async ({ inputData: { integration, periodic }, runId, retryCount }) => {
      const source = sources.get(integration);
      if (!source) return [];
      const clock = await requests.acquire(integration, runId);
      if (!clock) return [];
      try {
        const targets: z.infer<typeof target>[] = [];
        if (periodic) {
          if (clock.requested && (await requests.consumeRequest(integration, runId))) clock.next = {};
          const due = Object.keys(source.intervals).filter(op => (clock.next[op] ?? 0) <= Date.now());
          if (due.length) {
            const ids = await source.targets();
            for (const operation of due)
              for (const id of ids.length ? ids : ['']) targets.push({ integration, operation, id });
          }
        } else {
          for (const row of await requests.due(integration)) {
            const ref = await requests.claim(row);
            if (ref) targets.push({ integration, operation: 'import', ...ref });
          }
        }
        if (!targets.length) await requests.release(integration, runId);
        return targets;
      } catch {
        // Advance only after native retries, not between attempts.
        if (periodic && retryCount === 2) {
          const now = Date.now();
          for (const [operation, interval] of Object.entries(source.intervals)) {
            if ((clock.next[operation] ?? 0) <= now) clock.next[operation] = now + interval;
          }
        }
        await requests.release(integration, runId, clock.next);
        throw Error('Could not resolve intake sources');
      }
    },
  });
  const discover = createStep({
    id: 'discover',
    inputSchema: target,
    outputSchema: outcome,
    retries: 2,
    execute: async ({ inputData: { integration, operation, id, available }, runId, retryCount, abortSignal }) => {
      const source = sources.get(integration);
      let lost = false;
      let renewing: Promise<void> | undefined;
      const renew = () => {
        renewing ??= requests
          .renew(integration, runId)
          .catch(() => {
            lost = true;
          })
          .finally(() => {
            renewing = undefined;
          });
        return renewing;
      };
      const check = async () => {
        if (!lost && !abortSignal.aborted) await renew();
        if (lost || abortSignal.aborted) throw new MastraNonRetryableError('Discovery ownership lost');
      };
      if (!source) throw new MastraNonRetryableError('Inactive source');
      const heartbeat = setInterval(() => {
        if (!lost && !abortSignal.aborted) void renew();
      }, 20000);
      try {
        await check();
        if (available !== undefined) {
          const ref = { id, available };
          const row = await requests.resolve(ref);
          if (row && row.integration === integration) {
            await source.backlog(row, check);
            await check();
            await requests.finish(ref);
          }
        } else if (id) await source.scan(operation, id, check, runId);
        await check();
        return { operation, failed: false, attempts: retryCount + 1 };
      } catch {
        if (lost || abortSignal.aborted) throw new MastraNonRetryableError('Discovery ownership lost');
        if (retryCount < 2) throw Error('Discovery target failed');
        return { operation, failed: true, attempts: retryCount + 1 };
      } finally {
        clearInterval(heartbeat);
        await renewing;
      }
    },
  });
  const finish = createStep({
    id: 'summarize',
    inputSchema: z.array(outcome),
    outputSchema: z.array(outcome),
    execute: async ({ inputData, runId, getInitData }) => {
      const { integration, periodic, managed } = getInitData<z.infer<typeof input>>();
      const source = sources.get(integration);
      if (!inputData.length || !source) return inputData;
      await requests.renew(integration, runId);
      const clock = await requests.clock(integration);
      if (!clock || clock.owner !== runId) throw Error('Discovery ownership lost');
      const operations = new Set(inputData.map(row => row.operation));
      if (periodic)
        for (const op of operations) {
          const interval = source.intervals[op];
          if (interval) {
            const now = Date.now();
            // Only cron runs align to a calendar boundary. Timer runs keep the full interval.
            const anchor = managed || runId.startsWith(`sched_schedule_${DISCOVERY_ID}-`) ? now - (now % 60000) : now;
            clock.next[op] = anchor + interval;
          }
        }
      if (!(await requests.release(integration, runId, clock.next))) throw Error('Discovery ownership lost');
      if (periodic)
        for (const op of operations) source.completed?.(op, !inputData.some(row => row.operation === op && row.failed));
      if (inputData.some(row => row.failed)) throw Error('Intake discovery incomplete');
      return inputData;
    },
  });
  return createWorkflow({
    id: DISCOVERY_ID,
    inputSchema: input,
    outputSchema: z.array(outcome),
    retryConfig: { attempts: 0, delay: 100 },
  })
    .then(list)
    .foreach(discover, { concurrency: 1 })
    .then(finish)
    .commit();
}

export function discoveryCron(intervals: number[]) {
  const step = Math.min(...intervals);
  if (!intervals.length || step % 60000 || intervals.some(i => i % step)) return;
  const minutes = step / 60000;
  if (minutes === 60) return '0 * * * *';
  if (60 % minutes === 0) return `*/${minutes} * * * *`;
  if (minutes % 60 === 0 && 1440 % minutes === 0) return `0 */${minutes / 60} * * *`;
}

export class DiscoveryWorker extends MastraWorker {
  #timer?: ReturnType<typeof setTimeout>;
  #active?: Promise<void>;
  #cancel?: () => Promise<void>;
  #running = false;
  #managed = false;
  constructor(
    readonly name: string,
    private readonly requests: DiscoveryRequests,
    private readonly source: DiscoverySource,
    readonly workflow: ReturnType<typeof discoveryWorkflow>,
  ) {
    super();
    if (Object.values(source.intervals).some(ms => !Number.isFinite(ms) || ms <= 0))
      throw Error('Discovery interval must be a positive number');
  }
  get isRunning() {
    return this.#running;
  }
  async start() {
    if (this.#running) return;
    this.#managed = false;
    const schedules = this.deps?.mastra?.schedules;
    const integration = this.source.integration;
    const cron = discoveryCron(Object.values(this.source.intervals));
    if (schedules && (await probeSchedulesAvailable(schedules))) {
      const id = `schedule_${DISCOVERY_ID}-${integration}`;
      const row = await schedules.get(id);
      if (row && (row.agentId !== undefined || row.workflowId !== DISCOVERY_ID))
        throw Error('Discovery schedule conflict');
      if (!cron) {
        if (row) await schedules.delete(id);
      } else {
        if (!row) {
          try {
            await schedules.create({ id, workflowId: DISCOVERY_ID, cron, inputData: { integration, periodic: true } });
          } catch (error) {
            const existing = await schedules.get(id);
            if (
              !existing ||
              existing.agentId !== undefined ||
              existing.workflowId !== DISCOVERY_ID ||
              existing.cron !== cron
            )
              throw error;
          }
        } else {
          if (row.cron !== cron) await schedules.update(id, { cron });
          if (row.status === 'paused') await schedules.resume(id);
        }
        this.#managed = true;
      }
    }
    for (const operation of Object.keys(this.source.intervals)) this.source.started?.(operation);
    this.#running = true;
    this.#arm(0);
  }
  #arm(delay: number) {
    if (!this.#running) return;
    this.#timer = setTimeout(() => {
      this.#active = this.tick().then(
        ms => this.#arm(ms),
        () => {
          this.deps?.logger.warn('Failed to launch discovery');
          this.#arm(1000);
        },
      );
    }, delay);
    this.#timer.unref();
  }
  async tick() {
    const { integration, intervals } = this.source;
    const clock = await this.requests.clock(integration);
    if (clock && clock.expires > Date.now()) return 1000;
    const next = () => Math.min(...Object.keys(intervals).map(op => clock?.next[op] ?? 0));
    const managed = this.#managed && !!this.deps?.mastra?.scheduler;
    const launch = async (periodic: boolean) => {
      const run = await this.workflow.createRun();
      if (!this.#running) return;
      this.#cancel = async () => {
        await run.cancel();
      };
      try {
        await run.start({ inputData: { integration, periodic, managed } });
      } finally {
        this.#cancel = undefined;
      }
    };
    if ((await this.requests.due(integration)).length) await launch(false);
    if (clock?.requested || ((!managed || !clock || !Object.keys(clock.next).length) && next() <= Date.now())) {
      await launch(true);
      return 25;
    }
    return managed ? 1000 : Math.min(1000, Math.max(1, next() - Date.now()));
  }
  async stop() {
    this.#running = false;
    clearTimeout(this.#timer);
    await this.#cancel?.();
    await this.#active;
  }
}
