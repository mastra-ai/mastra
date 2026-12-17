import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { isWorkflowStepConflictError } from '@mastra/core/storage';
import type { RunFence, WorkflowRunHeader, WorkflowsStorage } from '@mastra/core/storage';
import type { StepResult } from '@mastra/core/workflows';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PostgresStore } from './index';

const TOXIPROXY_API = 'http://localhost:8475';
const DIRECT_URL = 'postgresql://postgres:postgres@localhost:5437/postgres';
/** Toxiproxy straight to Postgres; the proxy below listens on the container port mapped to 5440. */
const LATENT_DIRECT_URL = 'postgresql://postgres:postgres@localhost:5440/postgres';

/** Latency added to every reply, in ms. Requests are not delayed, so a round trip costs about this much. */
const L = 100;

/** The same proxy as `pipeline-latency.pooler.test.ts` sets up: `L` ms on every reply, straight to Postgres. */
async function latencyProxy(name: string, listen: string) {
  await fetch(`${TOXIPROXY_API}/proxies/${name}`, { method: 'DELETE' }).catch(() => {});
  const proxy = await fetch(`${TOXIPROXY_API}/proxies`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, listen, upstream: 'db:5432', enabled: true }),
  });
  if (!proxy.ok) throw new Error(`toxiproxy create failed: ${proxy.status} ${await proxy.text()}`);
  const toxic = await fetch(`${TOXIPROXY_API}/proxies/${name}/toxics`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'latency', attributes: { latency: L, jitter: 0 }, stream: 'downstream' }),
  });
  if (!toxic.ok) throw new Error(`toxiproxy toxic failed: ${toxic.status} ${await toxic.text()}`);
}

const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

/** The append was expected to be rejected as completed; a resolved one measures the wrong path. */
function completedConflictExpected(): never {
  throw new Error('expected a completed step conflict, but the append resolved');
}

/** Swallows only the completed step conflict the case measures. */
function rethrowUnlessCompleted(error: unknown): void {
  if (!isWorkflowStepConflictError(error) || error.reason !== 'completed') throw error;
}

const workflowName = 'wf-latency';

const header = (runId: string, status = 'running') =>
  ({
    runId,
    status,
    activePaths: [],
    activeStepsPath: {},
    suspendedPaths: {},
    resumeLabels: {},
    serializedStepGraph: [],
    waitingPaths: {},
    timestamp: 1,
  }) as unknown as WorkflowRunHeader;

const result = (status: 'running' | 'success', eventId: string, output: unknown = 'done') =>
  ({ status, output, payload: {}, startedAt: 1, endedAt: 2, metadata: { startedBy: eventId } }) as StepResult<
    any,
    any,
    any,
    any
  >;

/**
 * A rewritten method, timed on a slow link. `trips` is how many round trips it takes on a pipelined
 * and on a plain connection; `prepare` builds what one call needs, without latency.
 */
type Case = {
  name: string;
  trips: { pipelined: number; plain: number };
  prepare: (setup: WorkflowsStorage) => Promise<(w: WorkflowsStorage) => Promise<unknown>>;
};

/** A stored run with `steps`, claimed by one owner: its fence is current. */
async function claimedRun(setup: WorkflowsStorage, steps: Record<string, StepResult<any, any, any, any>> = {}) {
  const runId = `run-${randomUUID()}`;
  await setup.writeWorkflowRunCheckpoint({ workflowName, runId, header: header(runId), steps, state: {} });
  const claim = await setup.claimRunOwnership({ runId, ownerId: 'owner', leaseMs: 60_000 });
  if (!claim.acquired) throw new Error('claim failed');
  const fence: RunFence = { runId, ownerId: 'owner', generation: claim.record.generation };
  return { runId, fence };
}

