import { randomUUID } from 'node:crypto';
import { TABLE_WORKFLOW_RUNS, TABLE_WORKFLOW_SNAPSHOT } from '@mastra/core/storage';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schemaNamePrefix } from '../../../shared/schema-name';
import { buildConstraintName } from '../../db/constraint-utils';
import { PostgresStore } from '../../index';
import { WorkflowsPG, workflowSnapshotStatusIndexName, workflowSnapshotStatusOnlyIndexName } from './index';

/**
 * Real-database regression for the resourceId/status workflow-run listings (issue #32117).
 *
 * `listWorkflowRuns()` filters the v1 snapshot table on its `resourceId` column and its
 * `snapshot ->> 'status'` expression, and the storage v2 runs table on its `resourceId` and
 * `status` columns. Before this change neither table had an index leading with `resourceId`
 * or leading with `status` alone, so PostgreSQL answered those filters by scanning the whole
 * table (or by walking an index that could not narrow the rows) and sorting the result.
 *
 * The test seeds a real PostgreSQL instance, runs the store's own listing (capturing the SQL
 * it issued) and replays each statement through EXPLAIN with sequential scans disabled. It
 * asserts which index the planner picked for each table branch — a plan change, not a row
 * count — so removing an index fails the test even when the rows returned stay correct.
 */

const connectionString = process.env.DB_URL || 'postgresql://postgres:postgres@localhost:5434/mastra';

const WORKFLOW = 'indexed-workflow';
const OTHER_WORKFLOW = 'other-workflow';
/** Resources are numbered `resource-0000`..`resource-0029`; `resource-0001` has the most rows. */
const RESOURCE_COUNT = 30;
const HOT_RESOURCE = 'resource-0001';
const V1_ROWS = 12_000;
const V2_ROWS = 2_400;
/** v1 rows are one second apart; v2 rows interleave between them and never collide. */
const START = Date.UTC(2026, 0, 1);

interface SeedRow {
  version: 1 | 2;
  workflowName: string;
  runId: string;
  resourceId: string;
  status: string;
  createdAtMs: number;
}

interface Filters {
  workflowName?: string;
  resourceId?: string;
  status?: string;
}

function buildRows(): SeedRow[] {
  const rows: SeedRow[] = [];
  for (let i = 0; i < V1_ROWS; i++) {
    rows.push({
      version: 1,
      workflowName: i % 5 === 0 ? OTHER_WORKFLOW : WORKFLOW,
      runId: `v1-run-${i}`,
      resourceId: `resource-${String(i % RESOURCE_COUNT).padStart(4, '0')}`,
      status: i % 100 === 7 ? 'suspended' : 'success',
      createdAtMs: START + i * 1000,
    });
  }
  for (let j = 0; j < V2_ROWS; j++) {
    rows.push({
      version: 2,
      workflowName: j % 4 === 0 ? OTHER_WORKFLOW : WORKFLOW,
      runId: `v2-run-${j}`,
      resourceId: `resource-${String(j % RESOURCE_COUNT).padStart(4, '0')}`,
      status: j % 3 === 0 ? 'suspended' : j % 3 === 1 ? 'running' : 'success',
      createdAtMs: START + (j * 5 + 1) * 1000 + 500,
    });
  }
  return rows;
}

const ALL_ROWS = buildRows();

function matches(row: SeedRow, filters: Filters): boolean {
  return (
    (!filters.workflowName || row.workflowName === filters.workflowName) &&
    (!filters.resourceId || row.resourceId === filters.resourceId) &&
    (!filters.status || row.status === filters.status)
  );
}

/** The listing the store should return for `filters`, newest first. */
function expectedRunIds(filters: Filters): string[] {
  return ALL_ROWS.filter(row => matches(row, filters))
    .sort((a, b) => b.createdAtMs - a.createdAtMs)
    .map(row => row.runId);
}

interface ColumnDef {
  name: string;
  cast?: string;
}

