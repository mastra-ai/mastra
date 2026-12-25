import { restoreToolArgsOrder, saveToolArgsOrder } from '@internal/core/tool-args-order';
import { ErrorCategory, ErrorDomain, MastraError } from '@mastra/core/error';
import {
  TABLE_WORKFLOW_SNAPSHOT,
  TABLE_SCHEMAS,
  TABLE_WORKFLOW_RUN_OWNERS,
  TABLE_WORKFLOW_RUNS,
  RUN_FENCING_TABLE_SCHEMAS,
  WorkflowStepConflictError,
  WorkflowsStorage,
  assertWorkflowStepGuard,
  createStorageErrorId,
  hasErrorCode,
  normalizePerPage,
  matchesExpectedWorkflowStatus,
  matchesRunFence,
  isRunFenceConflictError,
  isWorkflowStepConflictError,
  mergeStepResult,
  pickStateKeys,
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
  StatePatchOp,
  StateRef,
  StateVersion,
  StorageListWorkflowRunsInput,
  StoredWorkflowRun,
  StoredWorkflowRunHeader,
  TABLE_NAMES,
  UpdateWorkflowStateOptions,
  WorkflowRun,
  WorkflowRuns,
  PruneOptions,
  PruneResult,
  RetentionTablesDescriptor,
  TableRetentionPolicy,
  WorkflowRunAppendHeader,
  WorkflowRunContinuingAppend,
  WorkflowRunHeader,
  WorkflowStepCompletionGuard,
  WorkflowStepStartGuard,
} from '@mastra/core/storage';
import type { StepResult, WorkflowRunState, WorkflowRunStatus } from '@mastra/core/workflows';
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import {
  assertRunFence,
  claimTransaction,
  DB_NOW_MS,
  inSnapshot,
  inTransaction,
  withRunFence,
} from '../../db/run-fencing';
import type { Queryable } from '../../db/run-fencing';
import type { StoreOperationsMySQL } from '../operations';
import { generateTableSQL } from '../operations';
import { formatTableName, parseDateTime, quoteIdentifier, transformToSqlValue } from '../utils';
import {
  deleteRun,
  dropUnusedState,
  ENTRIES,
  journalEntries,
  lockRun,
  patchHeader,
  readContinuedStep,
  readHeader,
  readRun,
  readRunState,
  readRunStep,
  readRunSteps,
  readState,
  RUN_JOURNAL_TABLES,
  RUNS,
  setOwn,
  shareStateBase,
  stateColumnsOf,
  writeRun,
} from './run-journal';
import type { EntryInput, RunKey, StateWrite, StoredRun } from './run-journal';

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
 * Whether starting `stepId` retires the stored predecessor `previous` names: only while it is still
 * the successful occurrence `previous.eventId` started.
 */
function isRetiredBy(
  stored: StepResult<any, any, any, any> | undefined,
  stepId: string,
  previous: { stepId: string; eventId: string },
): boolean {
  return previous.stepId !== stepId && stored?.status === 'success' && stored.metadata?.startedBy === previous.eventId;
}

/** The predecessor result a start guard retires along with the step it starts (see `isRetiredBy`). */
function retiredPreviousStep(
  context: WorkflowRunState['context'],
  stepId: string,
  startGuard: WorkflowStepStartGuard | undefined,
): [string, StepResult<any, any, any, any>] | undefined {
  const previous = startGuard?.previousStep;
  if (!previous) return undefined;
  const stored = context[previous.stepId] as StepResult<any, any, any, any> | undefined;
  if (!isRetiredBy(stored, stepId, previous)) return undefined;
  return [previous.stepId, continuedResult(stored, previous.result)];
}

/**
 * The arguments of `appendWorkflowRunEntriesContinuing`, as `WorkflowRunContinuingAppend` in
 * `@mastra/core` declares them. Declared here from types every core in the peer range exports, so the
 * emitted declarations still type-check against a core older than that type. The check below keeps the
 * two the same.
 */
type ContinuingAppendArgs = {
  workflowName: string;
  runId: string;
  steps: Record<string, StepResult<any, any, any, any>>;
  statePatch?: StatePatchOp[];
  requestContext?: Record<string, any>;
  headerPatch?: UpdateWorkflowStateOptions;
  fence?: RunFence;
} & (
  | {
      continued: { stepId: string; eventId: string };
      startGuard: Omit<WorkflowStepStartGuard, 'previousStep'>;
      completionGuard?: undefined;
    }
  | {
      continued: { stepId: string; eventId?: never };
      completionGuard: WorkflowStepCompletionGuard & { pruneOnly: true };
      startGuard?: undefined;
    }
);

