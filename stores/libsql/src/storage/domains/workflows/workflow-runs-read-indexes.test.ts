import type { Client, InStatement } from '@libsql/client';
import { createClient } from '@libsql/client';
import { noopLogger } from '@mastra/core/logger';
import type { StorageListWorkflowRunsInput, TABLE_NAMES } from '@mastra/core/storage';
import {
  TABLE_SCHEMAS,
  TABLE_WORKFLOW_RUNS,
  TABLE_WORKFLOW_SNAPSHOT,
  WORKFLOW_RUN_JOURNAL_TABLE_CONFIGS,
} from '@mastra/core/storage';
import type { WorkflowRunState } from '@mastra/core/workflows';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { LibSQLDB } from '../../db';
import { WorkflowsLibSQL } from './index';

const V1_RESOURCE_INDEX = 'mastra_workflow_snapshot_resourceid_createdat_idx';
const V1_STATUS_INDEX = 'mastra_workflow_snapshot_status_createdat_idx';
const V2_RESOURCE_INDEX = 'mastra_workflow_runs_resourceid_createdat_idx';
const V2_STATUS_INDEX = 'mastra_workflow_runs_status_createdat_idx';
/** The v2 composite index that already backs workflow+status filters. */
const V2_WORKFLOW_STATUS_INDEX = 'mastra_workflow_runs_name_status_createdat_idx';

/** The indexes this change adds: `WorkflowsLibSQL.init()` must create all four. */
const READ_INDEXES = [V1_RESOURCE_INDEX, V1_STATUS_INDEX, V2_RESOURCE_INDEX, V2_STATUS_INDEX];

const WORKFLOW = 'indexed-workflow';
const OTHER_WORKFLOW = 'other-workflow';
const V1_ROWS = 12_000;
const V2_ROWS = 2_400;
const RESOURCE_COUNT = 240;
const START = Date.UTC(2026, 0, 1);

interface SeedRow {
  workflowName: string;
  runId: string;
  resourceId: string;
  status: string;
  createdAt: string;
}

/**
 * The triage-shaped data set: many v1 snapshots across many resources, plus v2 runs whose
 * timestamps interleave with them, with matching and non-matching workflows, resources and
 * statuses. Every `createdAt` is distinct so newest-first order is unambiguous.
 */
function buildRows(): { v1: SeedRow[]; v2: SeedRow[] } {
  const v1: SeedRow[] = [];
  for (let i = 0; i < V1_ROWS; i++) {
    v1.push({
      workflowName: i % 5 === 0 ? OTHER_WORKFLOW : WORKFLOW,
      runId: `v1-run-${i}`,
      resourceId: `resource-${String(i % RESOURCE_COUNT).padStart(4, '0')}`,
      status: i % 100 === 7 ? 'suspended' : 'success',
      createdAt: new Date(START + i * 1000).toISOString(),
    });
  }

  const v2: SeedRow[] = [];
  for (let j = 0; j < V2_ROWS; j++) {
    v2.push({
      workflowName: j % 4 === 0 ? OTHER_WORKFLOW : WORKFLOW,
      runId: `v2-run-${j}`,
      resourceId: `resource-${String(j % RESOURCE_COUNT).padStart(4, '0')}`,
      status: j % 3 === 0 ? 'suspended' : j % 3 === 1 ? 'running' : 'success',
      // Half-second offsets, so v2 rows sit between the v1 rows without sharing a timestamp.
      createdAt: new Date(START + (j * 5 + 1) * 1000 + 500).toISOString(),
    });
  }

  return { v1, v2 };
}

const { v1: v1Rows, v2: v2Rows } = buildRows();

type Filters = Pick<StorageListWorkflowRunsInput, 'workflowName' | 'resourceId' | 'status'>;

function matchesFilters(row: SeedRow, filters: Filters): boolean {
  if (filters.workflowName && row.workflowName !== filters.workflowName) return false;
  if (filters.resourceId && row.resourceId !== filters.resourceId) return false;
  if (filters.status && row.status !== filters.status) return false;
  return true;
}