/** Multi-row INSERT statements, chunked to stay well under the bind-parameter limit. */
function buildInserts(
  table: string,
  columns: ColumnDef[],
  rows: unknown[][],
  batchSize = 500,
): { sql: string; params: unknown[] }[] {
  const statements: { sql: string; params: unknown[] }[] = [];
  for (let start = 0; start < rows.length; start += batchSize) {
    const params: unknown[] = [];
    const tuples = rows.slice(start, start + batchSize).map(row => {
      const cells = row.map((value, index) => {
        params.push(value);
        return `$${params.length}${columns[index]!.cast ?? ''}`;
      });
      return `(${cells.join(', ')})`;
    });
    statements.push({
      sql: `INSERT INTO ${table} (${columns.map(column => column.name).join(', ')}) VALUES ${tuples.join(', ')}`,
      params,
    });
  }
  return statements;
}

function v1InsertRows(rows: SeedRow[]): unknown[][] {
  return rows.map(row => [
    row.workflowName,
    row.runId,
    row.resourceId,
    JSON.stringify({
      status: row.status,
      value: {},
      context: {},
      runId: row.runId,
      timestamp: row.createdAtMs,
    }),
    new Date(row.createdAtMs).toISOString(),
    new Date(row.createdAtMs).toISOString(),
  ]);
}

function v2InsertRows(rows: SeedRow[]): unknown[][] {
  return rows.map(row => [
    row.workflowName,
    row.runId,
    row.resourceId,
    null,
    row.status,
    JSON.stringify({ status: row.status, timestamp: row.createdAtMs }),
    0,
    0,
    false,
    0,
    0,
    0,
    null,
    row.runId,
    new Date(row.createdAtMs).toISOString(),
    new Date(row.createdAtMs).toISOString(),
  ]);
}

const V1_COLUMNS: ColumnDef[] = [
  { name: 'workflow_name' },
  { name: 'run_id' },
  { name: '"resourceId"' },
  { name: 'snapshot', cast: '::jsonb' },
  { name: '"createdAt"' },
  { name: '"updatedAt"' },
];

const V2_COLUMNS: ColumnDef[] = [
  { name: 'workflow_name' },
  { name: 'run_id' },
  { name: '"resourceId"' },
  { name: '"threadId"' },
  { name: 'status' },
  { name: 'header', cast: '::jsonb' },
  { name: '"lastSeq"' },
  { name: '"startStateSeq"' },
  { name: '"stateShared"' },
  { name: '"stateSeq"' },
  { name: '"statePatchCount"' },
  { name: '"statePatchBytes"' },
  { name: '"stateBytes"' },
  { name: '"runToken"' },
  { name: '"createdAt"' },
  { name: '"updatedAt"' },
];

interface Captured {
  sql: string;
  params: unknown[];
}

/** Records the SQL the store hands to the driver, so we can EXPLAIN exactly what it ran. */
async function capture<T>(store: PostgresStore, run: () => Promise<T>): Promise<{ result: T; captured: Captured[] }> {
  const db = store.db as any;
  const captured: Captured[] = [];
  const before = { manyOrNone: db.manyOrNone, one: db.one };
  for (const method of ['manyOrNone', 'one'] as const) {
    const original = before[method];
    db[method] = function (sql: string, params?: unknown[]) {
      captured.push({ sql, params: params ?? [] });
      return original.call(this, sql, params);
    };
  }
  try {
    return { result: await run(), captured };
  } finally {
    delete db.manyOrNone;
    delete db.one;
  }
}

/** The planner's choices for `sql`, with sequential scans made unattractive. */
async function explain(store: PostgresStore, { sql, params }: Captured): Promise<string> {
  const rows = await store.db.tx(async (t: any) => {
    await t.none('SET LOCAL enable_seqscan = off');
    return t.manyOrNone<{ 'QUERY PLAN': string }>(`EXPLAIN ${sql}`, params);
  });
  return rows.map(row => row['QUERY PLAN']).join('\n');
}

