import { MastraWorker } from '@mastra/core/worker';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import { recordIntakeEvent, recordIntakeReplay } from '../metrics/intake.js';
import type { IntakeDeliveries } from '../storage/domains/intake/deliveries.js';
import { DISCOVERY_ID } from './intake-discovery-workflow.js';
import type { IntakeEvent } from './intake-event.js';

export const INTAKE_WORKFLOW_ID = 'factory-intake';
const reference = z.object({ id: z.string().uuid() });
const outcome = z.enum(['ignored', 'stale', 'committed', 'replayed', 'missing']);
export type IntakeOutcome = z.infer<typeof outcome>;

export type IntakeEvaluator = (
  event: IntakeEvent,
  previousRevision: number | null,
) => Promise<{ status: IntakeOutcome; revision: number | null; rediscover?: boolean }>;

export function createIntakeWorkflow(deliveries: IntakeDeliveries, evaluate: IntakeEvaluator) {
  const apply = createStep({
    id: 'evaluate-and-commit',
    inputSchema: reference,
    outputSchema: outcome,
    retries: 2,
    execute: async ({ inputData, runId, retryCount }) => {
      if (runId !== inputData.id) return 'ignored' as const;
      let source: IntakeEvent['integrationId'] | undefined;
      try {
        const pending = await deliveries.resolve(runId);
        if (!pending) return 'replayed' as const;
        const { event, previousRevision } = pending;
        source = event.integrationId;
        const revision = event.revision ? Date.parse(event.revision) : null;
        if (previousRevision !== null && revision !== null && revision < previousRevision) {
          await deliveries.finish(runId, previousRevision);
          return 'stale' as const;
        }
        const result = await evaluate(event, previousRevision);
        const completed = await deliveries.finish(
          runId,
          previousRevision === null ? result.revision : Math.max(previousRevision, result.revision ?? previousRevision),
          result.rediscover,
        );
        if (completed) {
          recordIntakeEvent(event.integrationId, result.status);
          if (event.reconciliation && result.status === 'committed')
            recordIntakeReplay(event.integrationId, event.reconciliation);
        }
        return result.status;
      } catch (error) {
        if (retryCount === 2) {
          const status = error instanceof Error && 'status' in error ? error.status : undefined;
          console.warn('Intake evaluation exhausted retries', {
            runId,
            cause:
              typeof status === 'number' && Number.isInteger(status) && status >= 400 && status < 600
                ? status
                : error instanceof TypeError
                  ? 'TypeError'
                  : 'Error',
          });
        }
        if (retryCount === 2 && source) recordIntakeEvent(source, 'error');
        // Provider errors can contain private issue data. Only persist a safe failure.
        throw new Error('Intake evaluation failed');
      }
    },
  });
  return createWorkflow({
    id: INTAKE_WORKFLOW_ID,
    inputSchema: reference,
    outputSchema: outcome,
    retryConfig: { attempts: 0, delay: 100 },
  })
    .then(apply)
    .commit();
}

const terminal = z.object({ status: z.enum(['success', 'failed', 'canceled', 'bailed', 'tripwire', 'skipped']) });

export class IntakeWorker extends MastraWorker {
  readonly name = 'factory-intake';
  #nextCleanup = 0;
  #timer?: ReturnType<typeof setInterval>;
  #active?: Promise<void>;
  constructor(
    private readonly deliveries: IntakeDeliveries,
    readonly workflow: ReturnType<typeof createIntakeWorkflow>,
  ) {
    super();
  }
  get isRunning() {
    return !!this.#timer;
  }
  async start() {
    if (this.isRunning) return;
    const tick = () => {
      if (this.#active) return;
      this.#active = this.drain()
        .catch(() => this.deps?.logger.warn('Failed to launch intake work'))
        .finally(() => {
          this.#active = undefined;
        });
    };
    this.#timer = setInterval(tick, 1000);
    this.#timer.unref();
    tick();
  }
  async stop() {
    clearInterval(this.#timer);
    this.#timer = undefined;
    await this.#active;
  }
  async #store() {
    const store = await this.deps?.storage.getStore('workflows');
    if (!store?.supportsGuardedRunDeletes()) throw Error('Factory intake requires guarded workflow deletion');
    return store;
  }
  async prune() {
    for (const name of [this.workflow.id, DISCOVERY_ID]) await this.#prune(name);
  }
  async #prune(name: string) {
    const store = await this.#store();
    let retained = 0;
    for (let page = 0; ; page++) {
      const { runs, total } = await store.listWorkflowRuns({
        workflowName: name,
        page,
        perPage: 64,
        summary: true,
      });
      if (total <= 288 || !runs.length) return;
      let removed = 0;
      for (const run of runs) {
        if (run.workflowName !== name) continue;
        const state = terminal.safeParse(typeof run.snapshot === 'string' ? JSON.parse(run.snapshot) : run.snapshot);
        if (!state.success || ++retained <= 288) continue;
        if (name === this.workflow.id && state.data.status !== 'success' && (await this.deliveries.resolve(run.runId)))
          continue;
        await store.deleteWorkflowRunById({
          workflowName: name,
          runId: run.runId,
          expectedStatus: state.data.status,
          storageVersion: run.storageVersion,
        });
        removed++;
      }
      if (removed || runs.length < 64) return;
    }
  }
  async drain() {
    const store = await this.#store();
    const ids = await this.deliveries.claim(8);
    const results = await Promise.allSettled(
      ids.map(async id => {
        const existing = await this.workflow.getWorkflowRunById(id, { withNestedWorkflows: false });
        if (existing && !['pending', 'failed', 'canceled'].includes(existing.status)) return;
        const launch = await this.deliveries.reserveLaunch(id);
        if (launch !== true) {
          if (launch === 'exhausted') this.deps?.logger.warn('Intake launch limit reached', { runId: id });
          return;
        }
        if (existing && ['failed', 'canceled'].includes(existing.status)) {
          await store.deleteWorkflowRunById({
            workflowName: this.workflow.id,
            runId: id,
            expectedStatus: existing.status,
          });
          if (await store.getWorkflowRunById({ workflowName: this.workflow.id, runId: id })) return;
        }
        const run = await this.workflow.createRun({ runId: id });
        await run.start({ inputData: { id } });
      }),
    );
    if (ids.length || this.#nextCleanup <= Date.now()) {
      await this.prune();
      await this.deliveries.prune();
      this.#nextCleanup = Date.now() + 60_000;
    }
    if (results.some(result => result.status === 'rejected')) throw Error('Intake launch failed');
  }
}
