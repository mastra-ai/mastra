import { restoreToolArgsOrder, saveToolArgsOrder } from '@internal/core/tool-args-order';
import { ErrorCategory, ErrorDomain, MastraError } from '@mastra/core/error';
import {
  TABLE_WORKFLOW_SNAPSHOT,
  TABLE_SCHEMAS,
  TABLE_WORKFLOW_RUN_OWNERS,
  RUN_FENCING_TABLE_SCHEMAS,
  WorkflowsStorage,
  assertWorkflowStepGuard,
  createStorageErrorId,
  hasErrorCode,
  normalizePerPage,
  matchesExpectedWorkflowStatus,
  matchesRunFence,
  isRunFenceConflictError,
  isWorkflowStepConflictError,
  resolveRunFence,
  executeRetentionPrune,
  resolveRetentionTargets,
  retentionCutoffMs,
} from '@mastra/core/storage';
import type {
  ClaimRunOwnershipInput,
  ClaimRunOwnershipResult,
  CreateIndexOptions,
  RenewRunOwnershipInput,
  RenewRunOwnershipResult,
  RunFence,
  RunOwnershipRecord,
  StorageListWorkflowRunsInput,
  TABLE_NAMES,
  UpdateWorkflowStateOptions,
  WorkflowRun,
  WorkflowRuns,
  PruneOptions,
  PruneResult,
  RetentionTablesDescriptor,
  TableRetentionPolicy,
  WorkflowStepCompletionGuard,
  WorkflowStepStartGuard,
} from '@mastra/core/storage';
import type { StepResult, WorkflowRunState, WorkflowRunStatus } from '@mastra/core/workflows';
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { assertRunFence, claimTransaction, DB_NOW_MS, inTransaction, withRunFence } from '../../db/run-fencing';
import type { Queryable } from '../../db/run-fencing';
import type { StoreOperationsMySQL } from '../operations';
import { generateTableSQL } from '../operations';
import { formatTableName, parseDateTime, quoteIdentifier, transformToSqlValue } from '../utils';

const WORKFLOW_SNAPSHOT_STATUS_INDEX = 'mastra_workflow_snapshot_name_status_createdat_idx';
const WORKFLOW_SNAPSHOT_STATUS_COLUMN = 'snapshot_status';

/**
 * Column and index for the status filter in `listWorkflowRuns()`, which run recovery repeats on a timer.
 * MySQL matches that filter to the column's expression, so keep the two in step.
 *
 * An index directly on the expression would block every write to the table while it builds. Adding the
 * column first avoids that, and `LOCK=NONE` makes MySQL refuse rather than block. `INVISIBLE` keeps the
 * column out of `SELECT *` and needs MySQL 8.0.23+.
 */
const WORKFLOW_SNAPSHOT_STATUS_COLUMN_SQL = `ALTER TABLE ${formatTableName(TABLE_WORKFLOW_SNAPSHOT)} ADD COLUMN ${quoteIdentifier(WORKFLOW_SNAPSHOT_STATUS_COLUMN, 'column name')} VARCHAR(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin GENERATED ALWAYS AS (CAST(${quoteIdentifier('snapshot', 'column name')}->>'$.status' AS CHAR(32) CHARACTER SET utf8mb4) COLLATE utf8mb4_bin) VIRTUAL INVISIBLE, ALGORITHM=INSTANT`;
const WORKFLOW_SNAPSHOT_STATUS_INDEX_SQL = `CREATE INDEX ${quoteIdentifier(WORKFLOW_SNAPSHOT_STATUS_INDEX, 'index name')} ON ${formatTableName(TABLE_WORKFLOW_SNAPSHOT)} (${quoteIdentifier('workflow_name', 'column name')}, ${quoteIdentifier(WORKFLOW_SNAPSHOT_STATUS_COLUMN, 'column name')}, ${quoteIdentifier('createdAt', 'column name')}) ALGORITHM=INPLACE LOCK=NONE`;

const DUPLICATE_KEY_ERROR_CODES = new Set([1062, 'ER_DUP_ENTRY']);

interface WorkflowRow {
  workflow_name: string;
  run_id: string;
  resourceId: string | null;
  snapshot: string | WorkflowRunState;
  createdAt: Date | string;
  updatedAt: Date | string;
}

function parseSnapshot(snapshot: string | WorkflowRunState): WorkflowRunState | string {
  if (typeof snapshot === 'string') {
    try {
      return restoreToolArgsOrder(JSON.parse(snapshot) as WorkflowRunState);
    } catch {
      return snapshot;
    }
  }
  return restoreToolArgsOrder(snapshot);
}

/** MySQL's JSON type reorders keys, so tool call arguments are saved with their key order. */
const toSnapshotJson = (snapshot: WorkflowRunState) => JSON.stringify(snapshot, saveToolArgsOrder);