describe('workflow run listing read indexes', () => {
  describe('index creation', () => {
    const schemaName = `wf_read_init_${randomUUID().replaceAll('-', '').slice(0, 8)}`;
    const admin = new Client({ connectionString });
    let store: PostgresStore;

    const indexName = (base: string) => buildConstraintName({ baseName: base, schemaName, hashWhenTruncated: true });

    // The indexes this change adds, named the way init will name them for this schema.
    const readIndexes = [
      indexName('mastra_workflow_snapshot_resourceid_createdat_idx'),
      indexName('mastra_workflow_snapshot_status_createdat_idx'),
      indexName('mastra_workflow_runs_resourceid_createdat_idx'),
      indexName('mastra_workflow_runs_status_createdat_idx'),
      // The existing workflow+status composite, used to prove the new names stay distinct.
      indexName('mastra_workflow_runs_name_status_createdat_idx'),
    ];

    const existingIndexNames = async (): Promise<string[]> => {
      const { rows } = await admin.query<{ indexname: string }>(
        `SELECT c.relname AS indexname
           FROM pg_index i
           JOIN pg_class c ON c.oid = i.indexrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1 AND c.relname = ANY($2)
          ORDER BY c.relname`,
        [schemaName, readIndexes],
      );
      return rows.map(row => row.indexname);
    };

    beforeAll(async () => {
      await admin.connect();
      store = new PostgresStore({ id: 'wf-read-index-init', connectionString, schemaName });
      await store.init();
    }, 120_000);

    afterAll(async () => {
      await store?.close();
      await admin.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await admin.end();
    });

    it('names every added index within the identifier limit and keeps them distinct', () => {
      for (const name of readIndexes) {
        expect(Buffer.byteLength(name, 'utf-8')).toBeLessThanOrEqual(63);
      }
      expect(new Set(readIndexes).size).toBe(readIndexes.length);
    });

    it('creates the read indexes on a fresh database and repeated init is safe', async () => {
      expect(await existingIndexNames()).toEqual([...readIndexes].sort());

      const first = new PostgresStore({ id: 'wf-read-index-init-2', connectionString, schemaName });
      const second = new PostgresStore({ id: 'wf-read-index-init-3', connectionString, schemaName });
      try {
        await first.init();
        await second.init();
      } finally {
        await first.close();
        await second.close();
      }

      // Still exactly one of each: IF NOT EXISTS kept the repeated init a no-op.
      expect(await existingIndexNames()).toEqual([...readIndexes].sort());
    }, 120_000);

    it('adds the read indexes to an existing database and keeps its runs listable', async () => {
      const table = `"${schemaName}".${TABLE_WORKFLOW_SNAPSHOT}`;
      const runsTable = `"${schemaName}".${TABLE_WORKFLOW_RUNS}`;
      const rows = ALL_ROWS.slice(0, 3).concat([ALL_ROWS[V1_ROWS + 1]!]);
      for (const statement of buildInserts(table, V1_COLUMNS, v1InsertRows(rows.filter(row => row.version === 1)))) {
        await admin.query(statement.sql, statement.params);
      }
      for (const statement of buildInserts(
        runsTable,
        V2_COLUMNS,
        v2InsertRows(rows.filter(row => row.version === 2)),
      )) {
        await admin.query(statement.sql, statement.params);
      }

      // Simulate a database created before this change.
      for (const name of readIndexes.slice(0, 4)) {
        await admin.query(`DROP INDEX IF EXISTS "${schemaName}"."${name}"`);
      }
      expect(await existingIndexNames()).toEqual([indexName('mastra_workflow_runs_name_status_createdat_idx')]);

      const upgraded = new PostgresStore({ id: 'wf-read-index-upgrade', connectionString, schemaName });
      try {
        await upgraded.init();
        await upgraded.init();

        const workflows: any = await upgraded.getStore('workflows');
        const runs = await workflows.listWorkflowRuns({ resourceId: HOT_RESOURCE });
        expect(runs.runs.map((run: any) => run.runId)).toEqual(
          rows
            .filter(row => row.resourceId === HOT_RESOURCE)
            .sort((a, b) => b.createdAtMs - a.createdAtMs)
            .map(row => row.runId),
        );
      } finally {
        await upgraded.close();
      }

      expect(await existingIndexNames()).toEqual([...readIndexes].sort());
    }, 120_000);
  });

  describe('filtered listing plans', () => {
    const schemaName = `wf_read_plan_${randomUUID().replaceAll('-', '').slice(0, 8)}`;
    const v1Table = `"${schemaName}".${TABLE_WORKFLOW_SNAPSHOT}`;
    const v2Table = `"${schemaName}".${TABLE_WORKFLOW_RUNS}`;
    const admin = new Client({ connectionString });
    let store: PostgresStore;
    let workflows: any;

    const indexName = (base: string) => buildConstraintName({ baseName: base, schemaName, hashWhenTruncated: true });

    const V1_RESOURCE_INDEX = indexName('mastra_workflow_snapshot_resourceid_createdat_idx');
    const V1_STATUS_INDEX = indexName('mastra_workflow_snapshot_status_createdat_idx');
    const V2_RESOURCE_INDEX = indexName('mastra_workflow_runs_resourceid_createdat_idx');
    const V2_STATUS_INDEX = indexName('mastra_workflow_runs_status_createdat_idx');
    /** Indexes that already existed and are acceptable fallbacks for a combined filter. */
    const V1_NAME_INDEX = indexName('mastra_workflow_snapshot_name_createdat_idx');
    /**
     * The composite status index predates this change and truncates plainly (see
     * workflowSnapshotStatusIndexName), not with the hash suffix the names above use: for a schema
     * this long the two strategies disagree, and init creates the plainly truncated index.
     */
    const V1_NAME_STATUS_INDEX = workflowSnapshotStatusIndexName(schemaName);
    const V2_WORKFLOW_STATUS_INDEX = indexName('mastra_workflow_runs_name_status_createdat_idx');

    beforeAll(async () => {
      await admin.connect();
      store = new PostgresStore({ id: 'wf-read-index-plan', connectionString, schemaName });
      await store.init();
      workflows = await store.getStore('workflows');

      const v1Rows = ALL_ROWS.filter(row => row.version === 1);
      const v2Rows = ALL_ROWS.filter(row => row.version === 2);
      for (const statement of buildInserts(v1Table, V1_COLUMNS, v1InsertRows(v1Rows))) {
        await admin.query(statement.sql, statement.params);
      }
      for (const statement of buildInserts(v2Table, V2_COLUMNS, v2InsertRows(v2Rows))) {
        await admin.query(statement.sql, statement.params);
      }
      await admin.query(`ANALYZE "${schemaName}".${TABLE_WORKFLOW_SNAPSHOT}`);
      await admin.query(`ANALYZE "${schemaName}".${TABLE_WORKFLOW_RUNS}`);
    }, 180_000);

    afterAll(async () => {
      await store?.close();
      await admin.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await admin.end();
    });

    it('uses the resource index on both tables for a resource-filtered page', async () => {
      const filters: Filters = { resourceId: HOT_RESOURCE };
      const { result, captured } = await capture(store, () =>
        workflows.listWorkflowRuns({ ...filters, perPage: 100, page: 0, summary: true }),
      );

      const expected = expectedRunIds(filters);
      expect(result.total).toBe(expected.length);
      expect(result.runs.map((run: any) => run.runId)).toEqual(expected.slice(0, 100));

      await expectBranchesIndexed(captured, [V1_RESOURCE_INDEX], [V2_RESOURCE_INDEX]);
    }, 60_000);

    it('uses the resource index with a workflow filter too', async () => {
      const filters: Filters = { workflowName: WORKFLOW, resourceId: HOT_RESOURCE };
      const { result, captured } = await capture(store, () =>
        workflows.listWorkflowRuns({ ...filters, perPage: 100, page: 0, summary: true }),
      );

      const expected = expectedRunIds(filters);
      expect(result.total).toBe(expected.length);
      expect(result.runs.map((run: any) => run.runId)).toEqual(expected.slice(0, 100));

      // Either the new resource index or the existing workflow_name-leading index may win.
      await expectBranchesIndexed(captured, [V1_RESOURCE_INDEX, V1_NAME_INDEX], [V2_RESOURCE_INDEX]);
    }, 60_000);

    it('uses the status index on both tables for a status-only page', async () => {
      const filters: Filters = { status: 'suspended' };
      const { result, captured } = await capture(store, () =>
        workflows.listWorkflowRuns({ ...filters, perPage: 100, page: 0, summary: true }),
      );

      const expected = expectedRunIds(filters);
      expect(result.total).toBe(expected.length);
      expect(result.runs.map((run: any) => run.runId)).toEqual(expected.slice(0, 100));

      await expectBranchesIndexed(captured, [V1_STATUS_INDEX], [V2_STATUS_INDEX]);
    }, 60_000);

    it('uses the workflow+status index for a workflow and status page', async () => {
      const filters: Filters = { workflowName: WORKFLOW, status: 'suspended' };
      const { result, captured } = await capture(store, () =>
        workflows.listWorkflowRuns({ ...filters, perPage: 100, page: 0, summary: true }),
      );

      const expected = expectedRunIds(filters);
      expect(result.total).toBe(expected.length);
      expect(result.runs.map((run: any) => run.runId)).toEqual(expected.slice(0, 100));

      // The workflow+status filter is also served by the pre-existing workflow_name-leading
      // indexes, so either may win; the point is that no branch falls back to a scan.
      await expectBranchesIndexed(
        captured,
        [V1_STATUS_INDEX, V1_NAME_STATUS_INDEX],
        [V2_WORKFLOW_STATUS_INDEX, V2_STATUS_INDEX],
      );
    }, 60_000);

    it('indexes the unpaginated resource and status listing', async () => {
      const filters: Filters = { resourceId: HOT_RESOURCE, status: 'suspended' };
      const { result, captured } = await capture(store, () =>
        workflows.listWorkflowRuns({ ...filters, summary: true }),
      );

      const expected = expectedRunIds(filters);
      expect(result.runs.map((run: any) => run.runId)).toEqual(expected);
      // A single listing statement, with no paginated count round-trip.
      expect(captured).toHaveLength(1);

      // Either the resource or the status index can narrow each branch here.
      await expectBranchesIndexed(captured, [V1_RESOURCE_INDEX, V1_STATUS_INDEX], [V2_RESOURCE_INDEX, V2_STATUS_INDEX]);
    }, 60_000);

    /**
     * Replays every captured listing/count statement through EXPLAIN and checks the planner
     * served each table branch from an index we expect — never a sequential scan.
     */
    async function expectBranchesIndexed(
      captured: Captured[],
      v1Indexes: string[],
      v2Indexes: string[],
    ): Promise<void> {
      const statements = captured.filter(entry => /UNION ALL/i.test(entry.sql) || /AS count/i.test(entry.sql));
      expect(statements.length).toBeGreaterThan(0);

      for (const statement of statements) {
        const plan = await explain(store, statement);
        expect(plan).not.toMatch(/\bSeq Scan\b/);
        expect(v1Indexes.some(name => plan.includes(name))).toBe(true);
        expect(v2Indexes.some(name => plan.includes(name))).toBe(true);
      }
    }
  });
});