const cases: Case[] = [
  {
    name: 'appendWorkflowRunEntries with a start guard and a fence',
    trips: { pipelined: 2, plain: 6 },
    prepare: async setup => {
      const { runId, fence } = await claimedRun(setup);
      return w =>
        w.appendWorkflowRunEntries({
          workflowName,
          runId,
          steps: { first: result('running', 'e1') },
          startGuard: { eventId: 'e1' },
          fence,
        });
    },
  },
  {
    name: 'appendWorkflowRunEntries with a header patch',
    trips: { pipelined: 2, plain: 4 },
    prepare: async setup => {
      const { runId } = await claimedRun(setup);
      return w =>
        w.appendWorkflowRunEntries({
          workflowName,
          runId,
          steps: { first: result('success', 'e1') },
          headerPatch: { status: 'success' },
        });
    },
  },
  {
    name: 'appendWorkflowRunEntriesContinuing starting a step after its predecessor, with a fence',
    trips: { pipelined: 2, plain: 6 },
    prepare: async setup => {
      const { runId, fence } = await claimedRun(setup, { prev: result('success', 'e0') });
      return w =>
        w.appendWorkflowRunEntriesContinuing({
          workflowName,
          runId,
          steps: { next: result('running', 'e1') },
          startGuard: { eventId: 'e1' },
          continued: { stepId: 'prev', eventId: 'e0' },
          fence,
        });
    },
  },
  {
    name: 'appendWorkflowRunEntries rejected as completed',
    trips: { pipelined: 3, plain: 5 },
    prepare: async setup => {
      const { runId } = await claimedRun(setup, { first: result('success', 'e1') });
      return w =>
        w
          .appendWorkflowRunEntries({
            workflowName,
            runId,
            steps: { first: result('running', 'e1') },
            startGuard: { eventId: 'e1' },
          })
          .then(completedConflictExpected, rethrowUnlessCompleted);
    },
  },
  {
    name: 'mergeWorkflowRunStepResult with a fence',
    trips: { pipelined: 2, plain: 6 },
    prepare: async setup => {
      const { runId, fence } = await claimedRun(setup, { first: result('success', 'e1', ['a', null]) });
      return w =>
        w.mergeWorkflowRunStepResult({
          workflowName,
          runId,
          stepId: 'first',
          result: result('success', 'e1', [null, 'b']),
          fence,
        });
    },
  },
  {
    name: 'writeWorkflowRunCheckpoint with a fence',
    // Its first flight writes (the header upsert), so it waits for BEGIN's reply.
    trips: { pipelined: 3, plain: 6 },
    prepare: async setup => {
      const { runId, fence } = await claimedRun(setup);
      return w =>
        w.writeWorkflowRunCheckpoint({
          workflowName,
          runId,
          header: header(runId),
          steps: { first: result('success', 'e1') },
          state: { n: 1 },
          fence,
        });
    },
  },
  {
    name: 'writeWorkflowRunCheckpoint on a state base',
    trips: { pipelined: 4, plain: 8 },
    prepare: async setup => {
      const base = `base-${randomUUID()}`;
      const { lastSeq } = (await setup.writeWorkflowRunCheckpoint({
        workflowName,
        runId: base,
        header: header(base),
        steps: {},
        state: { n: 1 },
      }))!;
      const runId = `run-${randomUUID()}`;
      return w =>
        w.writeWorkflowRunCheckpoint({
          workflowName,
          runId,
          header: header(runId),
          steps: {},
          stateBase: { workflowName, runId: base, seq: lastSeq },
        });
    },
  },
  {
    name: 'updateWorkflowRunHeader with a fence',
    trips: { pipelined: 2, plain: 5 },
    prepare: async setup => {
      const { runId, fence } = await claimedRun(setup);
      return w => w.updateWorkflowRunHeader({ workflowName, runId, opts: { status: 'success' }, fence });
    },
  },
  {
    name: 'claimRunOwnership of a claimed run',
    // Plain sends the owner read only after a refused claim, as main does.
    trips: { pipelined: 2, plain: 4 },
    prepare: async setup => {
      const { runId } = await claimedRun(setup);
      return w => w.claimRunOwnership({ runId, ownerId: 'taker', leaseMs: 60_000, force: true });
    },
  },
  {
    name: 'claimRunOwnership, first claim',
    trips: { pipelined: 3, plain: 4 },
    prepare: async () => {
      const runId = `run-${randomUUID()}`;
      return w => w.claimRunOwnership({ runId, ownerId: 'owner', leaseMs: 60_000 });
    },
  },
  {
    name: 'updateWorkflowState on storage v2 with a fence',
    trips: { pipelined: 3, plain: 5 },
    prepare: async setup => {
      const { runId, fence } = await claimedRun(setup);
      return w => w.updateWorkflowState({ workflowName, runId, opts: { status: 'success' }, fence, storageVersion: 2 });
    },
  },
  {
    name: 'deleteWorkflowRunById on storage v2 with a fence',
    trips: { pipelined: 2, plain: 6 },
    prepare: async setup => {
      const { runId, fence } = await claimedRun(setup);
      return w => w.deleteWorkflowRunById({ workflowName, runId, storageVersion: 2, fence });
    },
  },
  {
    name: 'dropUnusedStateEntries',
    trips: { pipelined: 2, plain: 6 },
    prepare: async setup => {
      const { runId } = await claimedRun(setup);
      await setup.appendWorkflowRunStateDraft({ workflowName, runId, state: { n: 1 } });
      const { lastSeq } = (await setup.loadWorkflowRunHeader({ workflowName, runId }))!;
      return w => w.dropUnusedStateEntries({ workflowName, runId, expectedLastSeq: lastSeq });
    },
  },
];

