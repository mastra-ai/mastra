import { randomBytes } from 'node:crypto';
import { isWorkflowStepConflictError } from '@mastra/core/storage';
import type { WorkflowsStorage, WorkflowRunHeader } from '@mastra/core/storage';
import type { StepResult, WorkflowRunState } from '@mastra/core/workflows';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exportSchemas, PostgresStore } from '../../index';
import { TEST_CONFIG } from '../../test-utils';

type Graph = WorkflowRunHeader['serializedStepGraph'];

/**
 * A step graph of about 12 kB that doesn't compress, so Postgres stores it out of line in the runs
 * table's TOAST relation, as a durable agent's graph is (#32427).
 */
function largeGraph(): Graph {
  return Array.from({ length: 6 }, (_, i) => ({
    type: 'step',
    step: { id: `step-${i}`, description: randomBytes(1024).toString('hex') },
  })) as unknown as Graph;
}

const ok = (output: unknown, metadata?: Record<string, any>) =>
  ({ status: 'success', output, payload: {}, startedAt: 1, endedAt: 2, metadata }) as StepResult<any, any, any, any>;

const header = (runId: string, serializedStepGraph: Graph, timestamp = 1): WorkflowRunHeader =>
  ({
    runId,
    status: 'running',
    activePaths: [timestamp],
    activeStepsPath: {},
    suspendedPaths: {},
    resumeLabels: {},
    serializedStepGraph,
    waitingPaths: {},
    timestamp,
  }) as unknown as WorkflowRunHeader;

/**
 * Storage v2 keeps a run's step graph in its own `step_graph` column, out of the `header` value
 * that every write replaces, so the graph isn't stored again on each write (#32427). Callers still
 * get it inside every header they read.
 */
