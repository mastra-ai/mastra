import { MastraNonRetryableError } from '@mastra/core/error';
import type { FactoryStorageOps } from '@mastra/core/storage';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import type { IntegrationStorage } from '../storage/domains/integrations/base.js';

export type IntakeTarget = { operation: string; key: string };
export type IntakeBatch = { due: string[]; backlog: string[] };
export type IntakeExecutor = (target: IntakeTarget, check: () => Promise<void>) => Promise<'skipped' | void>;
export interface IntakeSource {
  intervals: Record<string, number>;
  discover(batch: IntakeBatch): Promise<IntakeTarget[]>;
  backlogTargets?(keys: string[]): IntakeTarget[];
  completed?(due: string[], results: Result[]): void;
  execute: IntakeExecutor;
}
const targetSchema = z.object({ index: z.number().int().nonnegative(), operation: z.string() });
const resultSchema = targetSchema.extend({ attempts: z.number(), status: z.enum(['success', 'failed', 'skipped']) });
type Result = z.infer<typeof resultSchema>;
type Active = IntakeBatch & {
  run: string;
  expires: number;
  token?: string;
  targets?: IntakeTarget[];
  results: Result[];
};
type State = { next: Record<string, number>; requested: boolean; backlog: string[]; active?: Active };
const initial: State = { next: {}, requested: false, backlog: [] };
export class IntakeLeaseLost extends MastraNonRetryableError {}
const lost = () => new IntakeLeaseLost('Intake sweep ownership lost');

export class IntakeSweep {
  constructor(
    readonly id: string,
    private readonly storage: IntegrationStorage,
    readonly source: IntakeSource,
    private readonly now = Date.now,
    private readonly ttl = 60_000,
  ) {}

  private change<R>(fn: (state: State) => R) {
    return this.storage.transitionSweep(this.id, initial, fn);
  }

  request(backlog?: string[], transaction?: FactoryStorageOps) {
    return this.storage.transitionSweep(
      this.id,
      initial,
      state => {
        if (!backlog) state.requested = true;
        else state.backlog = [...new Set([...state.backlog, ...backlog])];
      },
      transaction,
    );
  }

  async pending(includeDue = false) {
    const state = (await this.storage.readSweep<State>(this.id)) ?? initial;
    if (state.active) return state.active.expires <= this.now();
    return (
      state.requested ||
      state.backlog.length > 0 ||
      (includeDue && Object.keys(this.source.intervals).some(key => (state.next[key] ?? 0) <= this.now()))
    );
  }

  async delayUntilDue() {
    const state = await this.storage.readSweep<State>(this.id);
    if (state?.active) return Math.max(1, state.active.expires - this.now());
    return Math.max(1, Math.min(...Object.keys(this.source.intervals).map(key => state?.next[key] ?? 0)) - this.now());
  }

  cronInterval?: number;

  claim(run: string) {
    return this.change(state => {
      const now = this.now();
      if (state.active) {
        if (state.active.expires > now) return state.active.run === run ? state.active : undefined;
        // Transfer unfinished work, never the successor's queued requests.
        state.active = { ...state.active, run, expires: now + this.ttl, token: undefined };
      } else {
        const due = Object.keys(this.source.intervals).filter(key => state.requested || (state.next[key] ?? 0) <= now);
        if (!due.length && !state.backlog.length) return;
        // Anchor to the scheduled minute, not jitter in scheduler delivery.
        const anchor = this.cronInterval ? now - (now % this.cronInterval) : now;
        for (const key of due) state.next[key] = anchor + this.source.intervals[key]!;
        state.active = { run, expires: now + this.ttl, due, backlog: state.backlog, results: [] };
        state.requested = false;
        state.backlog = [];
      }
      return state.active;
    });
  }

