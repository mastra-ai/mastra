import { ErrorCategory, ErrorDomain, MastraError } from '@mastra/core/error';
import type {
  ClaimRunOwnershipInput,
  ClaimRunOwnershipResult,
  RenewRunOwnershipInput,
  RenewRunOwnershipResult,
  RunFence,
  RunOwnershipRecord,
  WorkflowRun,
  WorkflowRuns,
  StorageListWorkflowRunsInput,
  TABLE_NAMES,
  UpdateWorkflowStateOptions,
  PruneOptions,
  PruneResult,
  RetentionTablesDescriptor,
  TableRetentionPolicy,
} from '@mastra/core/storage';
import {
  createStorageErrorId,
  ensureDate,
  isRunFenceConflictError,
  isWorkflowStepConflictError,
  resolveRunFence,
  RUN_FENCING_TABLE_SCHEMAS,
  TABLE_WORKFLOW_RUN_OWNERS,
  TABLE_WORKFLOW_SNAPSHOT,
  TABLE_SCHEMAS,
  WorkflowsStorage,
  executeRetentionPrune,
  resolveRetentionTargets,
  retentionCutoffMs,
} from '@mastra/core/storage';
import type { StepResult, WorkflowRunState, WorkflowRunStatus } from '@mastra/core/workflows';
import { D1DB, resolveD1Config } from '../../db';
import type { D1DomainConfig } from '../../db';
import { assertRunFence, DB_NOW_MS, executeFenced, runFenceGuard } from '../../db/run-fencing';
import type { RunFenceCheck } from '../../db/run-fencing';
import { createSqlBuilder } from '../../sql-builder';
import type { SqlCondition, SqlParam } from '../../sql-builder';
import type { TransactionBody } from '../../transactions/plan';
import { WorkflowRunTransactions } from '../../transactions/workflow-runs';
import type { RunKey, StepGuards } from '../../transactions/workflow-runs';
import { isArrayOfRecords } from '../utils';

const RUN_OWNER_COLUMNS = `generation, ownerId, leaseExpiresAt, updatedAt, ${DB_NOW_MS} AS nowMs`;

/**
 * A run's first generation is the database clock, so a run claimed again after
 * its ownership record was pruned still gets a higher generation than its fence.
 */
const FIRST_GENERATION = `MAX(1, ${DB_NOW_MS})`;

/**
 * The snapshot fields a `listWorkflowRuns({ summary: true })` row carries, read in SQL so the
 * snapshot itself is never sent. One multi-path `json_extract` parses each snapshot once and
 * returns `[status, timestamp, parentWorkflowId, parentRunId]` as a JSON array.
 */
const SUMMARY_FIELDS_COLUMN = `CASE WHEN json_valid(snapshot) THEN json_extract(snapshot, '$.status', '$.timestamp', '$.parentWorkflow.workflowId', '$.parentWorkflow.runId') END AS summaryFields`;

/**
 * The reduced snapshot of a summary row from `SUMMARY_FIELDS_COLUMN`: `status` and `timestamp`
 * when set, and `parentWorkflow` only when both of its IDs are non-empty strings. A row whose
 * snapshot isn't valid JSON reduces to `{}`.
 */
function summarySnapshot(summaryFields: unknown): WorkflowRunState {
  const [status, timestamp, workflowId, runId] =
    typeof summaryFields === 'string' ? (JSON.parse(summaryFields) as unknown[]) : [];
  const snapshot: Record<string, unknown> = {};

  if (status !== null && status !== undefined) {
    snapshot.status = status;
  }

  if (timestamp !== null && timestamp !== undefined) {
    snapshot.timestamp = Number(timestamp);
  }

  if (typeof workflowId === 'string' && workflowId !== '' && typeof runId === 'string' && runId !== '') {
    snapshot.parentWorkflow = { workflowId, runId };
  }

  return snapshot as unknown as WorkflowRunState;
}