/** The rows the store must return for `filters`, newest first. */
function expectedRows(filters: Filters): Array<SeedRow & { version: 1 | 2 }> {
  const rows: Array<SeedRow & { version: 1 | 2 }> = [
    ...v1Rows.map(row => ({ ...row, version: 1 as const })),
    ...v2Rows.map(row => ({ ...row, version: 2 as const })),
  ];
  return rows.filter(row => matchesFilters(row, filters)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function v1Snapshot(row: SeedRow): string {
  return JSON.stringify({
    runId: row.runId,
    status: row.status,
    value: {},
    context: {},
    timestamp: Date.parse(row.createdAt),
  });
}

function v2Header(row: SeedRow): string {
  return JSON.stringify({
    runId: row.runId,
    status: row.status,
    activePaths: [],
    serializedStepGraph: [],
    suspendedPaths: {},
    waitingPaths: {},
    timestamp: Date.parse(row.createdAt),
  });
}

async function batchInsert(client: Client, statements: InStatement[]): Promise<void> {
  for (let i = 0; i < statements.length; i += 500) {
    await client.batch(statements.slice(i, i + 500), 'write');
  }
}

async function insertRows(client: Client, rows: SeedRow[]): Promise<void> {
  await batchInsert(
    client,
    rows.map(row => ({
      sql: `INSERT INTO ${TABLE_WORKFLOW_SNAPSHOT} (workflow_name, run_id, resourceId, snapshot, createdAt, updatedAt)
        VALUES (?, ?, ?, jsonb(?), ?, ?)`,
      args: [row.workflowName, row.runId, row.resourceId, v1Snapshot(row), row.createdAt, row.createdAt],
    })),
  );
}

async function insertRunRows(client: Client, rows: SeedRow[]): Promise<void> {
  await batchInsert(
    client,
    rows.map(row => ({
      sql: `INSERT INTO ${TABLE_WORKFLOW_RUNS}
        (workflow_name, run_id, resourceId, threadId, status, header, lastSeq, startStateSeq, stateShared,
         stateSeq, statePatchCount, statePatchBytes, stateBytes, runToken, createdAt, updatedAt)
        VALUES (?, ?, ?, NULL, ?, jsonb(?), 0, 0, 0, 0, 0, 0, NULL, ?, ?, ?)`,
      args: [
        row.workflowName,
        row.runId,
        row.resourceId,
        row.status,
        v2Header(row),
        `${row.runId}-token`,
        row.createdAt,
        row.createdAt,
      ],
    })),
  );
}

/** Creates the v1 snapshot and v2 run tables the way an existing database has them: without the read indexes. */
async function createTablesWithoutIndexes(client: Client): Promise<void> {
  const db = new LibSQLDB({ client, getLogger: () => noopLogger });
  await db.createTable({ tableName: TABLE_WORKFLOW_SNAPSHOT, schema: TABLE_SCHEMAS[TABLE_WORKFLOW_SNAPSHOT] });
  for (const [tableName, config] of Object.entries(WORKFLOW_RUN_JOURNAL_TABLE_CONFIGS)) {
    await db.createTable({
      tableName: tableName as TABLE_NAMES,
      schema: config.columns,
      compositePrimaryKey: config.compositePrimaryKey,
    });
  }
}

async function indexNames(client: Client): Promise<string[]> {
  const { rows } = await client.execute(`SELECT name FROM sqlite_master WHERE type = 'index'`);
  return rows.map(row => String(row.name));
}

function missingReadIndexes(names: string[]): string[] {
  return READ_INDEXES.filter(name => !names.includes(name));
}

interface CapturedStatement {
  sql: string;
  args: unknown[];
}

/**
 * Runs `operation` with `client.execute` wrapped, and returns the `SELECT`s that went
 * through it. Seeding uses `batch`, and the store's column probe (`PRAGMA table_info`)
 * is not a read of the run tables, so both stay out.
 */
async function captureStatements<T>(
  client: Client,
  operation: () => Promise<T>,
): Promise<{ result: T; statements: CapturedStatement[] }> {
  const execute = client.execute.bind(client);
  const statements: CapturedStatement[] = [];
  client.execute = ((statement: InStatement) => {
    if (typeof statement !== 'string' && /^\s*SELECT\b/i.test(statement.sql)) {
      statements.push({ sql: statement.sql, args: [...(statement.args ?? [])] });
    }
    return execute(statement);
  }) as typeof client.execute;
  try {
    return { result: await operation(), statements };
  } finally {
    client.execute = execute as typeof client.execute;
  }
}

async function explain(client: Client, statement: CapturedStatement): Promise<string[]> {
  const { rows } = await client.execute({ sql: `EXPLAIN QUERY PLAN ${statement.sql}`, args: statement.args });
  return rows.map(row => String(row.detail));
}

/** A branch of the query must seek in `index`, not scan `table`. */
function expectIndexedBranch(plan: string[], table: string, allowedIndexes: string[]): void {
  const lines = plan.filter(line => line.includes(table));
  expect(lines.length).toBeGreaterThan(0);
  expect(lines.filter(line => line.startsWith('SCAN'))).toEqual([]);
  expect(lines.filter(line => allowedIndexes.some(index => line.includes(index))).length).toBeGreaterThan(0);
}

describe('LibSQL workflow read indexes', () => {
  describe('initialization', () => {
    it('creates the four read indexes on a fresh database and repeated init is safe', async () => {
      const client = createClient({ url: ':memory:' });
      try {
        const workflows = new WorkflowsLibSQL({ client });
        await workflows.init();

        expect(missingReadIndexes(await indexNames(client))).toEqual([]);

        await workflows.init();

        const names = await indexNames(client);
        expect(missingReadIndexes(names)).toEqual([]);
        for (const index of READ_INDEXES) expect(names.filter(name => name === index)).toHaveLength(1);
      } finally {
        client.close();
      }
    });

    it('adds the read indexes to an existing database and keeps its rows listable', async () => {
      const client = createClient({ url: ':memory:' });
      try {
        await createTablesWithoutIndexes(client);

        const rows = v1Rows.slice(0, 6);
        const runs = v2Rows.slice(0, 3);
        await insertRows(client, rows);
        await insertRunRows(client, runs);

        // This simulates a pre-fix database: the tables and their rows exist, the read indexes do not.
        expect(missingReadIndexes(await indexNames(client))).toEqual(READ_INDEXES);

        const workflows = new WorkflowsLibSQL({ client });
        await workflows.init();
        await workflows.init();

        const names = await indexNames(client);
        expect(missingReadIndexes(names)).toEqual([]);
        for (const index of READ_INDEXES) expect(names.filter(name => name === index)).toHaveLength(1);

        const expected = [
          ...rows.map(row => ({ ...row, version: 1 as const })),
          ...runs.map(row => ({ ...row, version: 2 as const })),
        ]
          .filter(row => row.resourceId === rows[0]!.resourceId)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

        const { runs: listed, total } = await workflows.listWorkflowRuns({
          resourceId: rows[0]!.resourceId,
          summary: true,
        });
        expect(listed.map(run => run.runId)).toEqual(expected.map(row => row.runId));
        expect(total).toBe(expected.length);
      } finally {
        client.close();
      }
    });
  });

  describe('filtered list and paginated count plans', () => {
    let client: Client;
    let workflows: WorkflowsLibSQL;

    beforeAll(async () => {
      client = createClient({ url: ':memory:' });
      workflows = new WorkflowsLibSQL({ client });
      await workflows.init();
      await insertRows(client, v1Rows);
      await insertRunRows(client, v2Rows);
    });

    afterAll(() => {
      client.close();
    });

    const plannerCases: Array<{ name: string; filters: Filters; v1Index: string; v2Indexes: string[] }> = [
      {
        name: 'resource only',
        filters: { resourceId: 'resource-0001' },
        v1Index: V1_RESOURCE_INDEX,
        v2Indexes: [V2_RESOURCE_INDEX],
      },
      {
        name: 'workflow and resource',
        filters: { workflowName: WORKFLOW, resourceId: 'resource-0001' },
        v1Index: V1_RESOURCE_INDEX,
        v2Indexes: [V2_RESOURCE_INDEX],
      },
      { name: 'status only', filters: { status: 'suspended' }, v1Index: V1_STATUS_INDEX, v2Indexes: [V2_STATUS_INDEX] },
      {
        name: 'workflow and status',
        filters: { workflowName: WORKFLOW, status: 'suspended' },
        v1Index: V1_STATUS_INDEX,
        v2Indexes: [V2_WORKFLOW_STATUS_INDEX],
      },
    ];

    it.each(plannerCases)('$name list and count use the intended indexes', async ({ filters, v1Index, v2Indexes }) => {
      const { result, statements } = await captureStatements(client, () =>
        workflows.listWorkflowRuns({ ...filters, perPage: 20, page: 0, summary: true }),
      );

      // The paginated read is one count statement and one paged list statement, both on the same filters.
      expect(statements).toHaveLength(2);
      const [count, list] = statements;
      expect(count!.sql).toContain('AS count');
      expect(list!.sql).toContain('UNION ALL');
      expect(list!.sql).toContain('LIMIT ? OFFSET ?');

      const expected = expectedRows(filters);
      expect(result.total).toBe(expected.length);
      expect(result.runs.map(run => run.runId)).toEqual(expected.slice(0, 20).map(row => row.runId));

      for (const statement of statements) {
        const plan = await explain(client, statement);
        expectIndexedBranch(plan, TABLE_WORKFLOW_SNAPSHOT, [v1Index]);
        expectIndexedBranch(plan, TABLE_WORKFLOW_RUNS, v2Indexes);
      }
    });

    // The server's workflow run counts read the same store with both filters, unpaginated.
    it.each(['running', 'suspended'])('resource and %s counts use indexed branches', async status => {
      const filters: Filters = { resourceId: 'resource-0001', status };
      const { result, statements } = await captureStatements(client, () =>
        workflows.listWorkflowRuns({ ...filters, summary: true }),
      );

      expect(statements).toHaveLength(1);
      const expected = expectedRows(filters);
      expect(result.runs.map(run => run.runId)).toEqual(expected.map(row => row.runId));

      const plan = await explain(client, statements[0]!);
      expectIndexedBranch(plan, TABLE_WORKFLOW_SNAPSHOT, [V1_RESOURCE_INDEX, V1_STATUS_INDEX]);
      expectIndexedBranch(plan, TABLE_WORKFLOW_RUNS, [V2_RESOURCE_INDEX, V2_STATUS_INDEX, V2_WORKFLOW_STATUS_INDEX]);
    });

    it('returns interleaved v1 and v2 runs newest first with totals across both versions', async () => {
      const filters: Filters = { resourceId: 'resource-0003' };
      const expected = expectedRows(filters);
      expect(expected.some(row => row.version === 1)).toBe(true);
      expect(expected.some(row => row.version === 2)).toBe(true);

      const pages = [];
      for (const page of [0, 1, 2]) {
        pages.push(await workflows.listWorkflowRuns({ ...filters, page, perPage: 25, summary: true }));
      }

      for (const result of pages) expect(result.total).toBe(expected.length);

      const listed = pages.flatMap(result => result.runs);
      expect(listed.map(run => run.runId)).toEqual(expected.map(row => row.runId));

      const createdAt = listed.map(run => run.createdAt.getTime());
      expect([...createdAt].sort((a, b) => b - a)).toEqual(createdAt);

      const versions = listed.map(run => run.storageVersion ?? 1);
      expect(versions).toContain(1);
      expect(versions).toContain(2);

      const v2Run = listed.find(run => run.storageVersion === 2)!;
      const seed = expected.find(row => row.version === 2 && row.runId === v2Run.runId)!;
      expect((v2Run.snapshot as WorkflowRunState).status).toBe(seed.status);
    });

    it('still lists full (non-summary) runs from both versions', async () => {
      const filters: Filters = { resourceId: 'resource-0003' };
      const expected = expectedRows(filters);

      const { runs } = await workflows.listWorkflowRuns({ ...filters, perPage: 100, page: 0 });
      expect(runs.map(run => run.runId)).toEqual(expected.map(row => row.runId));

      // A non-summary read returns the stored snapshot, not the summary the other cases ask for.
      for (const run of runs) {
        const seed = expected.find(row => row.runId === run.runId)!;
        expect((run.snapshot as WorkflowRunState).status).toBe(seed.status);
      }
    });
  });
});