// Identical types, not only mutually assignable ones: an optional field on one side only differs.
type SameType<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
void (true satisfies SameType<ContinuingAppendArgs, WorkflowRunContinuingAppend>);

/** What `appendWorkflowRunEntries` without a header and `appendWorkflowRunEntriesContinuing` take. */
type HeaderlessAppend = {
  steps: Record<string, StepResult<any, any, any, any>>;
  stepPatches?: Record<string, StatePatchOp[]>;
  state?: Record<string, any>;
  statePatch?: StatePatchOp[];
  startStateSeq?: number;
  requestContext?: Record<string, any>;
  headerPatch?: UpdateWorkflowStateOptions;
  fence?: RunFence;
  expectedStatus?: WorkflowRunStatus | WorkflowRunStatus[];
  startGuard?: WorkflowStepStartGuard;
  completionGuard?: WorkflowStepCompletionGuard;
  /** The stored step to mark continued. */
  continued?: { stepId: string; eventId?: string };
};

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
      ...Object.values(RUN_JOURNAL_TABLES).map(sql => `${sql};`),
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

  /** @experimental */
  supportsRunJournal(): boolean {
    return true;
  }

  supportsVersionedRunStatus(): boolean {
    return true;
  }

  supportsAppendHeaderPatch(): boolean {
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
    for (const [table, sql] of Object.entries(RUN_JOURNAL_TABLES)) {
      if (!this.operations.getInitSchemaSnapshot()?.tables.has(table)) await this.pool.query(sql);
    }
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
    if (policies.workflowSnapshot) {
      // `createIndex` logs a failure itself.
      await this.operations.createIndex({
        name: 'mastra_workflowRuns_retention_idx',
        table: TABLE_WORKFLOW_RUNS as TABLE_NAMES,
        columns: ['updatedAt'],
      });
    }
  }

  /**
   * Deletes runs, their entries and run ownership rows older than their policy's `maxAge`, in batches.
   * The `workflowSnapshot` policy covers both storage versions: storage v2 runs are pruned by their
   * header's last write, together with their entries.
   */
  async prune(policies: Record<string, TableRetentionPolicy>, options?: PruneOptions): Promise<PruneResult[]> {
    await this.ensureRetentionIndexes(policies);
    const targets = resolveRetentionTargets({
      policies,
      descriptor: WorkflowsMySQL.retentionTables,
      order: ['workflowSnapshot', 'runOwnership'],
    });
    const snapshotTarget = targets.findIndex(target => target.table === TABLE_WORKFLOW_SNAPSHOT);
    if (snapshotTarget !== -1) {
      targets.splice(snapshotTarget + 1, 0, { ...targets[snapshotTarget]!, table: TABLE_WORKFLOW_RUNS });
    }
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
        target.table === TABLE_WORKFLOW_RUNS
          ? this.#pruneRunsBatch(cutoff, limit)
          : this.operations.pruneBatch({
              tableName: target.table as TABLE_NAMES,
              column: target.column,
              cutoff,
              limit,
            }),
    });
  }

  /** Deletes up to `limit` aged storage v2 runs in one transaction. */
  #pruneRunsBatch(cutoff: string | number, limit: number): Promise<number> {
    return inTransaction(this.pool, async q => {
      const [runs] = await q.execute<RowDataPacket[]>(
        `SELECT workflow_name, run_id, stateShared FROM ${RUNS} WHERE updatedAt < ? ORDER BY updatedAt LIMIT ${Number(limit)} FOR UPDATE`,
        [cutoff],
      );
      for (const run of runs) {
        await deleteRun(q, { workflowName: run.workflow_name, runId: run.run_id }, Number(run.stateShared) === 1);
      }
      return runs.length;
    });
  }

  async dangerouslyClearAll(): Promise<void> {
    await this.pool.execute(`DELETE FROM ${ENTRIES}`);
    await this.pool.execute(`DELETE FROM ${RUNS}`);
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
    storageVersion,
    fence: explicitFence,
    expectedStatus,
    expectedGuardedOnlySnapshotId,
  }: {
    runId: string;
    workflowName: string;
    storageVersion?: 1 | 2;
    fence?: RunFence;
    expectedStatus?: WorkflowRunStatus | WorkflowRunStatus[];
    expectedGuardedOnlySnapshotId?: string;
  }): Promise<void> {
    const fence = resolveRunFence(this, explicitFence, runId);
    const guarded = expectedStatus !== undefined || expectedGuardedOnlySnapshotId !== undefined;
    try {
      await inTransaction(this.pool, async connection => {
        if (fence) await assertRunFence(connection, RUN_OWNERS_TABLE, fence, 'deleteWorkflowRunById');
        const matches = (stored: { status: WorkflowRunStatus; guardedOnlySnapshotId?: string | null }) =>
          matchesExpectedWorkflowStatus(stored.status, expectedStatus) &&
          (expectedGuardedOnlySnapshotId === undefined ||
            stored.guardedOnlySnapshotId === expectedGuardedOnlySnapshotId);
        // The records checked stay locked until the delete, and one stored since isn't deleted unchecked.
        const run = storageVersion === 1 ? null : await lockRun(connection, { workflowName, runId }, guarded);
        if (guarded && run && !matches({ ...run.header, status: run.status })) return;

        const snapshot = `${formatTableName(TABLE_WORKFLOW_SNAPSHOT)} WHERE ${quoteIdentifier('workflow_name', 'column name')} = ? AND ${quoteIdentifier('run_id', 'column name')} = ?`;
        let deletesSnapshot = storageVersion !== 2;
        if (guarded && deletesSnapshot) {
          const [rows] = await connection.execute<RowDataPacket[]>(
            `SELECT JSON_UNQUOTE(JSON_EXTRACT(snapshot, '$.status')) AS status,
                    JSON_UNQUOTE(JSON_EXTRACT(snapshot, '$.guardedOnlySnapshotId')) AS guardedOnlySnapshotId
             FROM ${snapshot} FOR UPDATE`,
            [workflowName, runId],
          );
          const stored = rows[0] as Parameters<typeof matches>[0] | undefined;
          if (stored && !matches(stored)) return;
          deletesSnapshot = !!stored;
        }
        if (run) await deleteRun(connection, { workflowName, runId }, run.stateShared);
        if (deletesSnapshot) await connection.execute(`DELETE FROM ${snapshot}`, [workflowName, runId]);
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
          if (await readHeader(connection, { workflowName, runId })) {
            throw new Error(`updateWorkflowResults does not support storage v2 runs (run ${runId})`);
          }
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
    storageVersion,
  }: {
    workflowName: string;
    runId: string;
    opts: UpdateWorkflowStateOptions;
    fence?: RunFence;
    storageVersion?: 1 | 2;
  }): Promise<WorkflowRunState | undefined> {
    const fence = resolveRunFence(this, explicitFence, runId);
    try {
      return await inTransaction(this.pool, async connection => {
        if (fence) await assertRunFence(connection, RUN_OWNERS_TABLE, fence, 'updateWorkflowState');
        if (storageVersion !== 1) {
          const key = { workflowName, runId };
          const run = await lockRun(connection, key, true);
          if (run) {
            const header = await patchHeader(connection, key, run, opts);
            return header && (await readRunState(connection, key, header, 'lock'));
          }
          if (storageVersion === 2) return undefined;
        }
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
    storageVersion,
  }: {
    workflowName: string;
    runId: string;
    /** @experimental Limits the lookup to one store, as on `loadWorkflowSnapshot`. */
    storageVersion?: 1 | 2;
  }): Promise<WorkflowRunStatus | null> {
    try {
      if (storageVersion !== 1) {
        const [runs] = await this.pool.execute<RowDataPacket[]>(
          `SELECT status FROM ${RUNS} WHERE workflow_name = ? AND run_id = ?`,
          [workflowName, runId],
        );
        if (runs[0] || storageVersion === 2) return runs[0]?.status ?? null;
      }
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
    storageVersion,
  }: {
    workflowName: string;
    runId: string;
    storageVersion?: 1 | 2;
  }): Promise<WorkflowRunState | null> {
    try {
      if (storageVersion !== 1) {
        const run = await inSnapshot(this.pool, async q => {
          const stored = await readHeader(q, { workflowName, runId });
          return stored && readRunState(q, { workflowName, runId }, stored.header, 'snapshot');
        });
        if (run || storageVersion === 2) return run;
      }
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

  // Storage v2 runs. See `run-journal.ts` for the tables and how writes to one run are ordered.

  #runError(operation: string, { workflowName, runId }: RunKey, error: unknown): MastraError {
    return new MastraError(
      {
        id: createStorageErrorId('MYSQL', operation, 'FAILED'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.THIRD_PARTY,
        details: { workflowName, runId },
      },
      error,
    );
  }

  async #read<T>(operation: string, key: RunKey, read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (error) {
      throw this.#runError(operation, key, error);
    }
  }

  /** Runs a storage v2 write in one transaction behind the run's fence. */
  async #write<T>(
    operation: string,
    key: RunKey,
    explicitFence: RunFence | undefined,
    write: (q: Queryable) => Promise<T>,
  ): Promise<T> {
    const fence = resolveRunFence(this, explicitFence, key.runId);
    try {
      return await inTransaction(
        this.pool,
        async q => {
          if (fence) await assertRunFence(q, RUN_OWNERS_TABLE, fence, operation);
          return write(q);
        },
        // Two writes that each create the run: the later one starts over and finds it stored.
        { retryDuplicate: true },
      );
    } catch (error) {
      if (isRunFenceConflictError(error) || isWorkflowStepConflictError(error)) throw error;
      throw this.#runError(operation, key, error);
    }
  }

  async loadWorkflowRunHeader(key: RunKey): Promise<StoredWorkflowRunHeader | null> {
    return this.#read('loadWorkflowRunHeader', key, () => readHeader(this.pool, key));
  }

  async loadWorkflowRun({
    successfulSteps,
    ...key
  }: RunKey & { successfulSteps: 'full' | 'summary' }): Promise<StoredWorkflowRun | null> {
    return this.#read('loadWorkflowRun', key, () =>
      inSnapshot(this.pool, async q => {
        const stored = await readHeader(q, key);
        if (!stored) return null;
        const { resourceId: _resourceId, ...header } = stored;
        return { ...header, ...(await readRun(q, key, successfulSteps === 'summary')) };
      }),
    );
  }

  async loadWorkflowRunSteps({
    stepIds,
    upToSeq,
    expectedLastSeq,
    expectedRunToken,
    ...key
  }: RunKey & {
    stepIds: string[];
    upToSeq?: number;
    expectedLastSeq?: number;
    expectedRunToken?: string;
  }): Promise<Record<string, StepResult<any, any, any, any>> | null> {
    return this.#read('loadWorkflowRunSteps', key, async () => {
      const read = await readRunSteps(this.pool, key, stepIds, { upToSeq });
      if (!read) return null;
      if (expectedLastSeq !== undefined && Number(read.run.lastSeq) !== expectedLastSeq) return null;
      if (expectedRunToken !== undefined && read.run.runToken !== expectedRunToken) return null;
      return read.steps;
    });
  }

  async loadWorkflowRunStep({
    stepId,
    ...key
  }: RunKey & { stepId: string }): Promise<
    (StoredWorkflowRunHeader & { steps: Record<string, StepResult<any, any, any, any>> }) | null
  > {
    return this.#read('loadWorkflowRunStep', key, () => readRunStep(this.pool, key, stepId));
  }

  async loadWorkflowRunState({
    seq,
    keys,
    ...key
  }: RunKey & { seq?: number; keys?: string[] }): Promise<Record<string, any> | null> {
    return this.#read('loadWorkflowRunState', key, () =>
      inSnapshot(this.pool, async q => {
        if (!(await readHeader(q, key))) return null;
        const state = await readState(q, key, seq === undefined ? undefined : { seq }, 'snapshot');
        return pickStateKeys(state, keys);
      }),
    );
  }

  async updateWorkflowRunHeader({
    opts,
    fence,
    ...key
  }: RunKey & { opts: UpdateWorkflowStateOptions; fence?: RunFence }): Promise<StoredWorkflowRunHeader | undefined> {
    return this.#write('updateWorkflowRunHeader', key, fence, async q => {
      const run = await lockRun(q, key, true);
      const header = run && (await patchHeader(q, key, run, opts));
      if (!header) return undefined;
      const { stateShared: _stateShared, status: _status, ...stored } = run;
      return { ...stored, header };
    });
  }

  async writeWorkflowRunCheckpoint({
    workflowName,
    runId,
    resourceId,
    threadId,
    header,
    steps,
    state,
    stateBase,
    statePatch,
    fence,
    expectedStatus,
    expectedLastTriggerEventId,
    requireStoredRun,
    expectedRunToken,
  }: RunKey & {
    resourceId?: string;
    threadId?: string;
    header: WorkflowRunHeader;
    steps: Record<string, StepResult<any, any, any, any>>;
    state?: Record<string, any>;
    stateBase?: StateRef;
    statePatch?: StatePatchOp[];
    fence?: RunFence;
    expectedStatus?: WorkflowRunStatus | WorkflowRunStatus[];
    expectedLastTriggerEventId?: string | null;
    requireStoredRun?: boolean;
    expectedRunToken?: string;
  }): Promise<{ lastSeq: number; runToken: string } | null> {
    const key = { workflowName, runId };
    return this.#write('writeWorkflowRunCheckpoint', key, fence, async q => {
      const base = state === undefined ? stateBase : undefined;
      // Before the run itself, so a run and the runs built on it lock their headers in one order.
      if (base) await lockRun(q, base, false);
      const stored = await lockRun(q, key, expectedLastTriggerEventId !== undefined);
      // A run read and then deleted (finished, its snapshot declined) isn't created again.
      if (!stored && requireStoredRun) return null;
      if (stored) {
        const refused =
          !matchesExpectedWorkflowStatus(stored.status, expectedStatus) ||
          (expectedRunToken !== undefined && stored.runToken !== expectedRunToken) ||
          (expectedLastTriggerEventId !== undefined &&
            (stored.header!.appliedTriggerEventIds?.at(-1) ?? null) !== expectedLastTriggerEventId);
        if (refused) return null;
      }
      if (base) await shareStateBase(q, key, base);
      const stateWrite = { state, stateBase, statePatch };
      const { lastSeq, runToken } = await writeRun(q, key, stored, {
        checkpoint: true,
        entries: journalEntries(steps, stateWrite, true),
        state: stateWrite,
        header,
        owner: { resourceId, threadId },
        shareState: base?.workflowName === workflowName && base.runId === runId,
      });
      return { lastSeq, runToken };
    });
  }

  async appendWorkflowRunEntries(
    args: RunKey & {
      steps: Record<string, StepResult<any, any, any, any>>;
      stepPatches?: Record<string, StatePatchOp[]>;
      state?: Record<string, any>;
      statePatch?: StatePatchOp[];
      startStateSeq?: number;
      fence?: RunFence;
      expectedStatus?: WorkflowRunStatus | WorkflowRunStatus[];
      startGuard?: WorkflowStepStartGuard;
      completionGuard?: WorkflowStepCompletionGuard;
    } & WorkflowRunAppendHeader,
  ): Promise<{ lastSeq: number; runToken: string; headerApplied?: boolean; header?: WorkflowRunHeader } | null> {
    const { header, steps, stepPatches, startStateSeq, expectedStatus } = args;
    const key = { workflowName: args.workflowName, runId: args.runId };
    const guarded = !!(args.startGuard || args.completionGuard);
    if (guarded && header) throw new Error('Step guards apply to header-less appends');
    if (args.headerPatch && header) throw new Error('A header patch applies to header-less appends');
    if (!header) return this.#append('appendWorkflowRunEntries', key, args, guarded);

    const state = { state: args.state, statePatch: args.statePatch };
    return this.#write('appendWorkflowRunEntries', key, args.fence, async q => {
      const stored = await lockRun(q, key, false);
      if (stored && !matchesExpectedWorkflowStatus(stored.status, expectedStatus)) return null;
      const { lastSeq, runToken } = await writeRun(q, key, stored, {
        entries: journalEntries(steps, state, false, stepPatches),
        state,
        startStateSeq,
        header,
        owner: { resourceId: args.resourceId, threadId: args.threadId },
      });
      return { lastSeq, runToken };
    });
  }

  /**
   * The step that `continued` names is copied inside the database, so its result is not read here
   * unless step patches follow it.
   */
  async appendWorkflowRunEntriesContinuing(
    args: ContinuingAppendArgs,
  ): Promise<{ lastSeq: number; runToken: string; headerApplied?: boolean; header?: WorkflowRunHeader } | null> {
    const key = { workflowName: args.workflowName, runId: args.runId };
    return this.#append('appendWorkflowRunEntriesContinuing', key, args, true);
  }

  /** A header-less append, which then writes the run's full state when it is due. */
  async #append(operation: string, key: RunKey, args: HeaderlessAppend, guarded: boolean) {
    const appended = await this.#write(operation, key, args.fence, async q => {
      const stored = await lockRun(q, key, args.requestContext !== undefined || args.headerPatch !== undefined);
      if (stored && !matchesExpectedWorkflowStatus(stored.status, args.expectedStatus)) return null;
      const write = guarded
        ? await this.#guardAppend(q, key, stored, args)
        : {
            entries: journalEntries(args.steps, args, false, args.stepPatches),
            state: { state: args.state, statePatch: args.statePatch },
            requestContext: args.requestContext,
          };
      if (!stored) return null;
      return this.#appendWithoutHeader(q, key, stored, { ...args, ...write, requestContext: write.requestContext });
    });
    if (!appended) return null;
    const { run, headerApplied, header } = appended;
    await this.checkpointStateIfDue({ ...key, columns: stateColumnsOf(run) });
    return { lastSeq: run.lastSeq, runToken: run.runToken, ...(args.headerPatch && { headerApplied, header }) };
  }

  /** Adds entries to a stored run, merging `requestContext` into its header and patching the header. */
  async #appendWithoutHeader(
    q: Queryable,
    key: RunKey,
    stored: StoredRun,
    {
      entries,
      state,
      requestContext,
      startStateSeq,
      headerPatch,
    }: {
      entries: EntryInput[];
      state: StateWrite;
      requestContext?: Record<string, any>;
      startStateSeq?: number;
      headerPatch?: UpdateWorkflowStateOptions;
    },
  ): Promise<{ run: StoredRun; headerApplied: boolean; header?: WorkflowRunHeader }> {
    let header = stored.header;
    if (header && requestContext !== undefined) {
      header = { ...header, requestContext: { ...header.requestContext, ...requestContext } };
    }
    let headerApplied = false;
    if (header && headerPatch) {
      const { expectedStatus, ...patch } = headerPatch;
      headerApplied = matchesExpectedWorkflowStatus(stored.status, expectedStatus);
      // Copied through JSON, so the header returned is the one stored, without what JSON drops.
      header = JSON.parse(JSON.stringify(headerApplied ? { ...header, ...patch } : header)) as WorkflowRunHeader;
    }
    const run = await writeRun(q, key, stored, {
      entries,
      state,
      startStateSeq,
      ...((requestContext !== undefined || headerApplied) && { header }),
    });
    return { run, headerApplied, header };
  }

  /**
   * Checks a guarded append of one step against the run as stored, as `updateWorkflowResults` checks a
   * v1 snapshot, and returns what it writes. The caller holds the run's header row, so no other write
   * lands between the check and the write.
   */
  async #guardAppend(
    q: Queryable,
    key: RunKey,
    stored: StoredRun | null,
    { steps, stepPatches, state, statePatch, requestContext, startGuard, completionGuard, continued }: HeaderlessAppend,
  ): Promise<{ entries: EntryInput[]; state: StateWrite; requestContext?: Record<string, any> }> {
    const pruneOnly = completionGuard?.pruneOnly;
    // A prune by name writes no step of its own: it guards the step it marks.
    const pruneByName = !!(pruneOnly && continued);
    const [stepId, ...others] = pruneByName ? [continued!.stepId] : Object.keys(steps);
    if (!stepId || others.length) throw new Error('A guarded append writes exactly one step');

    const previousStepId = startGuard?.previousStep?.stepId;
    const guardedIds = pruneByName ? [] : [stepId, ...(previousStepId ? [previousStepId] : [])];
    const context = (stored && guardedIds.length ? (await readRunSteps(q, key, guardedIds))?.steps : undefined) ?? {};
    const marked = stored && continued ? await readContinuedStep(q, key, continued.stepId) : undefined;
    if (pruneByName && marked) setOwn(context, stepId, marked.result);

    try {
      const snapshot = stored && ({ context } as WorkflowRunState);
      assertWorkflowStepGuard({ snapshot, stepId, startGuard, completionGuard });
    } catch (error) {
      if (!stored || !isWorkflowStepConflictError(error)) throw error;
      if (error.reason === 'completed') {
        // Core recovers the delivery from the whole run as stored.
        const { header } = (await readHeader(q, key))!;
        const snapshot = await readRunState(q, key, header, 'lock');
        throw new WorkflowStepConflictError('completed', error.storedResult, snapshot.requestContext, snapshot);
      }
      if (error.reason === 'stale' && pruneByName && marked?.copyOf !== undefined) {
        // The rejection reports the stored result, which `readContinuedStep` left out.
        throw new WorkflowStepConflictError('stale', (await readRunSteps(q, key, [stepId]))!.steps[stepId]);
      }
      throw error;
    }

    if (!stored) return { entries: [], state: {} };

    const written: Record<string, StepResult<any, any, any, any>> = {};
    if (!pruneByName)
      setOwn(written, stepId, pruneOnly ? continuedResult(context[stepId], steps[stepId]!) : steps[stepId]!);
    const retired = retiredPreviousStep(context, stepId, startGuard);
    if (retired) setOwn(written, retired[0], retired[1]);

    const copies: EntryInput[] = [];
    const marks =
      marked && (pruneByName || isRetiredBy(marked.result, stepId, { ...continued!, eventId: continued!.eventId! }));
    if (marks) {
      if (marked.copyOf === undefined)
        setOwn(written, continued!.stepId, continuedResult(marked.result, marked.result));
      else copies.push({ kind: 'step', stepId: continued!.stepId, copyOf: marked.copyOf });
    }
    // A prune only marks the step; it leaves state and request context as stored.
    const stateWrite = pruneOnly ? {} : { state, statePatch };
    const entries = journalEntries(written, stateWrite, false, stepPatches);
    entries.splice(Object.keys(written).length, 0, ...copies);
    return { entries, state: stateWrite, requestContext: pruneOnly ? undefined : requestContext };
  }

  async mergeWorkflowRunStepResult({
    stepId,
    result,
    requestContext,
    statePatch,
    fence,
    ...key
  }: RunKey & {
    stepId: string;
    result: StepResult<any, any, any, any>;
    requestContext?: Record<string, any>;
    statePatch?: StatePatchOp[];
    fence?: RunFence;
  }): Promise<{ lastSeq: number; result: StepResult<any, any, any, any> } | null> {
    const merged = await this.#write('mergeWorkflowRunStepResult', key, fence, async q => {
      const stored = await lockRun(q, key, requestContext !== undefined);
      if (!stored) return null;
      const steps = (await readRunSteps(q, key, [stepId]))?.steps ?? {};
      const next = mergeStepResult(Object.hasOwn(steps, stepId) ? steps[stepId] : undefined, result);
      const state = { statePatch };
      const written: typeof steps = {};
      setOwn(written, stepId, next);
      const entries = journalEntries(written, state, false);
      const { run } = await this.#appendWithoutHeader(q, key, stored, { entries, state, requestContext });
      return { run, result: next };
    });
    if (!merged) return null;
    await this.checkpointStateIfDue({ ...key, columns: stateColumnsOf(merged.run) });
    return { lastSeq: merged.run.lastSeq, result: merged.result };
  }

  /** Unfenced: a stale owner rebuilds the same state, and writes it only while it is the latest. */
  protected async writeStateCheckpoint({
    stateSeq,
    state,
    ...key
  }: RunKey & { stateSeq: number; state: Record<string, any> }): Promise<void> {
    await inTransaction(this.pool, async q => {
      const stored = await lockRun(q, key, false);
      if (stored?.stateSeq !== stateSeq) return;
      await writeRun(q, key, stored, {
        entries: [{ kind: 'state', payload: state }],
        state: { state },
        untouched: true,
      });
    });
  }

  async appendWorkflowRunStateDraft(
    args: RunKey & ({ on: StateVersion; ops: StatePatchOp[] } | { state: Record<string, any> }),
  ): Promise<{ seq: number }> {
    const key = { workflowName: args.workflowName, runId: args.runId };
    const payload =
      'state' in args
        ? { state: args.state }
        : { on: args.on.draft ? { seq: args.on.seq, draft: true } : { seq: args.on.seq }, ops: args.ops };
    const { lastSeq } = await this.#write('appendWorkflowRunStateDraft', key, undefined, async q => {
      const stored = await lockRun(q, key, false);
      if (!stored) throw new Error(`Storage v2 run ${key.workflowName}/${key.runId} is not stored`);
      const entries: EntryInput[] = [{ kind: 'state-draft', payload }];
      return writeRun(q, key, stored, { entries, shareState: true, untouched: true });
    });
    return { seq: lastSeq };
  }

  async dropUnusedStateEntries({
    expectedLastSeq,
    expectedRunToken,
    protectDraftSeqs,
    ...key
  }: RunKey & {
    expectedLastSeq: number;
    expectedRunToken?: string;
    protectDraftSeqs?: readonly number[];
  }): Promise<void> {
    try {
      await inTransaction(this.pool, async q => {
        // The lock keeps nested runs from linking to a version while its use is judged.
        const run = await lockRun(q, key, false);
        if (run?.lastSeq !== expectedLastSeq) return;
        if (expectedRunToken !== undefined && run.runToken !== expectedRunToken) return;
        await dropUnusedState(q, key, run, protectDraftSeqs);
      });
    } catch (error) {
      this.logger.warn('Failed to drop unused storage v2 state entries', { ...key, error });
    }
  }

  /**
   * Selects v1 snapshots and storage v2 runs together, newest first. Each version has its own WHERE
   * clause; `null` leaves it out. Bind the v1 params, then the v2 params. The bodies are joined to the
   * selected keys, so only the page's are read.
   */
  async #selectRuns(
    q: Queryable,
    {
      v1Where,
      v2Where,
      params,
      summary = false,
      page = '',
    }: { v1Where: string | null; v2Where: string | null; params: any[]; summary?: boolean; page?: string },
  ): Promise<WorkflowRun[]> {
    const snapshots = formatTableName(TABLE_WORKFLOW_SNAPSHOT);
    const keys = [
      ...(v1Where === null
        ? []
        : [
            `SELECT 1 AS version, workflow_name COLLATE utf8mb4_0900_bin AS workflow_name, run_id COLLATE utf8mb4_0900_bin AS run_id, createdAt FROM ${snapshots}${v1Where}`,
          ]),
      ...(v2Where === null ? [] : [`SELECT 2 AS version, workflow_name, run_id, createdAt FROM ${RUNS}${v2Where}`]),
    ];
    const [rows] = await q.execute<RowDataPacket[]>(
      `SELECT p.version, p.workflow_name, p.run_id, p.createdAt, COALESCE(s.updatedAt, r.updatedAt) AS updatedAt,
         s.resourceId AS v1ResourceId, ${summary ? SUMMARY_SNAPSHOT_SQL : 's.snapshot'} AS snapshot,
         r.resourceId AS v2ResourceId, ${summary ? 'r.summary' : 'r.header'} AS header
       FROM (${keys.join(' UNION ALL ')} ORDER BY createdAt DESC${page}) p
       LEFT JOIN ${snapshots} s ON p.version = 1
         AND s.workflow_name = p.workflow_name COLLATE utf8mb4_unicode_ci AND s.run_id = p.run_id COLLATE utf8mb4_unicode_ci
       LEFT JOIN ${RUNS} r ON p.version = 2 AND r.workflow_name = p.workflow_name AND r.run_id = p.run_id`,
      params,
    );
    const runs: WorkflowRun[] = [];
    for (const row of rows) {
      if (Number(row.version) === 1) {
        runs.push(mapWorkflowRow({ ...row, resourceId: row.v1ResourceId } as unknown as WorkflowRow));
        continue;
      }
      const header = JSON.parse(row.header);
      const key = { workflowName: row.workflow_name, runId: row.run_id };
      const snapshot = summary ? header : await readRunState(q, key, header, 'snapshot');
      runs.push({
        ...mapWorkflowRow({ ...row, resourceId: row.v2ResourceId, snapshot } as unknown as WorkflowRow),
        storageVersion: 2,
      });
    }
    // The join doesn't keep the order the keys were selected in.
    return runs.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }

  /**
   * Lists runs of both storage versions newest first, with optional filters and pagination. With
   * `summary`, each run's snapshot holds only `status`, `timestamp` and `parentWorkflow`. `threadId`
   * filters storage v2 runs only.
   */
  async listWorkflowRuns(args: StorageListWorkflowRunsInput = {}): Promise<WorkflowRuns> {
    const { workflowName, fromDate, toDate, perPage, page, resourceId, threadId, status, summary } = args;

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
    if (fromDate) {
      conditions.push(`${quoteIdentifier('createdAt', 'column name')} >= ?`);
      params.push(transformToSqlValue(fromDate));
    }
    if (toDate) {
      conditions.push(`${quoteIdentifier('createdAt', 'column name')} <= ?`);
      params.push(transformToSqlValue(toDate));
    }
    const v2Conditions = [...conditions];
    const v2Params = [...params];
    if (status) {
      conditions.push(`JSON_EXTRACT(${quoteIdentifier('snapshot', 'column name')}, '$.status') = ?`);
      params.push(status);
      v2Conditions.push('status = ?');
      v2Params.push(status);
    }
    if (threadId) {
      v2Conditions.push('threadId = ?');
      v2Params.push(threadId);
    }

    const v1Where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
    const v2Where = v2Conditions.length ? ` WHERE ${v2Conditions.join(' AND ')}` : '';
    const allParams = [...params, ...v2Params];

    try {
      let total = 0;
      const usePagination = typeof perPage === 'number' && typeof page === 'number';

      if (usePagination) {
        const [countRows] = await this.pool.execute<RowDataPacket[]>(
          `SELECT (SELECT COUNT(*) FROM ${formatTableName(TABLE_WORKFLOW_SNAPSHOT)}${v1Where})
             + (SELECT COUNT(*) FROM ${RUNS}${v2Where}) AS count`,
          allParams,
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

      const select = { v1Where, v2Where, params: allParams, summary, page: paginationClause };
      // A summary is one statement. Otherwise each storage v2 run's entries are read after its header.
      const runs = summary
        ? await this.#selectRuns(this.pool, select)
        : await inSnapshot(this.pool, q => this.#selectRuns(q, select));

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
    storageVersion,
  }: {
    runId: string;
    workflowName?: string;
    storageVersion?: 1 | 2;
  }): Promise<WorkflowRun | null> {
    const where = workflowName ? ' WHERE workflow_name = ? AND run_id = ?' : ' WHERE run_id = ?';
    const params = workflowName ? [workflowName, runId] : [runId];
    try {
      const runs = await inSnapshot(this.pool, q =>
        this.#selectRuns(q, {
          v1Where: storageVersion === 2 ? null : where,
          v2Where: storageVersion === 1 ? null : where,
          params: storageVersion === undefined ? [...params, ...params] : params,
          page: ' LIMIT 1',
        }),
      );
      return runs[0] ?? null;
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