describe('Postgres storage v2 step graph column', () => {
  const schemaName = `step_graph_${Date.now()}`;
  const workflowName = 'wf-step-graph';
  const runsTable = `"${schemaName}".mastra_workflow_runs`;
  let pgStore: PostgresStore;
  let store: WorkflowsStorage;

  beforeAll(async () => {
    pgStore = new PostgresStore({ ...TEST_CONFIG, id: 'step-graph-column', schemaName });
    await pgStore.init();
    store = (await pgStore.getStore('workflows'))!;
  });

  afterAll(async () => {
    await pgStore.db.none(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    await pgStore.close();
  });

  /** The run row as stored: the raw header's graph and the column. */
  async function rawRow(runId: string) {
    return pgStore.db.one<{ headerGraph: unknown; stepGraph: unknown }>(
      `SELECT header -> 'serializedStepGraph' AS "headerGraph", step_graph AS "stepGraph"
       FROM ${runsTable} WHERE workflow_name = $1 AND run_id = $2`,
      [workflowName, runId],
    );
  }

  /**
   * The ids of the values stored in the runs table's TOAST relation. Storing a value out of line
   * gives it a new id and deletes the old one, so an unchanged set means nothing was stored again.
   * (`pg_column_toast_chunk_id` would name the row's own id, but needs PostgreSQL 17.)
   */
  async function toastValueIds(): Promise<string[]> {
    const { toast } = await pgStore.db.one<{ toast: string }>(
      `SELECT reltoastrelid::regclass::text AS toast FROM pg_class WHERE oid = '${runsTable}'::regclass`,
    );
    const { ids } = await pgStore.db.one<{ ids: string[] }>(
      `SELECT COALESCE(array_agg(DISTINCT chunk_id::text ORDER BY chunk_id::text), '{}') AS ids FROM ${toast}`,
    );
    return ids;
  }

  /** The graph every read method returns for the run, one entry per method. */
  async function readGraphs(runId: string): Promise<Record<string, unknown>> {
    const run = { workflowName, runId };
    const listed = await store.listWorkflowRuns({ workflowName });
    const byId = await store.getWorkflowRunById({ ...run });
    return {
      loadWorkflowRunHeader: (await store.loadWorkflowRunHeader(run))?.header.serializedStepGraph,
      loadWorkflowRun: (await store.loadWorkflowRun({ ...run, successfulSteps: 'full' }))?.header.serializedStepGraph,
      loadWorkflowRunStep: (await store.loadWorkflowRunStep({ ...run, stepId: 'a' }))?.header.serializedStepGraph,
      loadWorkflowSnapshot: (await store.loadWorkflowSnapshot(run))?.serializedStepGraph,
      getWorkflowRunById: (byId?.snapshot as WorkflowRunState | undefined)?.serializedStepGraph,
      listWorkflowRuns: (listed.runs.find(r => r.runId === runId)?.snapshot as WorkflowRunState | undefined)
        ?.serializedStepGraph,
    };
  }

  /** Asserts every read method returns `graph`. */
  async function expectReadsReturn(runId: string, graph: Graph) {
    const graphs = await readGraphs(runId);
    for (const value of Object.values(graphs)) expect(value).toEqual(graph);
  }

  it('keeps the graph out of the stored header on every write, and every read returns it', async () => {
    const runId = 'run-every-write';
    const run = { workflowName, runId };
    const graph = largeGraph();
    const expectStoredApart = async () => {
      const raw = await rawRow(runId);
      expect(raw.headerGraph).toEqual([]);
      expect(raw.stepGraph).toEqual(graph);
    };

    await store.writeWorkflowRunCheckpoint({ ...run, header: header(runId, graph), steps: { a: ok('a') }, state: {} });
    await expectStoredApart();
    await expectReadsReturn(runId, graph);

    await store.appendWorkflowRunEntries({ ...run, header: header(runId, graph, 2), steps: { a: ok('a2') } });
    await expectStoredApart();

    // The evented engine's header-less append rewrites the header with the merged request context.
    await store.appendWorkflowRunEntries({ ...run, steps: { b: ok('b') }, requestContext: { tenant: 't1' } });
    await expectStoredApart();
    await expectReadsReturn(runId, graph);

    const updated = await store.updateWorkflowRunHeader({ ...run, opts: { status: 'suspended' } });
    expect(updated?.header.serializedStepGraph).toEqual(graph);
    expect(updated?.header.status).toBe('suspended');
    await expectStoredApart();

    const patched = await store.appendWorkflowRunEntries({
      ...run,
      steps: { c: ok('c') },
      headerPatch: { status: 'running' },
    });
    expect(patched?.headerApplied).toBe(true);
    expect(patched?.header?.serializedStepGraph).toEqual(graph);
    expect(patched?.header?.status).toBe('running');
    await expectStoredApart();

    const state = await store.updateWorkflowState({ ...run, opts: { status: 'success' }, storageVersion: 2 });
    expect(state?.serializedStepGraph).toEqual(graph);
    expect(state?.status).toBe('success');
    await expectStoredApart();
    await expectReadsReturn(runId, graph);
  });

  it('returns the graph in the stored run of a completed-delivery conflict', async () => {
    const runId = 'run-completed-conflict';
    const run = { workflowName, runId };
    const graph = largeGraph();
    await store.writeWorkflowRunCheckpoint({
      ...run,
      header: header(runId, graph),
      steps: { a: ok('done', { startedBy: 'event-1' }) },
      state: {},
    });

    const error = await store
      .appendWorkflowRunEntries({ ...run, steps: { a: ok('again') }, completionGuard: { eventId: 'event-1' } })
      .catch((e: unknown) => e);

    expect(isWorkflowStepConflictError(error) && error.reason).toBe('completed');
    expect(isWorkflowStepConflictError(error) && error.storedSnapshot?.serializedStepGraph).toEqual(graph);
  });

  it('reads a run stored with the graph inside its header, and moves it out on the next header write', async () => {
    const runId = 'run-old-shape';
    const run = { workflowName, runId };
    const graph = largeGraph();
    await store.writeWorkflowRunCheckpoint({ ...run, header: header(runId, graph), steps: { a: ok('a') }, state: {} });
    // The shape a run written before the column existed has.
    await pgStore.db.none(
      `UPDATE ${runsTable} SET header = jsonb_set(header, '{serializedStepGraph}', step_graph), step_graph = NULL
       WHERE workflow_name = $1 AND run_id = $2`,
      [workflowName, runId],
    );
    await expectReadsReturn(runId, graph);

    // Writes that patch the stored header return it with its graph and leave the row's shape alone.
    expect(
      (await store.updateWorkflowRunHeader({ ...run, opts: { status: 'suspended' } }))?.header.serializedStepGraph,
    ).toEqual(graph);
    const patched = await store.appendWorkflowRunEntries({
      ...run,
      steps: { b: ok('b') },
      requestContext: { tenant: 't1' },
      headerPatch: { status: 'running' },
    });
    expect(patched?.header?.serializedStepGraph).toEqual(graph);
    expect(await rawRow(runId)).toMatchObject({ headerGraph: graph, stepGraph: null });
    await expectReadsReturn(runId, graph);

    await store.appendWorkflowRunEntries({ ...run, header: header(runId, graph, 2), steps: { c: ok('c') } });
    const raw = await rawRow(runId);
    expect(raw.headerGraph).toEqual([]);
    expect(raw.stepGraph).toEqual(graph);
    await expectReadsReturn(runId, graph);
  });

  it('prefers the graph an older adapter wrote into the header over the column', async () => {
    const runId = 'run-rolling-deploy';
    const run = { workflowName, runId };
    const written = largeGraph();
    const rewritten = largeGraph();
    await store.writeWorkflowRunCheckpoint({
      ...run,
      header: header(runId, written),
      steps: { a: ok('a') },
      state: {},
    });
    // An older `@mastra/pg` replaces the whole header and leaves the column it doesn't know as is.
    await pgStore.db.none(
      `UPDATE ${runsTable} SET header = jsonb_set(header, '{serializedStepGraph}', $3::jsonb)
       WHERE workflow_name = $1 AND run_id = $2`,
      [workflowName, runId, JSON.stringify(rewritten)],
    );

    await expectReadsReturn(runId, rewritten);
  });

  it('ends with the new graph when a run is written with a different one', async () => {
    const runId = 'run-new-graph';
    const run = { workflowName, runId };
    const first = largeGraph();
    const second = largeGraph();
    await store.writeWorkflowRunCheckpoint({ ...run, header: header(runId, first), steps: { a: ok('a') }, state: {} });
    await store.appendWorkflowRunEntries({ ...run, header: header(runId, second, 2), steps: { b: ok('b') } });

    expect((await rawRow(runId)).stepGraph).toEqual(second);
    await expectReadsReturn(runId, second);

    await store.writeWorkflowRunCheckpoint({
      ...run,
      header: header(runId, first, 3),
      steps: { a: ok('a') },
      state: {},
    });
    expect((await rawRow(runId)).stepGraph).toEqual(first);
    await expectReadsReturn(runId, first);
  });

  // The regression of #32427: a write that leaves the graph unchanged must not store it again. TOAST
  // value ids change whenever Postgres stores a value anew, and don't depend on other sessions,
  // vacuum or checkpoints, unlike WAL or TOAST relation sizes.
  it('stores an unchanged graph once, however many times the header is written', async () => {
    const runId = 'run-toast';
    const run = { workflowName, runId };
    const graph = largeGraph();
    const before = await toastValueIds();
    await store.writeWorkflowRunCheckpoint({ ...run, header: header(runId, graph), steps: { a: ok('a') }, state: {} });
    const stored = await toastValueIds();
    // The graph went out of line: one new value.
    expect(stored.filter(id => !before.includes(id))).toHaveLength(1);

    for (let i = 2; i <= 11; i++) {
      // A fresh copy each time, as core sends: equal content, not the same object.
      await store.appendWorkflowRunEntries({
        ...run,
        header: header(runId, structuredClone(graph), i),
        steps: { [`s${i}`]: ok(i) },
      });
    }
    await store.writeWorkflowRunCheckpoint({
      ...run,
      header: header(runId, graph, 12),
      steps: { a: ok('a') },
      state: {},
    });
    await store.appendWorkflowRunEntries({ ...run, steps: { b: ok('b') }, requestContext: { tenant: 't1' } });
    await store.updateWorkflowRunHeader({ ...run, opts: { status: 'suspended' } });
    await store.appendWorkflowRunEntries({ ...run, steps: { c: ok('c') }, headerPatch: { status: 'running' } });
    await store.updateWorkflowState({ ...run, opts: { status: 'running' }, storageVersion: 2 });
    // The graph as read back (jsonb's key order) and written again, as a time travel does.
    const readBack = (await store.loadWorkflowRunHeader(run))!.header.serializedStepGraph;
    await store.appendWorkflowRunEntries({ ...run, header: header(runId, readBack, 13), steps: { d: ok('d') } });

    expect(await toastValueIds()).toEqual(stored);
    expect((await rawRow(runId)).headerGraph).toEqual([]);

    // Control: a different graph is stored anew, so any rewrite above would have changed the ids.
    await store.appendWorkflowRunEntries({ ...run, header: header(runId, largeGraph(), 14), steps: { e: ok('e') } });
    expect(await toastValueIds()).not.toEqual(stored);
  });
});

describe('Postgres storage v2 step graph column on existing and exported tables', () => {
  const schemas = {
    upgraded: `step_graph_upgrade_${Date.now()}`,
    initialized: `step_graph_init_${Date.now()}`,
    exported: `step_graph_export_${Date.now()}`,
  };
  const stores: PostgresStore[] = [];

  afterAll(async () => {
    for (const schema of Object.values(schemas)) {
      await stores[0]?.db.none(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
    await Promise.all(stores.map(store => store.close()));
  });

  async function openStore(schemaName: string, init = true): Promise<PostgresStore> {
    const store = new PostgresStore({ ...TEST_CONFIG, id: `step-graph-schema-${stores.length}`, schemaName });
    stores.push(store);
    if (init) await store.init();
    return store;
  }

  /** The runs table's columns as `name type`, sorted. */
  async function runsColumns(store: PostgresStore, schemaName: string): Promise<string[]> {
    const rows = await store.db.manyOrNone<{ column: string }>(
      `SELECT column_name || ' ' || data_type || ' ' || is_nullable AS column FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = 'mastra_workflow_runs' ORDER BY column_name`,
      [schemaName],
    );
    return rows.map(row => row.column);
  }

  it('adds the column to a runs table created before it existed, on init', async () => {
    const first = await openStore(schemas.upgraded);
    await first.db.none(`ALTER TABLE "${schemas.upgraded}".mastra_workflow_runs DROP COLUMN step_graph`);

    const second = await openStore(schemas.upgraded);
    expect(await runsColumns(second, schemas.upgraded)).toContain('step_graph jsonb YES');

    const workflows = (await second.getStore('workflows'))!;
    const graph = largeGraph();
    const run = { workflowName: 'wf', runId: 'run-upgraded' };
    await workflows.writeWorkflowRunCheckpoint({ ...run, header: header(run.runId, graph), steps: {}, state: {} });
    expect((await workflows.loadWorkflowRunHeader(run))?.header.serializedStepGraph).toEqual(graph);
  });

  it('exports the same runs table init creates, and adds the column to an existing one', async () => {
    const initialized = await openStore(schemas.initialized);
    const exportedStore = await openStore(schemas.exported, false);
    await exportedStore.db.none(exportSchemas(schemas.exported));

    const expected = await runsColumns(initialized, schemas.initialized);
    expect(expected).toContain('step_graph jsonb YES');
    expect(await runsColumns(exportedStore, schemas.exported)).toEqual(expected);

    // A deployment that applies the export to a table from an earlier version and runs with `disableInit`.
    await exportedStore.db.none(`ALTER TABLE "${schemas.exported}".mastra_workflow_runs DROP COLUMN step_graph`);
    await exportedStore.db.none(exportSchemas(schemas.exported));
    expect(await runsColumns(exportedStore, schemas.exported)).toEqual(expected);
  });
});