function toRunOwnershipRecord(runId: string, row: Record<string, unknown>): RunOwnershipRecord {
  const leaseExpiresAt = row.leaseExpiresAt === null ? null : Number(row.leaseExpiresAt);
  return {
    runId,
    generation: Number(row.generation),
    ownerId: String(row.ownerId),
    leaseExpiresAt: leaseExpiresAt === null ? null : new Date(leaseExpiresAt),
    live: leaseExpiresAt !== null && leaseExpiresAt > Number(row.nowMs),
    updatedAt: new Date(Number(row.updatedAt)),
  };
}

export class WorkflowsStorageD1 extends WorkflowsStorage {
  /**
   * Tables `prune()` can clean up. Run ownership records anchor on `updatedAt` (epoch ms), which every
   * claim, renewal and release refreshes, so a live execution's record is never
   * older than its renew interval.
   */
  static override readonly retentionTables: RetentionTablesDescriptor = {
    runOwnership: { table: TABLE_WORKFLOW_RUN_OWNERS, column: 'updatedAt', indexed: false, anchorType: 'epoch-ms' },
  };

  #db: D1DB;
  #transactions: WorkflowRunTransactions;
  #tables: { snapshots: string };
  /** Set once the snapshot table is seen with a `resourceId` column, which is never dropped. */
  #hasResourceIdColumn = false;

  constructor(config: D1DomainConfig) {
    super();
    this.#db = new D1DB(resolveD1Config(config));
    this.#tables = { snapshots: this.#db.getTableName(TABLE_WORKFLOW_SNAPSHOT) };
    this.#transactions = new WorkflowRunTransactions(this.#tables);
  }

  supportsGuardedSnapshotWrites(): boolean {
    return true;
  }

  // The rest needs `transact()`, which only the Workers binding provides. Over REST or a custom client, workflows keep
  // to whole snapshots.

  supportsConcurrentUpdates(): boolean {
    return this.#db.atomic;
  }

  override supportsWorkflowStepGuards(): boolean {
    return this.#db.atomic;
  }

