import { ErrorCategory, ErrorDomain, MastraError } from '@mastra/core/error';
import {
  assertWorkflowStepGuard,
  createStorageErrorId,
  isRunFenceConflictError,
  isWorkflowStepConflictError,
  matchesExpectedWorkflowStatus,
  resolveRunFence,
  RUN_FENCING_TABLE_SCHEMAS,
  WorkflowsStorage,
  TABLE_WORKFLOW_RUN_OWNERS,
  TABLE_WORKFLOW_SNAPSHOT,
  TABLE_SCHEMAS,
  normalizePerPage,
  executeRetentionPrune,
  resolveRetentionTargets,
  retentionCutoffMs,
} from '@mastra/core/storage';
import type {
  ClaimRunOwnershipInput,
  ClaimRunOwnershipResult,
  RenewRunOwnershipInput,
  RenewRunOwnershipResult,
  RunFence,
  RunOwnershipRecord,
  StorageListWorkflowRunsInput,
  TABLE_NAMES,
  WorkflowRun,
  WorkflowRuns,
  UpdateWorkflowStateOptions,
  CreateIndexOptions,
  PruneOptions,
  PruneResult,
  RetentionTablesDescriptor,
  TableRetentionPolicy,
  WorkflowStepCompletionGuard,
  WorkflowStepStartGuard,
} from '@mastra/core/storage';
import type { StepResult, WorkflowRunState, WorkflowRunStatus } from '@mastra/core/workflows';
import sql from 'mssql';
import { MssqlDB, resolveMssqlConfig } from '../../db';
import type { MssqlDomainConfig } from '../../db';
import { assertRunFence, DB_NOW_MS, inTransaction, retryWriteRace, withRunFence } from '../../db/run-fencing';
import type { Queryable } from '../../db/run-fencing';
import { getSchemaName, getTableName } from '../utils';
import { continuedResult, retiredPreviousStep } from './step-guards';

const RUN_OWNER_COLUMNS = `[generation], [ownerId], [leaseExpiresAt], [updatedAt], ${DB_NOW_MS} AS [nowMs]`;
/** Run ids per query in `getRunOwnerships`, well under SQL Server's 2,100 parameters per request. */
const RUN_OWNERSHIP_BATCH_SIZE = 500;

/**
 * The summary snapshot `listWorkflowRuns({ summary: true })` returns: `status` and `timestamp`
 * when set, and `parentWorkflow` with only its `workflowId` and `runId` when both are non-empty.
 * Only these paths are read, so `context` is never sent. OPENJSON parses each snapshot once, and
 * FOR JSON PATH leaves out NULL values. A snapshot that isn't valid JSON lists as `{}`, since
 * OPENJSON would fail the whole listing on it. OPENJSON returns one row per element of a JSON
 * array, so `TOP (1)` keeps the summary to one object.
 */
const SUMMARY_SNAPSHOT_SQL = `COALESCE(CASE WHEN ISJSON([snapshot]) = 1 THEN (
    SELECT TOP (1) s.[status],
      TRY_CAST(s.[timestamp] AS BIGINT) AS [timestamp],
      CASE WHEN s.[workflowId] <> '' AND s.[runId] <> '' THEN s.[workflowId] END AS [parentWorkflow.workflowId],
      CASE WHEN s.[workflowId] <> '' AND s.[runId] <> '' THEN s.[runId] END AS [parentWorkflow.runId]
    FROM OPENJSON([snapshot]) WITH (
      [status] NVARCHAR(MAX) '$.status',
      [timestamp] NVARCHAR(64) '$.timestamp',
      [workflowId] NVARCHAR(MAX) '$.parentWorkflow.workflowId',
      [runId] NVARCHAR(MAX) '$.parentWorkflow.runId'
    ) AS s
    FOR JSON PATH, WITHOUT_ARRAY_WRAPPER) END, '{}')`;