/**
 * How many round trips each rewritten workflows method takes on a slow link: its duration divided
 * by the latency. Not run in CI (`*.pooler.test.ts`); `pipelined-flights.test.ts` counts the same
 * round trips there from what each connection sends.
 */
describe('workflows methods over a link with direct latency', () => {
  const schemaName = `workflows_latency_${Date.now()}`;
  const setupStore = new PostgresStore({ id: 'workflows-latency-setup', connectionString: DIRECT_URL, schemaName });
  let setup: WorkflowsStorage;
  const measured: Record<string, { pipelined?: number; plain?: number }> = {};

  beforeAll(async () => {
    await latencyProxy('pg-direct', '0.0.0.0:5433');
    await setupStore.init();
    setup = (await setupStore.getStore('workflows'))!;
  });

  afterAll(async () => {
    console.table(measured);
    try {
      await setupStore.db.none(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    } finally {
      await setupStore.close();
    }
  });

  describe.each([
    { mode: 'pipelined' as const, pipeline: true },
    { mode: 'plain' as const, pipeline: false },
  ])('on a $mode connection', ({ mode, pipeline }) => {
    // One connection, opened before timing, so only the method's round trips are measured.
    const pool = new Pool({ connectionString: LATENT_DIRECT_URL, max: 1, pipeline });
    const store = new PostgresStore({ id: `workflows-latency-${mode}`, pool, schemaName, disableInit: true });
    let workflows: WorkflowsStorage;

    beforeAll(async () => {
      await pool.query('SELECT 1');
      workflows = (await store.getStore('workflows'))!;
    });

    afterAll(async () => {
      await pool.end();
    });

    it.each(cases)('$name', async ({ name, trips, prepare }) => {
      const durations: number[] = [];
      for (let run = 0; run < 5; run++) {
        const call = await prepare(setup);
        const started = performance.now();
        await call(workflows);
        durations.push(performance.now() - started);
      }
      const duration = Math.round(median(durations));
      (measured[name] ??= {})[mode] = duration;
      const expected = trips[mode];
      const message = `${mode}: ${duration} ms (runs: ${durations.map(Math.round).join(', ')})`;
      // Load on the machine only adds time, so the plain side needs no upper bound.
      expect(duration, message).toBeGreaterThan((expected - 0.5) * L);
      if (pipeline) expect(duration, message).toBeLessThan((expected + 0.9) * L);
    });
  });
});