  // Fence each invocation independently: two recovery workers can reopen the same run ID.
  async owned<T>(
    run: string,
    signal: AbortSignal,
    work: (batch: Active, check: () => Promise<void>) => Promise<T>,
    save: (batch: Active, value: T) => void,
  ) {
    const token = crypto.randomUUID();
    const batch = await this.change(({ active }) => {
      if (!active || active.run !== run || (active.token && active.expires > this.now())) throw lost();
      active.token = token;
      active.expires = this.now() + this.ttl;
      return active;
    });
    let failed = false;
    const renew = (finish?: (active: Active) => void) =>
      this.change(({ active }) => {
        if (!active || active.run !== run || active.token !== token || active.expires <= this.now()) throw lost();
        active.expires = this.now() + this.ttl;
        finish?.(active);
      });
    const check = async () => {
      if (failed || signal.aborted) throw lost();
      await renew();
    };
    const timer = setInterval(
      () =>
        void check().catch(() => {
          failed = true;
          clearInterval(timer);
        }),
      this.ttl / 3,
    );
    timer.unref?.();
    try {
      const value = await work(batch, check);
      if (failed || signal.aborted) throw lost();
      await renew(active => {
        save(active, value);
        delete active.token;
      });
      return value;
    } catch (error) {
      await renew(active => {
        delete active.token;
      }).catch(() => undefined);
      throw error;
    } finally {
      clearInterval(timer);
    }
  }

  async finish(run: string) {
    const completed = await this.change(state => {
      const active = state.active;
      if (!active || active.run !== run || active.token || active.targets?.length !== active.results.length)
        throw lost();
      delete state.active;
      return active;
    });
    this.source.completed?.(completed.due, completed.results);
    return completed.results;
  }
}

export function intakeWorkflow(sweep: IntakeSweep, enabled: () => boolean, settled: () => Promise<void>) {
  const inputSchema = z.object({}).strict();
  const discover = createStep({
    id: 'discover',
    inputSchema,
    outputSchema: z.array(targetSchema),
    retries: 2,
    execute: async ({ runId, abortSignal, retryCount }) => {
      if (!enabled() || !(await sweep.claim(runId))) return [];
      const targets = await sweep.owned(
        runId,
        abortSignal,
        async batch => {
          if (batch.targets) return batch.targets;
          const known = sweep.source.backlogTargets?.(batch.backlog) ?? [];
          if (sweep.source.backlogTargets && !batch.due.length) return known;
          try {
            return [...known, ...(await sweep.source.discover(batch))];
          } catch {
            if (retryCount < 2) throw new Error('Intake discovery failed');
            // Record exhaustion alongside known imports so aggregation can release the batch.
            return [...known, { operation: 'discovery-failed', key: '' }];
          }
        },
        (batch, value) => {
          batch.targets = value;
        },
      );
      if (!targets.length) await sweep.finish(runId);
      return targets.map(({ operation }, index) => ({ operation, index }));
    },
  });
  const execute = createStep({
    id: 'reconcile',
    inputSchema: targetSchema,
    outputSchema: resultSchema,
    retries: 2,
    execute: async ({ inputData, runId, retryCount, abortSignal }) => {
      if (!enabled()) throw lost();
      return sweep.owned<Result>(
        runId,
        abortSignal,
        async (batch, check) => {
          const previous = batch.results[inputData.index];
          if (previous) return previous;
          const target = batch.targets?.[inputData.index];
          if (!target || batch.results.length !== inputData.index) throw lost();
          if (target.operation === 'discovery-failed') return { ...inputData, attempts: 3, status: 'failed' };
          const result = { ...inputData, attempts: retryCount + 1 };
          try {
            const status = await sweep.source.execute(target, check);
            return { ...result, status: status ?? 'success' };
          } catch (error) {
            if (error instanceof IntakeLeaseLost) throw error;
            await check();
            if (retryCount < 2) throw new Error('Intake target failed');
            return { ...result, status: 'failed' };
          }
        },
        (batch, result) => {
          batch.results[result.index] = result;
        },
      );
    },
  });
  const outputSchema = z.object({ processed: z.number() });
  const aggregate = createStep({
    id: 'aggregate',
    inputSchema: z.array(resultSchema),
    outputSchema,
    execute: async ({ runId, inputData }) => {
      if (inputData.length) await sweep.finish(runId);
      const failures = inputData.filter(item => item.status === 'failed').length;
      if (failures) throw new Error(`${failures} intake targets failed`);
      return { processed: inputData.length };
    },
  });
  return createWorkflow({
    id: `factory-intake-${sweep.id}`,
    inputSchema,
    outputSchema,
    retryConfig: { attempts: 0, delay: 250 },
    options: { onFinish: settled },
  })
    .then(discover)
    .foreach(execute, { concurrency: 1 })
    .then(aggregate)
    .commit();
}