/**
 * A configured index and a built-in default can resolve to the same name. Defaults are created
 * first, and `buildIndex()` accepts any valid relation under that name, so a configured
 * `unique: true` index used to be silently replaced by the non-unique default: initialization
 * reported success while the uniqueness the caller asked for was never enforced.
 *
 * These cases pin the reconciliation. A configured index whose keys match the default takes the
 * name over, an already-created unique index is never weakened or dropped, and a name claimed by
 * two different definitions fails loudly instead of quietly keeping one of them.
 */
describe('configured index collisions', () => {
  const admin = new Client({ connectionString });
  const schemas: string[] = [];

  const freshSchema = (prefix = 'wf_idx_collision') => {
    const schemaName = `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 8)}`;
    schemas.push(schemaName);
    return schemaName;
  };

  /** The name the workflows domain itself gives the built-in default for `table` and `columns`. */
  const defaultName = (schemaName: string, table: string, columns: string[]): string => {
    const definition = WorkflowsPG.getDefaultIndexDefs(`${schemaNamePrefix(schemaName)}_`).find(
      candidate => candidate.table === table && candidate.columns.join(', ') === columns.join(', '),
    );
    if (!definition) {
      throw new Error(`no built-in default index for ${table} (${columns.join(', ')})`);
    }
    return definition.name;
  };

  const catalogIndex = async (
    schemaName: string,
    name: string,
  ): Promise<{ is_unique: boolean; is_valid: boolean; definition: string } | undefined> => {
    const { rows } = await admin.query<{ is_unique: boolean; is_valid: boolean; definition: string }>(
      `SELECT i.indisunique AS is_unique, i.indisvalid AS is_valid, pg_get_indexdef(i.indexrelid) AS definition
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relname = $2`,
      [schemaName, name],
    );
    return rows[0];
  };

  /**
   * Two rows sharing the configured index's key but not the table's primary key, as two separate
   * statements: the second insert can only succeed while the index does not enforce uniqueness.
   */
  const duplicateKeyInserts = (
    table: string,
    version: 1 | 2,
    key: number,
    shared: 'resourceId' | 'status',
  ): { sql: string; params: unknown[] }[] => {
    const createdAtMs = START + key * 1000;
    const rows: SeedRow[] = [0, 1].map(index => ({
      version,
      workflowName: 'collision-workflow',
      runId: `${version === 1 ? 'v1' : 'v2'}-dupe-${key}-${index}`,
      resourceId: shared === 'resourceId' ? `collision-${key}` : `collision-${key}-${index}`,
      status: shared === 'status' ? 'collision-status' : index === 0 ? 'success' : 'failed',
      createdAtMs,
    }));
    return buildInserts(
      table,
      version === 1 ? V1_COLUMNS : V2_COLUMNS,
      version === 1 ? v1InsertRows(rows) : v2InsertRows(rows),
      1,
    );
  };

  const expectDuplicateKeyRejected = async (statements: { sql: string; params: unknown[] }[]) => {
    await admin.query(statements[0]!.sql, statements[0]!.params);
    await expect(admin.query(statements[1]!.sql, statements[1]!.params)).rejects.toMatchObject({ code: '23505' });
  };

  beforeAll(async () => {
    await admin.connect();
  });

  afterAll(async () => {
    for (const schemaName of schemas) {
      await admin.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    }
    await admin.end();
  });

  /** The three plain defaults this change adds, each claimed by a configured unique index. */
  const claimedDefaults: {
    label: string;
    table: string;
    columns: string[];
    version: 1 | 2;
    shared: 'resourceId' | 'status';
  }[] = [
    {
      label: 'v1 snapshot resource index',
      table: TABLE_WORKFLOW_SNAPSHOT,
      columns: ['resourceId', 'createdAt DESC'],
      version: 1,
      shared: 'resourceId',
    },
    {
      label: 'v2 runs resource index',
      table: TABLE_WORKFLOW_RUNS,
      columns: ['resourceId', 'createdAt DESC'],
      version: 2,
      shared: 'resourceId',
    },
    {
      label: 'v2 runs status index',
      table: TABLE_WORKFLOW_RUNS,
      columns: ['status', 'createdAt DESC'],
      version: 2,
      shared: 'status',
    },
  ];

  it.each(claimedDefaults)(
    'keeps a configured unique index unique when it claims the $label name',
    async ({ label, table, columns, version, shared }) => {
      const schemaName = freshSchema();
      const name = defaultName(schemaName, table, columns);
      const store = new PostgresStore({
        id: `collide-${label}`,
        connectionString,
        schemaName,
        indexes: [{ name, table, columns, unique: true }],
      });

      try {
        await store.init();

        const created = await catalogIndex(schemaName, name);
        expect(created?.is_unique).toBe(true);
        expect(created?.is_valid).toBe(true);

        await expectDuplicateKeyRejected(duplicateKeyInserts(`"${schemaName}".${table}`, version, 1, shared));
      } finally {
        await store.close();
      }
    },
    120_000,
  );

  it('fails loudly when an existing non-unique index blocks a configured unique index', async () => {
    const schemaName = freshSchema();
    const table = TABLE_WORKFLOW_RUNS;
    const columns = ['resourceId', 'createdAt DESC'];
    const name = defaultName(schemaName, table, columns);
    const qualified = `"${schemaName}".${table}`;

    // A database initialized before this change: the non-unique default exists and its rows already
    // contain duplicate keys. An older binary accepts both rows.
    const legacy = new PostgresStore({ id: 'collide-legacy', connectionString, schemaName });
    try {
      await legacy.init();
    } finally {
      await legacy.close();
    }
    const statements = duplicateKeyInserts(qualified, 2, 2, 'resourceId');
    await admin.query(statements[0]!.sql, statements[0]!.params);
    await admin.query(statements[1]!.sql, statements[1]!.params);
    expect((await catalogIndex(schemaName, name))?.is_unique).toBe(false);

    const store = new PostgresStore({
      id: 'collide-upgrade',
      connectionString,
      schemaName,
      indexes: [{ name, table, columns, unique: true }],
    });
    try {
      await expect(store.init()).rejects.toThrow(/non-unique/i);
    } finally {
      await store.close();
    }

    // The failure left the database alone: same index, same uniqueness, same rows.
    const after = await catalogIndex(schemaName, name);
    expect(after?.is_unique).toBe(false);
    expect(after?.is_valid).toBe(true);
    const rows = await admin.query<{ count: number }>(`SELECT COUNT(*)::int AS count FROM ${qualified}`);
    expect(rows.rows[0]?.count).toBe(2);
  }, 120_000);

  it('rejects a configured index that claims a default name with different keys', async () => {
    const schemaName = freshSchema();
    const name = defaultName(schemaName, TABLE_WORKFLOW_RUNS, ['resourceId', 'createdAt DESC']);
    const store = new PostgresStore({
      id: 'collide-incompatible',
      connectionString,
      schemaName,
      indexes: [{ name, table: TABLE_WORKFLOW_RUNS, columns: ['status', 'createdAt DESC'] }],
    });

    try {
      await expect(store.init()).rejects.toThrow(/does not match/i);
    } finally {
      await store.close();
    }

    // Nothing was created under the disputed name, so the operator can rename the configured index
    // and initialize again.
    expect(await catalogIndex(schemaName, name)).toBeUndefined();
  }, 120_000);

  it('rejects a configured index that claims the status-only expression index name', async () => {
    const schemaName = freshSchema();
    const name = workflowSnapshotStatusOnlyIndexName(schemaName);
    const store = new PostgresStore({
      id: 'collide-expression-incompatible',
      connectionString,
      schemaName,
      indexes: [{ name, table: TABLE_WORKFLOW_SNAPSHOT, columns: ['workflow_name', 'createdAt DESC'] }],
    });

    try {
      await expect(store.init()).rejects.toThrow(/does not match/i);
    } finally {
      await store.close();
    }
  }, 120_000);

  it('keeps the built-in status-only index when a configured index matches its definition', async () => {
    const schemaName = freshSchema();
    const name = workflowSnapshotStatusOnlyIndexName(schemaName);
    const columns = [`(snapshot ->> 'status')`, 'createdAt DESC'];
    const store = new PostgresStore({
      id: 'collide-expression',
      connectionString,
      schemaName,
      indexes: [{ name, table: TABLE_WORKFLOW_SNAPSHOT, columns }],
    });

    try {
      await store.init();

      // The built-in statement creates exactly the configured definition, so the index exists once,
      // as a plain expression index, instead of the initialization failing on a duplicate name.
      const created = await catalogIndex(schemaName, name);
      expect(created?.is_unique).toBe(false);
      expect(created?.is_valid).toBe(true);
      expect(created?.definition).toContain(`(snapshot ->> 'status'::text)`);
    } finally {
      await store.close();
    }
  }, 120_000);

  it('refuses a configured unique index that reuses the status-only expression index name', async () => {
    const schemaName = freshSchema();
    const name = workflowSnapshotStatusOnlyIndexName(schemaName);
    const columns = [`(snapshot ->> 'status')`, 'createdAt DESC'];
    const store = new PostgresStore({
      id: 'collide-expression-unique',
      connectionString,
      schemaName,
      indexes: [{ name, table: TABLE_WORKFLOW_SNAPSHOT, columns, unique: true }],
    });

    try {
      // The built-in statement cannot carry uniqueness, so a unique index under this name can never
      // be created: initialization reports that instead of leaving duplicates accepted.
      await expect(store.init()).rejects.toThrow(/cannot make unique/i);
    } finally {
      await store.close();
    }

    expect(await catalogIndex(schemaName, name)).toBeUndefined();
  }, 120_000);

  it('reconciles a configured unique index whose normalized default name overflows the limit', async () => {
    const schemaName = freshSchema('wf_idx_long_collision');
    const columns = ['resourceId', 'createdAt DESC'];
    const name = defaultName(schemaName, TABLE_WORKFLOW_SNAPSHOT, columns);

    // The schema prefix pushes the default name past 63 bytes, so init normalizes it with a hash.
    const plain = `${schemaNamePrefix(schemaName)}_mastra_workflow_snapshot_resourceid_createdat_idx`;
    expect(Buffer.byteLength(plain, 'utf-8')).toBeGreaterThan(63);
    expect(name).not.toBe(plain);
    expect(Buffer.byteLength(name, 'utf-8')).toBeLessThanOrEqual(63);

    const store = new PostgresStore({
      id: 'collide-long-schema',
      connectionString,
      schemaName,
      indexes: [{ name, table: TABLE_WORKFLOW_SNAPSHOT, columns, unique: true }],
    });

    try {
      await store.init();

      expect((await catalogIndex(schemaName, name))?.is_unique).toBe(true);
      await expectDuplicateKeyRejected(
        duplicateKeyInserts(`"${schemaName}".${TABLE_WORKFLOW_SNAPSHOT}`, 1, 4, 'resourceId'),
      );
    } finally {
      await store.close();
    }
  }, 120_000);

  it('keeps an existing custom unique index unchanged across repeated initialization', async () => {
    const schemaName = freshSchema();
    const name = `custom_unique_${randomUUID().replaceAll('-', '').slice(0, 8)}`;
    const columns = ['resourceId', 'createdAt DESC'];
    const indexes = [{ name, table: TABLE_WORKFLOW_RUNS, columns, unique: true }];

    for (const id of ['collide-custom-1', 'collide-custom-2']) {
      const store = new PostgresStore({ id, connectionString, schemaName, indexes });
      try {
        await store.init();
      } finally {
        await store.close();
      }
    }

    expect((await catalogIndex(schemaName, name))?.is_unique).toBe(true);
    await expectDuplicateKeyRejected(duplicateKeyInserts(`"${schemaName}".${TABLE_WORKFLOW_RUNS}`, 2, 5, 'resourceId'));
  }, 120_000);
});