function toRunOwnershipRecord(runId: string, row: Record<string, unknown>): RunOwnershipRecord {
  // The driver returns BIGINT columns as strings.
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

export class WorkflowsMSSQL extends WorkflowsStorage {
  public pool: sql.ConnectionPool;
  private db: MssqlDB;
  private schema?: string;
  private needsConnect: boolean;
  private skipDefaultIndexes?: boolean;
  private indexes?: CreateIndexOptions[];
  /** Set once the snapshot table is seen with a `resourceId` column, which is never dropped. */
  #hasResourceIdColumn = false;

  /** Tables managed by this domain */
  static readonly MANAGED_TABLES = [TABLE_WORKFLOW_SNAPSHOT] as const;

  /**
   * Tables `prune()` can clean up. Run ownership rows anchor on `updatedAt` (epoch ms), which every
   * claim, renewal and release refreshes, so a live execution's row is never
   * older than its renew interval.
   */
  static override readonly retentionTables: RetentionTablesDescriptor = {
    runOwnership: { table: TABLE_WORKFLOW_RUN_OWNERS, column: 'updatedAt', indexed: false, anchorType: 'epoch-ms' },
  };

  constructor(config: MssqlDomainConfig) {
    super();
    const { pool, schemaName, skipDefaultIndexes, indexes, needsConnect } = resolveMssqlConfig(config);
    this.pool = pool;
    this.schema = schemaName;
    this.db = new MssqlDB({ pool, schemaName, skipDefaultIndexes });
    this.needsConnect = needsConnect;
    this.skipDefaultIndexes = skipDefaultIndexes;
    // Filter indexes to only those for tables managed by this domain
    this.indexes = indexes?.filter(idx => (WorkflowsMSSQL.MANAGED_TABLES as readonly string[]).includes(idx.table));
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
   * Currently no default indexes are defined for workflows.
   */
  getDefaultIndexDefinitions(): CreateIndexOptions[] {
    return [];
  }

  /**
   * Creates default indexes for optimal query performance.
   * Currently no default indexes are defined for workflows.
   */
  async createDefaultIndexes(): Promise<void> {
    if (this.skipDefaultIndexes) {
      // oxlint-disable-next-line no-useless-return -- Preserve the explicit skip-index guard and its property read.
      return;
    }
    // No default indexes for workflows domain
  }

  async init(): Promise<void> {
    if (this.needsConnect) {
      await this.pool.connect();
      this.needsConnect = false;
    }
    await this.db.createTable({ tableName: TABLE_WORKFLOW_SNAPSHOT, schema: TABLE_SCHEMAS[TABLE_WORKFLOW_SNAPSHOT] });
    await this.db.createTable({
      tableName: TABLE_WORKFLOW_RUN_OWNERS as TABLE_NAMES,
      schema: RUN_FENCING_TABLE_SCHEMAS[TABLE_WORKFLOW_RUN_OWNERS],
    });
    await this.createDefaultIndexes();
    await this.createCustomIndexes();
  }

  /**
   * Creates custom user-defined indexes for this domain's tables.
   */
  async createCustomIndexes(): Promise<void> {
    if (!this.indexes || this.indexes.length === 0) {
      return;
    }

    for (const indexDef of this.indexes) {
      try {
        await this.db.createIndex(indexDef);
      } catch (error) {
        // Log but continue - indexes are performance optimizations
        this.logger?.warn?.(`Failed to create custom index ${indexDef.name}:`, error);
      }
    }
  }

  async prune(policies: Record<string, TableRetentionPolicy>, options?: PruneOptions): Promise<PruneResult[]> {
    const targets = resolveRetentionTargets({
      policies,
      descriptor: WorkflowsMSSQL.retentionTables,
      order: ['runOwnership'],
    });
    return executeRetentionPrune({
      domain: 'workflows',
      targets,
      options,
      cutoffFor: (target, now) => retentionCutoffMs(target.policy, now),
      deleteBatch: (target, cutoff, limit) =>
        this.db.pruneBatch({ tableName: target.table as TABLE_NAMES, column: target.column, cutoff, limit }),
    });
  }

  async dangerouslyClearAll(): Promise<void> {
    await this.db.clearTable({ tableName: TABLE_WORKFLOW_SNAPSHOT });
    await this.db.clearTable({ tableName: TABLE_WORKFLOW_RUN_OWNERS as TABLE_NAMES });
  }

  get #runOwnersTable(): string {
    return getTableName({ indexName: TABLE_WORKFLOW_RUN_OWNERS, schemaName: getSchemaName(this.schema) });
  }

  async #readRunOwner(q: Queryable, runId: string): Promise<RunOwnershipRecord | null> {
    const result = await q
      .request()
      .input('runId', runId)
      .query(`SELECT ${RUN_OWNER_COLUMNS} FROM ${this.#runOwnersTable} WHERE [runId] = @runId`);
    const row = result.recordset[0];
    return row ? toRunOwnershipRecord(runId, row) : null;
  }

  supportsRunFencing(): boolean {
    return true;
  }

  #ownershipError(operation: string, runId: string, error: unknown): MastraError {
    return new MastraError(
      {
        id: createStorageErrorId('MSSQL', operation, 'FAILED'),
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
    const table = this.#runOwnersTable;
    try {
      return await inTransaction(this.pool, async transaction => {
        const existing = await transaction
          .request()
          .input('runId', runId)
          .query(`SELECT [generation] FROM ${table} WITH (UPDLOCK, HOLDLOCK) WHERE [runId] = @runId`);
        if (existing.recordset.length === 0) {
          if (expectedGeneration !== undefined && expectedGeneration !== 0) {
            return { acquired: false, record: null };
          }
          // The first generation comes from the database clock, so a claim
          // after this row is pruned still outranks a surviving fence.
          await transaction
            .request()
            .input('runId', runId)
            .input('ownerId', ownerId)
            .input('leaseMs', sql.BigInt, leaseMs)
            .query(
              `INSERT INTO ${table} ([runId], [generation], [ownerId], [leaseExpiresAt], [updatedAt])
               VALUES (@runId, ${DB_NOW_MS}, @ownerId, ${DB_NOW_MS} + @leaseMs, ${DB_NOW_MS})`,
            );
          return { acquired: true, record: (await this.#readRunOwner(transaction, runId))! };
        }
        const updated = await transaction
          .request()
          .input('runId', runId)
          .input('ownerId', ownerId)
          .input('leaseMs', sql.BigInt, leaseMs)
          .input('expectedGeneration', sql.BigInt, expectedGeneration ?? null)
          .input('force', sql.Bit, force === true)
          .query(
            `UPDATE ${table}
             SET [generation] = [generation] + 1, [ownerId] = @ownerId, [leaseExpiresAt] = ${DB_NOW_MS} + @leaseMs,
                 [updatedAt] = ${DB_NOW_MS}
             WHERE [runId] = @runId
               AND (@expectedGeneration IS NULL OR [generation] = @expectedGeneration)
               AND (@force = 1 OR [leaseExpiresAt] IS NULL OR [leaseExpiresAt] <= ${DB_NOW_MS})`,
          );
        const record = await this.#readRunOwner(transaction, runId);
        return updated.rowsAffected[0] === 1 && record ? { acquired: true, record } : { acquired: false, record };
      });
    } catch (error) {
      throw this.#ownershipError('CLAIM_RUN_OWNERSHIP', runId, error);
    }
  }

  async renewRunOwnership({ leaseMs, ...fence }: RenewRunOwnershipInput): Promise<RenewRunOwnershipResult> {
    try {
      return await inTransaction(this.pool, async transaction => {
        const updated = await transaction
          .request()
          .input('runId', fence.runId)
          .input('generation', sql.BigInt, fence.generation)
          .input('ownerId', fence.ownerId)
          .input('leaseMs', sql.BigInt, leaseMs)
          .query(
            `UPDATE ${this.#runOwnersTable}
             SET [leaseExpiresAt] = ${DB_NOW_MS} + @leaseMs, [updatedAt] = ${DB_NOW_MS}
             WHERE [runId] = @runId AND [generation] = @generation AND [ownerId] = @ownerId
               AND [leaseExpiresAt] IS NOT NULL`,
          );
        const record = await this.#readRunOwner(transaction, fence.runId);
        return updated.rowsAffected[0] === 1 && record ? { renewed: true, record } : { renewed: false, record };
      });
    } catch (error) {
      throw this.#ownershipError('RENEW_RUN_OWNERSHIP', fence.runId, error);
    }
  }

  async releaseRunOwnership(fence: RunFence): Promise<boolean> {
    try {
      const updated = await this.pool
        .request()
        .input('runId', fence.runId)
        .input('generation', sql.BigInt, fence.generation)
        .input('ownerId', fence.ownerId)
        .query(
          `UPDATE ${this.#runOwnersTable} SET [leaseExpiresAt] = NULL, [updatedAt] = ${DB_NOW_MS}
           WHERE [runId] = @runId AND [generation] = @generation AND [ownerId] = @ownerId`,
        );
      return updated.rowsAffected[0] === 1;
    } catch (error) {
      throw this.#ownershipError('RELEASE_RUN_OWNERSHIP', fence.runId, error);
    }
  }

  async getRunOwnership({ runId }: { runId: string }): Promise<RunOwnershipRecord | null> {
    try {
      return await this.#readRunOwner(this.pool, runId);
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
        const request = this.pool.request();
        chunk.forEach((runId, i) => request.input(`runId${i}`, runId));
        // Joining the requested ids lets the column's collation match them, as the single-run
        // read does (case, trailing spaces), and returns each record under the id asked for.
        const result = await request.query(
          `SELECT j.[reqId], ${RUN_OWNER_COLUMNS}
           FROM (VALUES ${chunk.map((_, i) => `(@runId${i})`).join(', ')}) AS j ([reqId])
           JOIN ${this.#runOwnersTable} o ON o.[runId] = j.[reqId]`,
        );

        const rows: Record<string, unknown>[] = result.recordset;
        for (const row of rows) {
          const runId = String(row.reqId);
          records.set(runId, toRunOwnershipRecord(runId, row));
        }
      }

      return records;
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('MSSQL', 'GET_RUN_OWNERSHIPS', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { runCount: ids.length },
        },
        error,
      );
    }
  }

  /** Whether the snapshot table has `resourceId`, which tables created before it existed lack. */
  async #resourceIdColumnExists(): Promise<boolean> {
    if (!this.#hasResourceIdColumn) {
      this.#hasResourceIdColumn = await this.db.hasColumn(TABLE_WORKFLOW_SNAPSHOT, 'resourceId');
    }

    return this.#hasResourceIdColumn;
  }

  private parseWorkflowRun(row: any): WorkflowRun {
    let parsedSnapshot: WorkflowRunState | string = row.snapshot as string;
    if (typeof parsedSnapshot === 'string') {
      try {
        parsedSnapshot = JSON.parse(row.snapshot as string) as WorkflowRunState;
      } catch (e) {
        this.logger?.warn?.(`Failed to parse snapshot for workflow ${row.workflow_name}:`, e);
      }
    }
    return {
      workflowName: row.workflow_name,
      runId: row.run_id,
      snapshot: parsedSnapshot,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      resourceId: row.resourceId,
    };
  }

  get #snapshotTable(): string {
    return getTableName({ indexName: TABLE_WORKFLOW_SNAPSHOT, schemaName: getSchemaName(this.schema) });
  }

  /** The run's v1 snapshot, locked until the transaction ends, or null when it isn't stored. */
  async #lockSnapshot(
    transaction: sql.Transaction,
    workflowName: string,
    runId: string,
  ): Promise<WorkflowRunState | null> {
    const result = await transaction
      .request()
      .input('workflow_name', workflowName)
      .input('run_id', runId)
      .query(
        `SELECT snapshot FROM ${this.#snapshotTable} WITH (UPDLOCK, HOLDLOCK) WHERE workflow_name = @workflow_name AND run_id = @run_id`,
      );
    const row = result.recordset[0];
    return row ? JSON.parse(row.snapshot) : null;
  }

  /** Replaces the snapshot of a run `#lockSnapshot` returned. */
  async #writeSnapshot(
    transaction: sql.Transaction,
    workflowName: string,
    runId: string,
    snapshot: WorkflowRunState,
  ): Promise<void> {
    await transaction
      .request()
      .input('snapshot', JSON.stringify(snapshot))
      .input('workflow_name', workflowName)
      .input('run_id', runId)
      .input('updatedAt', sql.DateTime2, new Date())
      .query(
        `UPDATE ${this.#snapshotTable} SET snapshot = @snapshot, [updatedAt] = @updatedAt WHERE workflow_name = @workflow_name AND run_id = @run_id`,
      );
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
    requestContext: Record<string, any>;
    state?: Record<string, any>;
    fence?: RunFence;
    startGuard?: WorkflowStepStartGuard;
    completionGuard?: WorkflowStepCompletionGuard;
  }): Promise<Record<string, StepResult<any, any, any, any>>> {
    const fence = resolveRunFence(this, explicitFence, runId);

    try {
      return await inTransaction(this.pool, async transaction => {
        if (fence) await assertRunFence(transaction, this.#runOwnersTable, fence, 'updateWorkflowResults');

        const snapshot = await this.#lockSnapshot(transaction, workflowName, runId);
        assertWorkflowStepGuard({ snapshot, stepId, startGuard, completionGuard });
        // A late write must not bring a deleted run back.
        if (!snapshot) return {};

        if (completionGuard?.pruneOnly) {
          snapshot.context[stepId] = continuedResult(snapshot.context[stepId], result);
        } else {
          snapshot.context[stepId] = result;
          if (state !== undefined) {
            (snapshot.context as Record<string, unknown>).__state = state;
          }
          snapshot.requestContext = { ...snapshot.requestContext, ...requestContext };
        }
        const retired = retiredPreviousStep(snapshot.context, stepId, startGuard);
        if (retired) snapshot.context[retired[0]] = retired[1];

        await this.#writeSnapshot(transaction, workflowName, runId, snapshot);
        return snapshot.context;
      });
    } catch (error) {
      if (isRunFenceConflictError(error) || isWorkflowStepConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('MSSQL', 'UPDATE_WORKFLOW_RESULTS', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: {
            workflowName,
            runId,
            stepId,
          },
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
      return await inTransaction(this.pool, async transaction => {
        if (fence) await assertRunFence(transaction, this.#runOwnersTable, fence, 'updateWorkflowState');

        const snapshot = await this.#lockSnapshot(transaction, workflowName, runId);
        if (!snapshot) return undefined;
        if (!snapshot.context) {
          throw new MastraError(
            {
              id: createStorageErrorId('MSSQL', 'UPDATE_WORKFLOW_STATE', 'SNAPSHOT_NOT_FOUND'),
              domain: ErrorDomain.STORAGE,
              category: ErrorCategory.SYSTEM,
              details: {
                workflowName,
                runId,
              },
            },
            new Error(`Snapshot not found for runId ${runId}`),
          );
        }

        const { expectedStatus, ...state } = opts;
        if (!matchesExpectedWorkflowStatus(snapshot.status, expectedStatus)) return undefined;

        // Merge the new options with the existing snapshot
        const updatedSnapshot = { ...snapshot, ...state } as WorkflowRunState;
        await this.#writeSnapshot(transaction, workflowName, runId, updatedSnapshot);
        return updatedSnapshot;
      });
    } catch (error) {
      if (error instanceof MastraError) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('MSSQL', 'UPDATE_WORKFLOW_STATE', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: {
            workflowName,
            runId,
          },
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
          ? ' AND 1 = 0'
          : ` AND JSON_VALUE(target.[snapshot], '$.status') IN (${expectedStatuses.map((_, i) => `@expectedStatus${i}`).join(', ')})`;
    if (expectedLastTriggerEventId !== undefined) {
      // INTERSECT matches two NULLs, which `=` does not.
      guard += ` AND EXISTS (
        SELECT (SELECT TOP (1) [value] FROM OPENJSON(target.[snapshot], '$.appliedTriggerEventIds') ORDER BY CAST([key] AS INT) DESC)
        INTERSECT SELECT @expectedLastTriggerEventId)`;
    }
    try {
      // Two first writes of a run can both take `WHEN NOT MATCHED`; the loser
      // gets a duplicate key (or a deadlock) and its retry takes `WHEN MATCHED`.
      return await retryWriteRace(() =>
        withRunFence(
          this.pool,
          this.#runOwnersTable,
          resolveRunFence(this, fence, runId),
          'persistWorkflowSnapshot',
          async q => {
            const request = q.request();
            request.input('workflow_name', workflowName);
            request.input('run_id', runId);
            request.input('resourceId', resourceId);
            request.input('snapshot', JSON.stringify(snapshot));
            request.input('createdAt', sql.DateTime2, createdAt ?? now);
            request.input('updatedAt', sql.DateTime2, updatedAt ?? now);
            expectedStatuses?.forEach((status, i) => request.input(`expectedStatus${i}`, status));
            if (expectedLastTriggerEventId !== undefined) {
              request.input('expectedLastTriggerEventId', sql.NVarChar, expectedLastTriggerEventId);
            }
            const mergeSql = `MERGE INTO ${this.#snapshotTable} AS target
            USING (SELECT @workflow_name AS workflow_name, @run_id AS run_id) AS src
            ON target.workflow_name = src.workflow_name AND target.run_id = src.run_id
            WHEN MATCHED${guard} THEN UPDATE SET
              resourceId = COALESCE(@resourceId, target.resourceId),
              snapshot = @snapshot,
              [updatedAt] = @updatedAt
            ${
              requireStoredRun
                ? ''
                : `WHEN NOT MATCHED THEN INSERT (workflow_name, run_id, resourceId, snapshot, [createdAt], [updatedAt])
              VALUES (@workflow_name, @run_id, @resourceId, @snapshot, @createdAt, @updatedAt)`
            };`;
            const result = await request.query(mergeSql);
            return (result.rowsAffected[0] ?? 0) > 0;
          },
        ),
      );
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('MSSQL', 'PERSIST_WORKFLOW_SNAPSHOT', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: {
            workflowName,
            runId,
          },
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
      const request = this.pool.request();
      request.input('workflow_name', workflowName);
      request.input('run_id', runId);
      const result = await request.query(
        `SELECT TOP 1 JSON_VALUE([snapshot], '$.status') AS status FROM ${getTableName({ indexName: TABLE_WORKFLOW_SNAPSHOT, schemaName: getSchemaName(this.schema) })} WHERE workflow_name = @workflow_name AND run_id = @run_id`,
      );
      const status: unknown = result.recordset?.[0]?.status;
      return (status ?? null) as WorkflowRunStatus | null;
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('MSSQL', 'LOAD_WORKFLOW_RUN_STATUS', 'FAILED'),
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
      const result = await this.db.load({
        tableName: TABLE_WORKFLOW_SNAPSHOT,
        keys: {
          workflow_name: workflowName,
          run_id: runId,
        },
      });
      if (!result) {
        return null;
      }
      return (result as any).snapshot;
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('MSSQL', 'LOAD_WORKFLOW_SNAPSHOT', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: {
            workflowName,
            runId,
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
    try {
      const conditions: string[] = [];
      const paramMap: Record<string, any> = {};

      if (runId) {
        conditions.push(`[run_id] = @runId`);
        paramMap['runId'] = runId;
      }

      if (workflowName) {
        conditions.push(`[workflow_name] = @workflowName`);
        paramMap['workflowName'] = workflowName;
      }

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const tableName = getTableName({ indexName: TABLE_WORKFLOW_SNAPSHOT, schemaName: getSchemaName(this.schema) });
      const query = `SELECT * FROM ${tableName} ${whereClause}`;
      const request = this.pool.request();
      Object.entries(paramMap).forEach(([key, value]) => request.input(key, value));
      const result = await request.query(query);

      if (!result.recordset || result.recordset.length === 0) {
        return null;
      }

      return this.parseWorkflowRun(result.recordset[0]);
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('MSSQL', 'GET_WORKFLOW_RUN_BY_ID', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: {
            runId,
            workflowName: workflowName || '',
          },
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
    const matches = (stored: Pick<WorkflowRunState, 'status' | 'guardedOnlySnapshotId'>) =>
      matchesExpectedWorkflowStatus(stored.status, expectedStatus) &&
      (expectedGuardedOnlySnapshotId === undefined || stored.guardedOnlySnapshotId === expectedGuardedOnlySnapshotId);
    try {
      await inTransaction(this.pool, async transaction => {
        if (fence) await assertRunFence(transaction, this.#runOwnersTable, fence, 'deleteWorkflowRunById');
        if (guarded) {
          const snapshot = await this.#lockSnapshot(transaction, workflowName, runId);
          if (snapshot && !matches(snapshot)) return;
        }
        await transaction
          .request()
          .input('workflow_name', workflowName)
          .input('run_id', runId)
          .query(`DELETE FROM ${this.#snapshotTable} WHERE workflow_name = @workflow_name AND run_id = @run_id`);
      });
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('MSSQL', 'DELETE_WORKFLOW_RUN_BY_ID', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: {
            runId,
            workflowName,
          },
        },
        error,
      );
    }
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
    try {
      const conditions: string[] = [];
      const paramMap: Record<string, any> = {};

      if (workflowName) {
        conditions.push(`[workflow_name] = @workflowName`);
        paramMap['workflowName'] = workflowName;
      }

      if (status) {
        conditions.push(`JSON_VALUE([snapshot], '$.status') = @status`);
        paramMap['status'] = status;
      }

      if (resourceId) {
        if (await this.#resourceIdColumnExists()) {
          conditions.push(`[resourceId] = @resourceId`);
          paramMap['resourceId'] = resourceId;
        } else {
          this.logger?.warn?.(`[${TABLE_WORKFLOW_SNAPSHOT}] resourceId column not found. Skipping resourceId filter.`);
        }
      }

      if (fromDate instanceof Date && !isNaN(fromDate.getTime())) {
        conditions.push(`[createdAt] >= @fromDate`);
        paramMap[`fromDate`] = fromDate.toISOString();
      }

      if (toDate instanceof Date && !isNaN(toDate.getTime())) {
        conditions.push(`[createdAt] <= @toDate`);
        paramMap[`toDate`] = toDate.toISOString();
      }

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      let total = 0;
      const tableName = getTableName({ indexName: TABLE_WORKFLOW_SNAPSHOT, schemaName: getSchemaName(this.schema) });
      const request = this.pool.request();
      Object.entries(paramMap).forEach(([key, value]) => {
        if (value instanceof Date) {
          request.input(key, sql.DateTime, value);
        } else {
          request.input(key, value);
        }
      });

      const usePagination = typeof perPage === 'number' && typeof page === 'number';
      if (usePagination) {
        const countQuery = `SELECT COUNT(*) as count FROM ${tableName} ${whereClause}`;
        const countResult = await request.query(countQuery);
        total = Number(countResult.recordset[0]?.count || 0);
      }

      let columns = '*';
      if (summary) {
        // A table without resourceId lists without it, as `SELECT *` lists it.
        const resourceIdColumn = (await this.#resourceIdColumnExists()) ? '[resourceId], ' : '';
        columns = `[workflow_name], [run_id], ${resourceIdColumn}${SUMMARY_SNAPSHOT_SQL} AS [snapshot], [createdAt], [updatedAt]`;
      }

      let query = `SELECT ${columns} FROM ${tableName} ${whereClause} ORDER BY [createdAt] DESC, [seq_id] DESC`;
      if (usePagination) {
        const normalizedPerPage = normalizePerPage(perPage, Number.MAX_SAFE_INTEGER);
        const offset = page! * normalizedPerPage;
        query += ` OFFSET @offset ROWS FETCH NEXT @perPage ROWS ONLY`;
        request.input('perPage', normalizedPerPage);
        request.input('offset', offset);
      }
      const result = await request.query(query);
      const runs = (result.recordset || []).map(row => this.parseWorkflowRun(row));
      return { runs, total: total || runs.length };
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('MSSQL', 'LIST_WORKFLOW_RUNS', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: {
            workflowName: workflowName || 'all',
          },
        },
        error,
      );
    }
  }
}