const RUN_OWNERS_TABLE = formatTableName(TABLE_WORKFLOW_RUN_OWNERS as TABLE_NAMES);
const RUN_ID = quoteIdentifier('runId', 'column name');
const OWNER_ID = quoteIdentifier('ownerId', 'column name');
const LEASE_EXPIRES_AT = quoteIdentifier('leaseExpiresAt', 'column name');
const UPDATED_AT = quoteIdentifier('updatedAt', 'column name');
const RUN_OWNER_COLUMNS = `generation, ${OWNER_ID} AS ownerId, ${LEASE_EXPIRES_AT} AS leaseExpiresAt, ${UPDATED_AT} AS updatedAt, ${DB_NOW_MS} AS nowMs`;
/** Run ids per query in `getRunOwnerships`, keeping each prepared statement small. */
const RUN_OWNERSHIP_BATCH_SIZE = 500;

function toRunOwnershipRecord(runId: string, row: RowDataPacket): RunOwnershipRecord {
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

async function readRunOwner(q: Queryable, runId: string): Promise<RunOwnershipRecord | null> {
  const [rows] = await q.execute<RowDataPacket[]>(
    `SELECT ${RUN_OWNER_COLUMNS} FROM ${RUN_OWNERS_TABLE} WHERE ${RUN_ID} = ?`,
    [runId],
  );
  return rows[0] ? toRunOwnershipRecord(runId, rows[0]) : null;
}

const SUMMARY_WORKFLOW_ID_SQL = `JSON_EXTRACT(snapshot, '$.parentWorkflow.workflowId')`;
const SUMMARY_RUN_ID_SQL = `JSON_EXTRACT(snapshot, '$.parentWorkflow.runId')`;

/**
 * The summary snapshot `listWorkflowRuns({ summary: true })` returns: `status` and `timestamp`
 * when set, and `parentWorkflow` with only its `workflowId` and `runId` when both are non-empty
 * strings. Only these paths are read, so `context` is never sent. JSON_OBJECT() keeps a SQL NULL
 * as a JSON null, and merge-patching `{}` with it drops those keys. The snapshot column is JSON,
 * stored parsed, so each JSON_EXTRACT reads it without parsing it again.
 */
const SUMMARY_SNAPSHOT_SQL = `JSON_MERGE_PATCH('{}', JSON_OBJECT(
    'status', JSON_EXTRACT(snapshot, '$.status'),
    'timestamp', JSON_EXTRACT(snapshot, '$.timestamp'),
    'parentWorkflow', CASE WHEN JSON_TYPE(${SUMMARY_WORKFLOW_ID_SQL}) = 'STRING' AND JSON_TYPE(${SUMMARY_RUN_ID_SQL}) = 'STRING'
        AND JSON_UNQUOTE(${SUMMARY_WORKFLOW_ID_SQL}) <> '' AND JSON_UNQUOTE(${SUMMARY_RUN_ID_SQL}) <> ''
      THEN JSON_OBJECT('workflowId', ${SUMMARY_WORKFLOW_ID_SQL}, 'runId', ${SUMMARY_RUN_ID_SQL}) END))`;

function mapWorkflowRow(row: WorkflowRow): WorkflowRun {
  return {
    workflowName: row.workflow_name,
    runId: row.run_id,
    resourceId: row.resourceId ?? undefined,
    snapshot: parseSnapshot(row.snapshot),
    createdAt: parseDateTime(row.createdAt) ?? new Date(),
    updatedAt: parseDateTime(row.updatedAt) ?? new Date(),
  };
}

/**
 * A step result written by a guarded continuation: the given result, keeping the stored
 * metadata it doesn't override, and marked so the continuation doesn't start again.
 */
function continuedResult(
  stored: { metadata?: Record<string, any> } | undefined,
  given: StepResult<any, any, any, any>,
): StepResult<any, any, any, any> {
  return { ...given, metadata: { ...stored?.metadata, ...given.metadata, __continuationStarted: true } };
}

/**
 * The predecessor result a start guard retires along with the step it starts: only while the
 * stored predecessor is still the successful occurrence the guard continues from.
 */
function retiredPreviousStep(
  context: WorkflowRunState['context'],
  stepId: string,
  startGuard: WorkflowStepStartGuard | undefined,
): [string, StepResult<any, any, any, any>] | undefined {
  const previous = startGuard?.previousStep;
  if (!previous || previous.stepId === stepId) return undefined;
  const stored = context[previous.stepId] as StepResult<any, any, any, any> | undefined;
  if (stored?.status !== 'success' || stored.metadata?.startedBy !== previous.eventId) return undefined;
  return [previous.stepId, continuedResult(stored, previous.result)];
}

export class WorkflowsMySQL extends WorkflowsStorage {
  private operations: StoreOperationsMySQL;
  private pool: Pool;
  #skipDefaultIndexes?: boolean;
  #indexes?: CreateIndexOptions[];

  /** Tables managed by this domain */
  static readonly MANAGED_TABLES = [TABLE_WORKFLOW_SNAPSHOT] as const;

  /**
   * Tables `prune()` can clean up. Run ownership rows anchor on `updatedAt` (epoch ms), which every
   * claim, renewal and release refreshes, so a live execution's row is never
   * older than its renew interval.
   */
  static override readonly retentionTables: RetentionTablesDescriptor = {
    workflowSnapshot: { table: TABLE_WORKFLOW_SNAPSHOT, column: 'updatedAt', indexed: true },
    runOwnership: { table: TABLE_WORKFLOW_RUN_OWNERS, column: 'updatedAt', indexed: false, anchorType: 'epoch-ms' },
  };

  /**
   * Returns default index definitions for the workflows domain tables.
   * The status index is on an expression, which these can't describe, so it is created separately.
   */
  static getDefaultIndexDefs(_prefix: string = ''): CreateIndexOptions[] {
    return [];
  }

  /**
   * Exports DDL statements for all managed tables.
   */
  static getExportDDL(): string[] {
    return [
      generateTableSQL({
        tableName: TABLE_WORKFLOW_SNAPSHOT,
        schema: TABLE_SCHEMAS[TABLE_WORKFLOW_SNAPSHOT],
        compositePrimaryKey: ['workflow_name', 'run_id'],
      }),
      `${WORKFLOW_SNAPSHOT_STATUS_COLUMN_SQL};`,
      `${WORKFLOW_SNAPSHOT_STATUS_INDEX_SQL};`,
      generateTableSQL({
        tableName: TABLE_WORKFLOW_RUN_OWNERS as TABLE_NAMES,
        schema: RUN_FENCING_TABLE_SCHEMAS[TABLE_WORKFLOW_RUN_OWNERS],
      }),
    ];
  }

  constructor({
    operations,
    pool,
    skipDefaultIndexes,
    indexes,
  }: {
    operations: StoreOperationsMySQL;
    pool: Pool;
    skipDefaultIndexes?: boolean;
    indexes?: CreateIndexOptions[];
  }) {
    super();
    this.operations = operations;
    this.pool = pool;
    this.#skipDefaultIndexes = skipDefaultIndexes;
    this.#indexes = indexes?.filter(idx => (WorkflowsMySQL.MANAGED_TABLES as readonly string[]).includes(idx.table));
  }

  supportsGuardedSnapshotWrites(): boolean {
    return true;
  }

  supportsConcurrentUpdates(): boolean {
    return true;
  }

  supportsGuardedRunDeletes(): boolean {
    return true;
  }

  supportsWorkflowStepGuards(): boolean {
    return true;
  }

  /**
   * Returns default index definitions for the workflows domain tables.
   */
  getDefaultIndexDefinitions(): CreateIndexOptions[] {
    return WorkflowsMySQL.getDefaultIndexDefs('');
  }

  /**
   * Creates default indexes for optimal query performance.
   */
  async createDefaultIndexes(): Promise<void> {
    if (this.#skipDefaultIndexes) return;
    await this.operations.createIndexOnGeneratedColumn({
      name: WORKFLOW_SNAPSHOT_STATUS_INDEX,
      table: TABLE_WORKFLOW_SNAPSHOT,
      columnSql: WORKFLOW_SNAPSHOT_STATUS_COLUMN_SQL,
      indexSql: WORKFLOW_SNAPSHOT_STATUS_INDEX_SQL,
    });
  }

  /**
   * Creates custom user-defined indexes for this domain's tables.
   */
  async createCustomIndexes(): Promise<void> {
    if (!this.#indexes || this.#indexes.length === 0) return;
    for (const indexDef of this.#indexes) {
      await this.operations.createIndex(indexDef);
    }
  }

  async init(): Promise<void> {
    const schema = TABLE_SCHEMAS[TABLE_WORKFLOW_SNAPSHOT];
    await this.operations.createTable({ tableName: TABLE_WORKFLOW_SNAPSHOT, schema });
    await this.operations.alterTable({
      tableName: TABLE_WORKFLOW_SNAPSHOT,
      schema,
      ifNotExists: ['resourceId'],
    });
    await this.operations.createTable({
      tableName: TABLE_WORKFLOW_RUN_OWNERS as TABLE_NAMES,
      schema: RUN_FENCING_TABLE_SCHEMAS[TABLE_WORKFLOW_RUN_OWNERS],
    });
    await this.createDefaultIndexes();
    await this.createCustomIndexes();
  }

  /**
   * Creates the updatedAt index each pruned table needs so a bounded delete can find its rows
   * without a full scan. Built on the prune path, not init, so only deployments that set
   * retention pay for it. Best effort: a failure is logged and pruning proceeds.
   */
  private async ensureRetentionIndexes(policies: Record<string, TableRetentionPolicy>): Promise<void> {
    for (const [key, entry] of Object.entries(WorkflowsMySQL.retentionTables)) {
      if (!entry.indexed || !policies[key]) continue;
      try {
        await this.operations.createIndex({
          name: `mastra_${key}_retention_idx`,
          table: entry.table as TABLE_NAMES,
          columns: [entry.column],
        });
      } catch (error) {
        this.logger?.warn?.(`Failed to create retention index for ${entry.table}:`, error);
      }
    }
  }

  async prune(policies: Record<string, TableRetentionPolicy>, options?: PruneOptions): Promise<PruneResult[]> {
    await this.ensureRetentionIndexes(policies);
    const targets = resolveRetentionTargets({
      policies,
      descriptor: WorkflowsMySQL.retentionTables,
      order: ['workflowSnapshot', 'runOwnership'],
    });
    return executeRetentionPrune({
      domain: 'workflows',
      targets,
      options,
      // Snapshot updatedAt holds UTC DATETIME strings; run ownership holds epoch ms.
      cutoffFor: (target, now) => {
        const cutoff = retentionCutoffMs(target.policy, now);
        return target.anchorType === 'epoch-ms' ? cutoff : (transformToSqlValue(new Date(cutoff)) as string);
      },
      deleteBatch: (target, cutoff, limit) =>
        this.operations.pruneBatch({ tableName: target.table as TABLE_NAMES, column: target.column, cutoff, limit }),
    });
  }

  async dangerouslyClearAll(): Promise<void> {
    await this.pool.execute(`DELETE FROM ${formatTableName(TABLE_WORKFLOW_SNAPSHOT)}`);
    await this.pool.execute(`DELETE FROM ${RUN_OWNERS_TABLE}`);
  }

  supportsRunFencing(): boolean {
    return true;
  }

  #ownershipError(operation: string, runId: string, error: unknown): MastraError {
    return new MastraError(
      {
        id: createStorageErrorId('MYSQL', operation, 'FAILED'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.THIRD_PARTY,
        details: { runId },
      },
      error,
    );
  }

  async claimRunOwnership({
    runId,
    ownerId,
    leaseMs,
    force,
    expectedGeneration,
  }: ClaimRunOwnershipInput): Promise<ClaimRunOwnershipResult> {
    try {
      return await claimTransaction(this.pool, async connection => {
        const [existing] = await connection.execute<RowDataPacket[]>(
          `SELECT generation FROM ${RUN_OWNERS_TABLE} WHERE ${RUN_ID} = ? FOR UPDATE`,
          [runId],
        );
        if (existing.length === 0) {
          if (expectedGeneration !== undefined && expectedGeneration !== 0) {
            return { acquired: false, record: null };
          }
          // A run's first generation is the database clock, so a run claimed
          // again after its record was pruned still gets a higher generation.
          await connection.execute(
            `INSERT INTO ${RUN_OWNERS_TABLE} (${RUN_ID}, generation, ${OWNER_ID}, ${LEASE_EXPIRES_AT}, ${UPDATED_AT})
             VALUES (?, GREATEST(1, ${DB_NOW_MS}), ?, ${DB_NOW_MS} + ?, ${DB_NOW_MS})`,
            [runId, ownerId, leaseMs],
          );
          return { acquired: true, record: (await readRunOwner(connection, runId))! };
        }
        // The row lock is held from the statement above, so the lease check in
        // this statement reads the database clock after any wait for it.
        await connection.execute(
          `UPDATE ${RUN_OWNERS_TABLE}
           SET generation = generation + 1, ${OWNER_ID} = ?, ${LEASE_EXPIRES_AT} = ${DB_NOW_MS} + ?,
               ${UPDATED_AT} = ${DB_NOW_MS}
           WHERE ${RUN_ID} = ?
             AND (? IS NULL OR generation = ?)
             AND (? OR ${LEASE_EXPIRES_AT} IS NULL OR ${LEASE_EXPIRES_AT} <= ${DB_NOW_MS})`,
          [ownerId, leaseMs, runId, expectedGeneration ?? null, expectedGeneration ?? null, force === true],
        );
        const record = await readRunOwner(connection, runId);
        // Comparing generations under the held row lock, rather than counting
        // affected rows, keeps the answer independent of the FOUND_ROWS flag.
        return record && record.generation === Number(existing[0]!.generation) + 1
          ? { acquired: true, record }
          : { acquired: false, record };
      });
    } catch (error) {
      throw this.#ownershipError('CLAIM_RUN_OWNERSHIP', runId, error);
    }
  }

  async renewRunOwnership({ leaseMs, ...fence }: RenewRunOwnershipInput): Promise<RenewRunOwnershipResult> {
    try {
      return await inTransaction(this.pool, async connection => {
        await connection.execute(
          `UPDATE ${RUN_OWNERS_TABLE}
           SET ${LEASE_EXPIRES_AT} = ${DB_NOW_MS} + ?, ${UPDATED_AT} = ${DB_NOW_MS}
           WHERE ${RUN_ID} = ? AND generation = ? AND ${OWNER_ID} = ? AND ${LEASE_EXPIRES_AT} IS NOT NULL`,
          [leaseMs, fence.runId, fence.generation, fence.ownerId],
        );
        const record = await readRunOwner(connection, fence.runId);
        return record && matchesRunFence(record, fence) && record.leaseExpiresAt !== null
          ? { renewed: true, record }
          : { renewed: false, record };
      });
    } catch (error) {
      throw this.#ownershipError('RENEW_RUN_OWNERSHIP', fence.runId, error);
    }
  }

  async releaseRunOwnership(fence: RunFence): Promise<boolean> {
    try {
      return await inTransaction(this.pool, async connection => {
        await connection.execute(
          `UPDATE ${RUN_OWNERS_TABLE} SET ${LEASE_EXPIRES_AT} = NULL, ${UPDATED_AT} = ${DB_NOW_MS}
           WHERE ${RUN_ID} = ? AND generation = ? AND ${OWNER_ID} = ?`,
          [fence.runId, fence.generation, fence.ownerId],
        );
        return matchesRunFence(await readRunOwner(connection, fence.runId), fence);
      });
    } catch (error) {
      throw this.#ownershipError('RELEASE_RUN_OWNERSHIP', fence.runId, error);
    }
  }

  async getRunOwnership({ runId }: { runId: string }): Promise<RunOwnershipRecord | null> {
    try {
      return await readRunOwner(this.pool, runId);
    } catch (error) {
      throw this.#ownershipError('GET_RUN_OWNERSHIP', runId, error);
    }
  }

  /** Reads the records with one query per {@link RUN_OWNERSHIP_BATCH_SIZE} runs. */
  async getRunOwnerships({ runIds }: { runIds: string[] }): Promise<Map<string, RunOwnershipRecord>> {
    const records = new Map<string, RunOwnershipRecord>();
    const ids = [...new Set(runIds)];

    try {
      for (let start = 0; start < ids.length; start += RUN_OWNERSHIP_BATCH_SIZE) {
        const chunk = ids.slice(start, start + RUN_OWNERSHIP_BATCH_SIZE);

        // Joining the requested ids lets the column's collation match them, as the single-run
        // read does (case, trailing spaces), and returns each record under the id asked for.
        const requested = chunk.map((_, i) => (i === 0 ? 'SELECT ? AS reqId' : 'SELECT ?')).join(' UNION ALL ');
        const [rows] = await this.pool.execute<RowDataPacket[]>(
          `SELECT j.reqId, ${RUN_OWNER_COLUMNS} FROM (${requested}) j
           JOIN ${RUN_OWNERS_TABLE} o ON o.${RUN_ID} = j.reqId`,
          chunk,
        );

        for (const row of rows) {
          const runId = String(row.reqId);
          records.set(runId, toRunOwnershipRecord(runId, row));
        }
      }

      return records;
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('MYSQL', 'GET_RUN_OWNERSHIPS', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { runCount: ids.length },
        },
        error,
      );
    }
  }

  async deleteWorkflowRunById({
    runId,
    workflowName,
    fence: explicitFence,
    expectedStatus,
    expectedGuardedOnlySnapshotId,
  }: {
    runId: string;
    workflowName: string;
    fence?: RunFence;
    expectedStatus?: WorkflowRunStatus | WorkflowRunStatus[];
    expectedGuardedOnlySnapshotId?: string;
  }): Promise<void> {
    const fence = resolveRunFence(this, explicitFence, runId);
    const guarded = expectedStatus !== undefined || expectedGuardedOnlySnapshotId !== undefined;
    try {
      await inTransaction(this.pool, async connection => {
        if (fence) await assertRunFence(connection, RUN_OWNERS_TABLE, fence, 'deleteWorkflowRunById');
        const run = `${formatTableName(TABLE_WORKFLOW_SNAPSHOT)} WHERE ${quoteIdentifier('workflow_name', 'column name')} = ? AND ${quoteIdentifier('run_id', 'column name')} = ?`;
        if (guarded) {
          // The row stays locked until the delete, so the run checked is the run deleted.
          const [rows] = await connection.execute<RowDataPacket[]>(
            `SELECT JSON_UNQUOTE(JSON_EXTRACT(snapshot, '$.status')) AS status,
                    JSON_UNQUOTE(JSON_EXTRACT(snapshot, '$.guardedOnlySnapshotId')) AS guardedOnlySnapshotId
             FROM ${run} FOR UPDATE`,
            [workflowName, runId],
          );
          const stored = rows[0];
          if (!stored || !matchesExpectedWorkflowStatus(stored.status, expectedStatus)) return;
          if (
            expectedGuardedOnlySnapshotId !== undefined &&
            stored.guardedOnlySnapshotId !== expectedGuardedOnlySnapshotId
          ) {
            return;
          }
        }
        await connection.execute(`DELETE FROM ${run}`, [workflowName, runId]);
      });
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: 'MYSQL_WORKFLOWS_DELETE_RUN_BY_ID_FAILED',
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { runId, workflowName },
        },
        error,
      );
    }
  }

  async updateWorkflowResults({
    workflowName,
    runId,
    stepId,
    result,
    requestContext,
    state,
    fence: explicitFence,
    startGuard,
    completionGuard,
  }: {
    workflowName: string;
    runId: string;
    stepId: string;
    result: StepResult<any, any, any, any>;
    requestContext?: Record<string, any>;
    state?: Record<string, any>;
    fence?: RunFence;
    startGuard?: WorkflowStepStartGuard;
    completionGuard?: WorkflowStepCompletionGuard;
  }): Promise<Record<string, StepResult<any, any, any, any>>> {
    const fence = resolveRunFence(this, explicitFence, runId);
    try {
      return await inTransaction(this.pool, async connection => {
        if (fence) await assertRunFence(connection, RUN_OWNERS_TABLE, fence, 'updateWorkflowResults');
        const [rows] = await connection.execute<RowDataPacket[]>(
          `SELECT snapshot FROM ${formatTableName(TABLE_WORKFLOW_SNAPSHOT)} WHERE ${quoteIdentifier('workflow_name', 'column name')} = ? AND ${quoteIdentifier('run_id', 'column name')} = ? FOR UPDATE`,
          [workflowName, runId],
        );
        if (!rows[0]) {
          assertWorkflowStepGuard({ snapshot: null, stepId, startGuard, completionGuard });
          return {};
        }

        const currentSnapshot = parseSnapshot(rows[0].snapshot) as WorkflowRunState;
        const context = { ...(currentSnapshot.context ?? {}) };
        assertWorkflowStepGuard({ snapshot: { ...currentSnapshot, context }, stepId, startGuard, completionGuard });

        // A prune only marks the step; state and request context stay as stored.
        const pruneOnly = completionGuard?.pruneOnly;
        context[stepId] = pruneOnly ? continuedResult(context[stepId], result) : result;
        if (state !== undefined && !pruneOnly) {
          (context as Record<string, unknown>).__state = state;
        }
        const retired = retiredPreviousStep(context, stepId, startGuard);
        if (retired) context[retired[0]] = retired[1];

        const updatedSnapshot: WorkflowRunState = {
          ...currentSnapshot,
          context,
          requestContext: { ...currentSnapshot.requestContext, ...(pruneOnly ? {} : requestContext) },
        };

        await connection.execute(
          `UPDATE ${formatTableName(TABLE_WORKFLOW_SNAPSHOT)} SET ${quoteIdentifier('snapshot', 'column name')} = ?, ${quoteIdentifier('updatedAt', 'column name')} = ? WHERE ${quoteIdentifier('workflow_name', 'column name')} = ? AND ${quoteIdentifier('run_id', 'column name')} = ?`,
          [toSnapshotJson(updatedSnapshot), transformToSqlValue(new Date()), workflowName, runId],
        );

        return context;
      });
    } catch (error) {
      if (error instanceof MastraError || isWorkflowStepConflictError(error)) {
        throw error;
      }
      throw new MastraError(
        {
          id: 'MYSQL_WORKFLOWS_UPDATE_RESULTS_FAILED',
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { workflowName, runId, stepId },
        },
        error,
      );
    }
  }

  async updateWorkflowState({
    workflowName,
    runId,
    opts,
    fence: explicitFence,
  }: {
    workflowName: string;
    runId: string;
    opts: UpdateWorkflowStateOptions;
    fence?: RunFence;
  }): Promise<WorkflowRunState | undefined> {
    const fence = resolveRunFence(this, explicitFence, runId);
    try {
      return await inTransaction(this.pool, async connection => {
        if (fence) await assertRunFence(connection, RUN_OWNERS_TABLE, fence, 'updateWorkflowState');
        const [rows] = await connection.execute<RowDataPacket[]>(
          `SELECT snapshot FROM ${formatTableName(TABLE_WORKFLOW_SNAPSHOT)} WHERE ${quoteIdentifier('workflow_name', 'column name')} = ? AND ${quoteIdentifier('run_id', 'column name')} = ? FOR UPDATE`,
          [workflowName, runId],
        );
        if (!rows[0]) return undefined;

        const existing = parseSnapshot(rows[0].snapshot) as WorkflowRunState;

        const { expectedStatus, ...state } = opts;
        if (!matchesExpectedWorkflowStatus(existing.status, expectedStatus)) return undefined;

        // Merge opts into the snapshot
        const updatedSnapshot = { ...existing, ...state };

        await connection.execute(
          `UPDATE ${formatTableName(TABLE_WORKFLOW_SNAPSHOT)} SET ${quoteIdentifier('snapshot', 'column name')} = ?, ${quoteIdentifier('updatedAt', 'column name')} = ? WHERE ${quoteIdentifier('workflow_name', 'column name')} = ? AND ${quoteIdentifier('run_id', 'column name')} = ?`,
          [toSnapshotJson(updatedSnapshot), transformToSqlValue(new Date()), workflowName, runId],
        );

        return updatedSnapshot;
      });
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: 'MYSQL_WORKFLOWS_UPDATE_STATE_FAILED',
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { workflowName, runId },
        },
        error,
      );
    }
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
    const now = new Date();
    const expectedStatuses =
      expectedStatus === undefined ? undefined : Array.isArray(expectedStatus) ? expectedStatus : [expectedStatus];
    // An explicit empty list matches no status, so an existing row is never overwritten.
    let guard =
      expectedStatuses === undefined
        ? ''
        : expectedStatuses.length === 0
          ? ' AND FALSE'
          : ` AND JSON_UNQUOTE(JSON_EXTRACT(${quoteIdentifier('snapshot', 'column name')}, '$.status')) IN (${expectedStatuses.map(() => '?').join(', ')})`;
    const guardArgs: (string | null)[] = [...(expectedStatuses ?? [])];
    if (expectedLastTriggerEventId !== undefined) {
      guard += ` AND JSON_UNQUOTE(JSON_EXTRACT(${quoteIdentifier('snapshot', 'column name')}, '$.appliedTriggerEventIds[last]')) <=> ?`;
      guardArgs.push(expectedLastTriggerEventId);
    }
    const createdAtValue = createdAt ?? now;
    const updatedAtValue = updatedAt ?? now;
    const tableName = formatTableName(TABLE_WORKFLOW_SNAPSHOT);
    try {
      return await withRunFence(
        this.pool,
        RUN_OWNERS_TABLE,
        resolveRunFence(this, fence, runId),
        'persistWorkflowSnapshot',
        async q => {
          const update = () =>
            q.execute<ResultSetHeader>(
              `UPDATE ${tableName}
           SET ${quoteIdentifier('resourceId', 'column name')} = COALESCE(?, ${quoteIdentifier('resourceId', 'column name')}),
               ${quoteIdentifier('snapshot', 'column name')} = ?,
               ${quoteIdentifier('updatedAt', 'column name')} = ?
           WHERE ${quoteIdentifier('workflow_name', 'column name')} = ? AND ${quoteIdentifier('run_id', 'column name')} = ?${guard}`,
              [
                resourceId ?? null,
                toSnapshotJson(snapshot),
                transformToSqlValue(updatedAtValue),
                workflowName,
                runId,
                ...guardArgs,
              ],
            );
          const [updateResult] = await update();

          // mysql2 connects with CLIENT_FOUND_ROWS, so affectedRows counts matched rows.
          if (updateResult.affectedRows > 0) {
            return true;
          }
          if (requireStoredRun) return false;

          if (guard) {
            // The guard refused an existing row or there is no row yet. A plain insert tells the two
            // apart: it fails with a duplicate key when the row exists.
            try {
              await q.execute(
                `INSERT INTO ${tableName} (${quoteIdentifier('workflow_name', 'column name')}, ${quoteIdentifier('run_id', 'column name')}, ${quoteIdentifier('resourceId', 'column name')}, ${quoteIdentifier('snapshot', 'column name')}, ${quoteIdentifier('createdAt', 'column name')}, ${quoteIdentifier('updatedAt', 'column name')})
               VALUES (?, ?, ?, ?, ?, ?)`,
                [
                  workflowName,
                  runId,
                  resourceId ?? null,
                  toSnapshotJson(snapshot),
                  transformToSqlValue(createdAtValue),
                  transformToSqlValue(updatedAtValue),
                ],
              );
              return true;
            } catch (error) {
              if (!hasErrorCode(error, DUPLICATE_KEY_ERROR_CODES)) throw error;
              // A concurrent first write inserted the row between our update and insert. Its status may
              // still be expected, so apply the guarded update to the row that now exists.
              const [retryResult] = await update();
              return retryResult.affectedRows > 0;
            }
          }

          await q.execute(
            `INSERT INTO ${tableName} (${quoteIdentifier('workflow_name', 'column name')}, ${quoteIdentifier('run_id', 'column name')}, ${quoteIdentifier('resourceId', 'column name')}, ${quoteIdentifier('snapshot', 'column name')}, ${quoteIdentifier('createdAt', 'column name')}, ${quoteIdentifier('updatedAt', 'column name')})
           VALUES (?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE ${quoteIdentifier('resourceId', 'column name')} = COALESCE(VALUES(${quoteIdentifier('resourceId', 'column name')}), ${quoteIdentifier('resourceId', 'column name')}), ${quoteIdentifier('snapshot', 'column name')} = VALUES(${quoteIdentifier('snapshot', 'column name')}), ${quoteIdentifier('updatedAt', 'column name')} = VALUES(${quoteIdentifier('updatedAt', 'column name')})`,
            [
              workflowName,
              runId,
              resourceId ?? null,
              toSnapshotJson(snapshot),
              transformToSqlValue(createdAtValue),
              transformToSqlValue(updatedAtValue),
            ],
          );
          return true;
        },
      );
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: 'MYSQL_WORKFLOWS_PERSIST_SNAPSHOT_FAILED',
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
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
      const [rows] = await this.pool.execute<RowDataPacket[]>(
        `SELECT JSON_UNQUOTE(JSON_EXTRACT(${quoteIdentifier('snapshot', 'column name')}, '$.status')) AS status FROM ${formatTableName(TABLE_WORKFLOW_SNAPSHOT)} WHERE ${quoteIdentifier('workflow_name', 'column name')} = ? AND ${quoteIdentifier('run_id', 'column name')} = ? LIMIT 1`,
        [workflowName, runId],
      );
      const status: unknown = rows[0]?.status;
      return (status ?? null) as WorkflowRunStatus | null;
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('MYSQL', 'LOAD_WORKFLOW_RUN_STATUS', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { workflowName, runId },
        },
        error,
      );
    }
  }

  async loadWorkflowSnapshot({
    workflowName,
    runId,
  }: {
    workflowName: string;
    runId: string;
  }): Promise<WorkflowRunState | null> {
    try {
      const row = await this.operations.load<WorkflowRow>({
        tableName: TABLE_WORKFLOW_SNAPSHOT,
        keys: { workflow_name: workflowName, run_id: runId },
      });
      return row ? (parseSnapshot(row.snapshot) as WorkflowRunState) : null;
    } catch (error) {
      throw new MastraError(
        {
          id: 'MYSQL_WORKFLOWS_LOAD_SNAPSHOT_FAILED',
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { workflowName, runId },
        },
        error,
      );
    }
  }

  /**
   * Lists runs newest first, with optional filters and pagination. With `summary`, each run's
   * snapshot holds only `status`, `timestamp` and `parentWorkflow`.
   */
  async listWorkflowRuns(args: StorageListWorkflowRunsInput = {}): Promise<WorkflowRuns> {
    const { workflowName, fromDate, toDate, perPage, page, resourceId, status, summary } = args;

    const conditions: string[] = [];
    const params: any[] = [];

    if (workflowName) {
      conditions.push(`${quoteIdentifier('workflow_name', 'column name')} = ?`);
      params.push(workflowName);
    }
    if (resourceId) {
      conditions.push(`${quoteIdentifier('resourceId', 'column name')} = ?`);
      params.push(resourceId);
    }
    if (status) {
      conditions.push(`JSON_EXTRACT(${quoteIdentifier('snapshot', 'column name')}, '$.status') = ?`);
      params.push(status);
    }
    if (fromDate) {
      conditions.push(`${quoteIdentifier('createdAt', 'column name')} >= ?`);
      params.push(transformToSqlValue(fromDate));
    }
    if (toDate) {
      conditions.push(`${quoteIdentifier('createdAt', 'column name')} <= ?`);
      params.push(transformToSqlValue(toDate));
    }

    const whereSql = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
    const tableName = formatTableName(TABLE_WORKFLOW_SNAPSHOT);

    try {
      let total = 0;
      const usePagination = typeof perPage === 'number' && typeof page === 'number';

      if (usePagination) {
        const [countRows] = await this.pool.execute<RowDataPacket[]>(
          `SELECT COUNT(*) as count FROM ${tableName}${whereSql}`,
          params,
        );
        total = Number(countRows[0]?.count ?? 0);

        if (total === 0) {
          return { runs: [], total: 0 };
        }
      }

      let paginationClause = '';

      if (usePagination) {
        const normalizedPerPage = normalizePerPage(perPage, Number.MAX_SAFE_INTEGER);
        const offset = page * normalizedPerPage;
        paginationClause = ` LIMIT ${Number(normalizedPerPage)} OFFSET ${Number(offset)}`;
      }

      const snapshot = summary ? `${SUMMARY_SNAPSHOT_SQL} AS snapshot` : 'snapshot';
      const [rows] = await this.pool.execute<RowDataPacket[]>(
        `SELECT workflow_name, run_id, resourceId, ${snapshot}, createdAt, updatedAt FROM ${tableName}${whereSql} ORDER BY ${quoteIdentifier('createdAt', 'column name')} DESC${paginationClause}`,
        params,
      );

      const runs = (rows as unknown as WorkflowRow[]).map(mapWorkflowRow);

      return {
        runs,
        total: total || runs.length,
      };
    } catch (error) {
      throw new MastraError(
        {
          id: 'MYSQL_WORKFLOWS_GET_RUNS_FAILED',
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
        },
        error,
      );
    }
  }

  async getWorkflowRuns(args: StorageListWorkflowRunsInput = {}): Promise<WorkflowRuns> {
    return this.listWorkflowRuns(args);
  }

  async getWorkflowRunById({
    runId,
    workflowName,
  }: {
    runId: string;
    workflowName?: string;
  }): Promise<WorkflowRun | null> {
    try {
      const runs = await this.operations.loadMany<WorkflowRow>({
        tableName: TABLE_WORKFLOW_SNAPSHOT,
        whereClause: {
          sql: workflowName ? ' WHERE workflow_name = ? AND run_id = ?' : ' WHERE run_id = ?',
          args: workflowName ? [workflowName, runId] : [runId],
        },
        orderBy: '`createdAt` DESC',
        limit: 1,
      });
      if (!runs.length) return null;
      return mapWorkflowRow(runs[0]!);
    } catch (error) {
      throw new MastraError(
        {
          id: 'MYSQL_WORKFLOWS_GET_RUN_BY_ID_FAILED',
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { runId, workflowName: workflowName ?? '' },
        },
        error,
      );
    }
  }
}