  async init(): Promise<void> {
    await this.#db.createTable({ tableName: TABLE_WORKFLOW_SNAPSHOT, schema: TABLE_SCHEMAS[TABLE_WORKFLOW_SNAPSHOT] });
    await this.#db.createTable({
      tableName: TABLE_WORKFLOW_RUN_OWNERS as TABLE_NAMES,
      schema: RUN_FENCING_TABLE_SCHEMAS[TABLE_WORKFLOW_RUN_OWNERS],
    });
  }

  async prune(policies: Record<string, TableRetentionPolicy>, options?: PruneOptions): Promise<PruneResult[]> {
    const targets = resolveRetentionTargets({
      policies,
      descriptor: WorkflowsStorageD1.retentionTables,
      order: ['runOwnership'],
    });
    return executeRetentionPrune({
      domain: 'workflows',
      targets,
      options,
      cutoffFor: (target, now) => retentionCutoffMs(target.policy, now),
      deleteBatch: (_target, cutoff, limit) =>
        this.#db.pruneRunRows({
          tableName: TABLE_WORKFLOW_RUN_OWNERS as TABLE_NAMES,
          column: 'updatedAt',
          cutoff: Number(cutoff),
          limit,
        }),
    });
  }

  async dangerouslyClearAll(): Promise<void> {
    await this.#db.clearTable({ tableName: TABLE_WORKFLOW_SNAPSHOT });
    await this.#db.clearTable({ tableName: TABLE_WORKFLOW_RUN_OWNERS as TABLE_NAMES });
  }

  supportsRunFencing(): boolean {
    return true;
  }

  get #ownersTable(): string {
    return this.#db.getTableName(TABLE_WORKFLOW_RUN_OWNERS as TABLE_NAMES);
  }

  #runFenceCheck(fence: RunFence | undefined, runId: string, operation: string): RunFenceCheck | undefined {
    const resolved = resolveRunFence(this, fence, runId);
    return resolved && { claimsTable: this.#ownersTable, fence: resolved, operation };
  }

  async #readRunOwner(runId: string): Promise<RunOwnershipRecord | null> {
    const row = (await this.#db.executeQuery({
      sql: `SELECT ${RUN_OWNER_COLUMNS} FROM ${this.#ownersTable} WHERE runId = ?`,
      params: [runId],
      first: true,
    })) as Record<string, unknown> | null;
    return row ? toRunOwnershipRecord(runId, row) : null;
  }

  #ownershipError(operation: string, runId: string, error: unknown): MastraError {
    return new MastraError(
      {
        id: createStorageErrorId('CLOUDFLARE_D1', operation, 'FAILED'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.THIRD_PARTY,
        details: { runId },
      },
      error,
    );
  }

  // D1 has no interactive transactions, so each claim, renewal and release is
  // a single statement that judges the current claim and replaces it at once.
  // Racing claimers resolve one at a time; a statement that writes no row
  // lost, and the follow-up read reports the claim that beat it.

  async claimRunOwnership({
    runId,
    ownerId,
    leaseMs,
    force,
    expectedGeneration,
  }: ClaimRunOwnershipInput): Promise<ClaimRunOwnershipResult> {
    const notLive = `(leaseExpiresAt IS NULL OR leaseExpiresAt <= ${DB_NOW_MS})`;
    let statement: { sql: string; params: SqlParam[] };
    if (expectedGeneration === undefined) {
      statement = {
        sql: `INSERT INTO ${this.#ownersTable} (runId, generation, ownerId, leaseExpiresAt, updatedAt)
          VALUES (?, ${FIRST_GENERATION}, ?, ${DB_NOW_MS} + ?, ${DB_NOW_MS})
          ON CONFLICT(runId) DO UPDATE SET
            generation = generation + 1,
            ownerId = excluded.ownerId,
            leaseExpiresAt = excluded.leaseExpiresAt,
            updatedAt = excluded.updatedAt
          ${force ? '' : `WHERE ${notLive}`}`,
        params: [runId, ownerId, leaseMs],
      };
    } else if (expectedGeneration === 0) {
      // Generation 0 means the run was never claimed: only a first claim matches.
      statement = {
        sql: `INSERT INTO ${this.#ownersTable} (runId, generation, ownerId, leaseExpiresAt, updatedAt)
          VALUES (?, ${FIRST_GENERATION}, ?, ${DB_NOW_MS} + ?, ${DB_NOW_MS})
          ON CONFLICT(runId) DO NOTHING`,
        params: [runId, ownerId, leaseMs],
      };
    } else {
      statement = {
        sql: `UPDATE ${this.#ownersTable}
          SET generation = generation + 1, ownerId = ?, leaseExpiresAt = ${DB_NOW_MS} + ?, updatedAt = ${DB_NOW_MS}
          WHERE runId = ? AND generation = ?${force ? '' : ` AND ${notLive}`}`,
        params: [ownerId, leaseMs, runId, expectedGeneration],
      };
    }

    try {
      const rows = (await this.#db.executeQuery({
        sql: `${statement.sql} RETURNING ${RUN_OWNER_COLUMNS}`,
        params: statement.params,
      })) as Record<string, unknown>[];
      const claimed = rows[0];
      if (claimed) return { acquired: true, record: toRunOwnershipRecord(runId, claimed) };
      return { acquired: false, record: await this.#readRunOwner(runId) };
    } catch (error) {
      throw this.#ownershipError('CLAIM_RUN_OWNERSHIP', runId, error);
    }
  }

  async renewRunOwnership({ leaseMs, ...fence }: RenewRunOwnershipInput): Promise<RenewRunOwnershipResult> {
    try {
      const rows = (await this.#db.executeQuery({
        sql: `UPDATE ${this.#ownersTable} SET leaseExpiresAt = ${DB_NOW_MS} + ?, updatedAt = ${DB_NOW_MS}
          WHERE runId = ? AND generation = ? AND ownerId = ? AND leaseExpiresAt IS NOT NULL
          RETURNING ${RUN_OWNER_COLUMNS}`,
        params: [leaseMs, fence.runId, fence.generation, fence.ownerId],
      })) as Record<string, unknown>[];
      const renewed = rows[0];
      if (renewed) return { renewed: true, record: toRunOwnershipRecord(fence.runId, renewed) };
      return { renewed: false, record: await this.#readRunOwner(fence.runId) };
    } catch (error) {
      throw this.#ownershipError('RENEW_RUN_OWNERSHIP', fence.runId, error);
    }
  }

  async releaseRunOwnership(fence: RunFence): Promise<boolean> {
    try {
      const rows = (await this.#db.executeQuery({
        sql: `UPDATE ${this.#ownersTable} SET leaseExpiresAt = NULL, updatedAt = ${DB_NOW_MS}
          WHERE runId = ? AND generation = ? AND ownerId = ?
          RETURNING runId`,
        params: [fence.runId, fence.generation, fence.ownerId],
      })) as Record<string, unknown>[];
      return rows.length > 0;
    } catch (error) {
      throw this.#ownershipError('RELEASE_RUN_OWNERSHIP', fence.runId, error);
    }
  }

  async getRunOwnership({ runId }: { runId: string }): Promise<RunOwnershipRecord | null> {
    try {
      return await this.#readRunOwner(runId);
    } catch (error) {
      throw this.#ownershipError('GET_RUN_OWNERSHIP', runId, error);
    }
  }

  /** Runs a transaction body for one run, wrapping what storage throws. */
  async #transact<T>(
    operation: string,
    { workflowName, runId }: RunKey,
    check: RunFenceCheck | undefined,
    body: () => TransactionBody<T>,
  ): Promise<T> {
    try {
      return await this.#db.transact(check, body);
    } catch (error) {
      if (isRunFenceConflictError(error) || isWorkflowStepConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('CLOUDFLARE_D1', operation, 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          text: error instanceof Error ? error.message : String(error),
          details: { workflowName, runId },
        },
        error,
      );
    }
  }

  async updateWorkflowResults({
    fence,
    ...args
  }: RunKey &
    StepGuards & {
      stepId: string;
      result: StepResult<any, any, any, any>;
      requestContext: Record<string, any>;
      state?: Record<string, any>;
      fence?: RunFence;
    }): Promise<Record<string, StepResult<any, any, any, any>>> {
    const check = this.#runFenceCheck(fence, args.runId, 'updateWorkflowResults');
    return this.#transact('UPDATE_WORKFLOW_RESULTS', args, check, () => this.#transactions.updateSnapshotResults(args));
  }

  async updateWorkflowState({
    opts,
    fence,
    ...run
  }: RunKey & {
    opts: UpdateWorkflowStateOptions;
    fence?: RunFence;
  }): Promise<WorkflowRunState | undefined> {
    const check = this.#runFenceCheck(fence, run.runId, 'updateWorkflowState');
    return this.#transact('UPDATE_WORKFLOW_STATE', run, check, () => this.#transactions.updateSnapshotState(run, opts));
  }

  async persistWorkflowSnapshot({
    workflowName,
    runId,
    resourceId,
    snapshot,
    createdAt,
    updatedAt,
    fence,
    expectedStatus,
    expectedLastTriggerEventId,
    requireStoredRun,
  }: {
    workflowName: string;
    runId: string;
    resourceId?: string;
    snapshot: WorkflowRunState;
    createdAt?: Date;
    updatedAt?: Date;
    fence?: RunFence;
    expectedStatus?: WorkflowRunStatus | WorkflowRunStatus[];
    expectedLastTriggerEventId?: string | null;
    requireStoredRun?: boolean;
  }): Promise<boolean> {
    const { snapshots } = this.#tables;
    const now = new Date().toISOString();
    const check = this.#runFenceCheck(fence, runId, 'persistWorkflowSnapshot');

    this.logger.debug('Persisting workflow snapshot', { workflowName, runId });

    try {
      const insertGuards = [runFenceGuard(check)].filter(guard => guard !== undefined);
      if (requireStoredRun) {
        insertGuards.push({
          sql: `EXISTS (SELECT 1 FROM ${snapshots} WHERE workflow_name = ? AND run_id = ?)`,
          params: [workflowName, runId],
        });
      }
      // These sit on the conflict update, so the stored run is checked in the statement that overwrites it. An
      // explicit empty list matches no status.
      const updateGuards: SqlCondition[] = [];
      const stored = (path: string) =>
        `(CASE WHEN json_valid(${snapshots}.snapshot) THEN json_extract(${snapshots}.snapshot, '${path}') END)`;
      if (expectedStatus !== undefined) {
        updateGuards.push({
          sql: `${stored('$.status')} IN (SELECT value FROM json_each(?))`,
          params: [JSON.stringify([expectedStatus].flat())],
        });
      }
      if (expectedLastTriggerEventId !== undefined) {
        updateGuards.push({
          sql: `${stored('$.appliedTriggerEventIds[#-1]')} IS ?`,
          params: [expectedLastTriggerEventId],
        });
      }
      const all = (guards: SqlCondition[]) => guards.map(({ sql }) => sql).join(' AND ') || '1';
      const rows = await this.#db.executeQuery({
        sql: `INSERT INTO ${snapshots} (workflow_name, run_id, resourceId, snapshot, createdAt, updatedAt)
          SELECT ?, ?, ?, ?, ?, ? WHERE ${all(insertGuards)}
          ON CONFLICT(workflow_name, run_id) DO UPDATE SET
            resourceId = COALESCE(excluded.resourceId, ${snapshots}.resourceId),
            snapshot = excluded.snapshot, updatedAt = excluded.updatedAt
          WHERE ${all(updateGuards)}
          RETURNING 1 AS written`,
        params: [
          workflowName,
          runId,
          resourceId ?? null,
          JSON.stringify(snapshot),
          createdAt?.toISOString() ?? now,
          updatedAt?.toISOString() ?? now,
          ...insertGuards.flatMap(({ params }) => params),
          ...updateGuards.flatMap(({ params }) => params),
        ],
      });
      const written = Array.isArray(rows) && rows.length > 0;
      if (!written && check) {
        await assertRunFence(this.#db, check);
      }
      return written;
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('CLOUDFLARE_D1', 'PERSIST_WORKFLOW_SNAPSHOT', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          text: `Failed to persist workflow snapshot: ${error instanceof Error ? error.message : String(error)}`,
          details: { workflowName, runId },
        },
        error,
      );
    }
  }

  async loadWorkflowRunStatus({
    workflowName,
    runId,
  }: {
    workflowName: string;
    runId: string;
  }): Promise<WorkflowRunStatus | null> {
    try {
      const row = await this.#db.executeQuery({
        sql: `SELECT CASE WHEN json_valid(snapshot) THEN json_extract(snapshot, '$.status') END AS status FROM ${this.#db.getTableName(TABLE_WORKFLOW_SNAPSHOT)} WHERE workflow_name = ? AND run_id = ?`,
        params: [workflowName, runId],
        first: true,
      });
      const status: unknown = row && !Array.isArray(row) ? row.status : undefined;
      return (status ?? null) as WorkflowRunStatus | null;
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('CLOUDFLARE_D1', 'LOAD_WORKFLOW_RUN_STATUS', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { workflowName, runId },
        },
        error,
      );
    }
  }

  async loadWorkflowSnapshot(params: { workflowName: string; runId: string }): Promise<WorkflowRunState | null> {
    const { workflowName, runId } = params;

    this.logger.debug('Loading workflow snapshot', { workflowName, runId });

    try {
      const d = await this.#db.load<{ snapshot: unknown }>({
        tableName: TABLE_WORKFLOW_SNAPSHOT,
        keys: {
          workflow_name: workflowName,
          run_id: runId,
        },
      });

      return d ? (d.snapshot as WorkflowRunState) : null;
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('CLOUDFLARE_D1', 'LOAD_WORKFLOW_SNAPSHOT', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          text: `Failed to load workflow snapshot: ${error instanceof Error ? error.message : String(error)}`,
          details: { workflowName, runId },
        },
        error,
      );
    }
  }

  /**
   * Maps a row to a workflow run. With `summary`, the row has `summaryFields` instead of the
   * snapshot.
   */
  private parseWorkflowRun(row: any, { summary }: { summary?: boolean } = {}): WorkflowRun {
    let parsedSnapshot: WorkflowRunState | string = summary ? summarySnapshot(row.summaryFields) : row.snapshot;
    if (typeof parsedSnapshot === 'string') {
      try {
        parsedSnapshot = JSON.parse(row.snapshot as string) as WorkflowRunState;
      } catch (e) {
        // If parsing fails, return the raw snapshot string
        this.logger.warn(`Failed to parse snapshot for workflow ${row.workflow_name}: ${e}`);
      }
    }

    return {
      workflowName: row.workflow_name,
      runId: row.run_id,
      snapshot: parsedSnapshot,
      createdAt: ensureDate(row.createdAt)!,
      updatedAt: ensureDate(row.updatedAt)!,
      resourceId: row.resourceId,
    };
  }

  /**
   * Rewrites the listing's `SELECT *` to the summary columns. The SQL builder only selects plain
   * column names, so the JSON expressions go in here. A table created before `resourceId` existed
   * is listed without that column, as `SELECT *` lists it.
   */
  async #summarySql(tableName: string, selectAllSql: string): Promise<string> {
    if (!selectAllSql.startsWith('SELECT *')) {
      throw new Error(`Expected the workflow run listing to start with "SELECT *": ${selectAllSql}`);
    }

    if (!this.#hasResourceIdColumn) {
      this.#hasResourceIdColumn = await this.#db.hasColumn(tableName, 'resourceId');
    }

    const columns = ['workflow_name', 'run_id', 'createdAt', 'updatedAt', SUMMARY_FIELDS_COLUMN];
    if (this.#hasResourceIdColumn) {
      columns.push('resourceId');
    }

    return `SELECT ${columns.join(', ')}${selectAllSql.slice('SELECT *'.length)}`;
  }

  /**
   * Lists runs newest first, with optional filters and pagination. With `summary`, each run's
   * snapshot holds only `status`, `timestamp` and `parentWorkflow`.
   */
  async listWorkflowRuns({
    workflowName,
    fromDate,
    toDate,
    page,
    perPage,
    resourceId,
    status,
    summary,
  }: StorageListWorkflowRunsInput = {}): Promise<WorkflowRuns> {
    const fullTableName = this.#db.getTableName(TABLE_WORKFLOW_SNAPSHOT);
    try {
      const builder = createSqlBuilder().select().from(fullTableName);
      const countBuilder = createSqlBuilder().count().from(fullTableName);

      if (workflowName) builder.whereAnd('workflow_name = ?', workflowName);
      if (status) {
        builder.whereAnd("CASE WHEN json_valid(snapshot) THEN json_extract(snapshot, '$.status') END = ?", status);
        countBuilder.whereAnd("CASE WHEN json_valid(snapshot) THEN json_extract(snapshot, '$.status') END = ?", status);
      }
      if (resourceId) {
        const hasResourceId = await this.#db.hasColumn(fullTableName, 'resourceId');
        if (hasResourceId) {
          builder.whereAnd('resourceId = ?', resourceId);
          countBuilder.whereAnd('resourceId = ?', resourceId);
        } else {
          this.logger.warn(`[${fullTableName}] resourceId column not found. Skipping resourceId filter.`);
        }
      }
      if (fromDate) {
        builder.whereAnd('createdAt >= ?', fromDate instanceof Date ? fromDate.toISOString() : fromDate);
        countBuilder.whereAnd('createdAt >= ?', fromDate instanceof Date ? fromDate.toISOString() : fromDate);
      }
      if (toDate) {
        builder.whereAnd('createdAt <= ?', toDate instanceof Date ? toDate.toISOString() : toDate);
        countBuilder.whereAnd('createdAt <= ?', toDate instanceof Date ? toDate.toISOString() : toDate);
      }

      builder.orderBy('createdAt', 'DESC');
      if (typeof perPage === 'number' && typeof page === 'number') {
        const offset = page * perPage;
        builder.limit(perPage);
        builder.offset(offset);
      }

      const { sql: selectAllSql, params } = builder.build();
      const sql = summary ? await this.#summarySql(fullTableName, selectAllSql) : selectAllSql;

      let total = 0;

      if (perPage !== undefined && page !== undefined) {
        const { sql: countSql, params: countParams } = countBuilder.build();
        const countResult = await this.#db.executeQuery({
          sql: countSql,
          params: countParams,
          first: true,
        });
        total = Number((countResult as Record<string, any>)?.count ?? 0);
      }

      const results = await this.#db.executeQuery({ sql, params });
      const runs = (isArrayOfRecords(results) ? results : []).map((row: any) =>
        this.parseWorkflowRun(row, { summary }),
      );
      return { runs, total: total || runs.length };
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('CLOUDFLARE_D1', 'LIST_WORKFLOW_RUNS', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          text: `Failed to retrieve workflow runs: ${error instanceof Error ? error.message : String(error)}`,
          details: {
            workflowName: workflowName ?? '',
            resourceId: resourceId ?? '',
          },
        },
        error,
      );
    }
  }

  async getWorkflowRunById({
    runId,
    workflowName,
  }: {
    runId: string;
    workflowName?: string;
  }): Promise<WorkflowRun | null> {
    const fullTableName = this.#db.getTableName(TABLE_WORKFLOW_SNAPSHOT);
    try {
      const conditions: string[] = [];
      const params: SqlParam[] = [];
      if (runId) {
        conditions.push('run_id = ?');
        params.push(runId);
      }
      if (workflowName) {
        conditions.push('workflow_name = ?');
        params.push(workflowName);
      }
      const whereClause = conditions.length > 0 ? 'WHERE ' + conditions.join(' AND ') : '';
      const sql = `SELECT * FROM ${fullTableName} ${whereClause} ORDER BY createdAt DESC LIMIT 1`;
      const result = await this.#db.executeQuery({ sql, params, first: true });
      if (!result) return null;
      return this.parseWorkflowRun(result);
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('CLOUDFLARE_D1', 'GET_WORKFLOW_RUN_BY_ID', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          text: `Failed to retrieve workflow run by ID: ${error instanceof Error ? error.message : String(error)}`,
          details: { runId, workflowName: workflowName ?? '' },
        },
        error,
      );
    }
  }

  async deleteWorkflowRunById({
    runId,
    workflowName,
    fence,
  }: {
    runId: string;
    workflowName: string;
    fence?: RunFence;
  }): Promise<void> {
    const fullTableName = this.#db.getTableName(TABLE_WORKFLOW_SNAPSHOT);
    const check = this.#runFenceCheck(fence, runId, 'deleteWorkflowRunById');
    try {
      const query = createSqlBuilder()
        .delete(fullTableName)
        .where('workflow_name = ?', workflowName)
        .andWhere('run_id = ?', runId);
      const guard = runFenceGuard(check);
      if (guard) query.andWhere(guard.sql, ...guard.params);
      await executeFenced(this.#db, check, query.build());
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('CLOUDFLARE_D1', 'DELETE_WORKFLOW_RUN_BY_ID', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          text: `Failed to delete workflow run by ID: ${error instanceof Error ? error.message : String(error)}`,
          details: { runId, workflowName },
        },
        error,
      );
    }
  }
}
