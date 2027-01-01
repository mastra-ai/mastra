import { continuedResult, retiredPreviousStep } from '@internal/core/workflow-storage';
import { ErrorCategory, ErrorDomain, MastraError } from '@mastra/core/error';
import {
  assertWorkflowStepGuard,
  createStorageErrorId,
  isRunFenceConflictError,
  isWorkflowStepConflictError,
  latestStepResults,
  matchesExpectedWorkflowStatus,
  materializeState,
  mergeWorkflowStepResult,
  pickStateKeys,
  resolveRunFence,
  RUN_FENCING_TABLE_SCHEMAS,
  summarizeStepResult,
  WorkflowsStorage,
  TABLE_WORKFLOW_RUN_ENTRIES,
  TABLE_WORKFLOW_RUN_OWNERS,
  TABLE_WORKFLOW_RUNS,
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
  StatePatchOp,
  StateRef,
  StateVersion,
  StepResultSummary,
  StoredWorkflowRun,
  StoredWorkflowRunHeader,
  WorkflowRunAppendHeader,
  WorkflowRunAppendResult,
  WorkflowRunContinuingAppend,
  WorkflowRunHeader,
  WorkflowStepCompletionGuard,
  WorkflowStepStartGuard,
} from '@mastra/core/storage';
import type { StepResult, WorkflowRunState, WorkflowRunStatus } from '@mastra/core/workflows';
import sql from 'mssql';
import { MssqlDB, resolveMssqlConfig } from '../../db';
import type { MssqlDomainConfig } from '../../db';
import {
  assertRunFence,
  DB_NOW_MS,
  inTransaction,
  retryWriteRace,
  sqlErrorNumber,
  withRunFence,
} from '../../db/run-fencing';
import type { Queryable } from '../../db/run-fencing';
import { getSchemaName, getTableName } from '../utils';
import { MssqlRunJournal, toSnapshot, toStoredHeader } from './run-journal';
import type { Appended, RunKey, StoredRun } from './run-journal';

const RUN_OWNER_COLUMNS = `[generation], [ownerId], [leaseExpiresAt], [updatedAt], ${DB_NOW_MS} AS [nowMs]`;
/** Run ids per query in `getRunOwnerships`, well under SQL Server's 2,100 parameters per request. */
const RUN_OWNERSHIP_BATCH_SIZE = 500;

/** SQL Server's JSON functions refuse JSON nested deeper than 128 levels, and end the transaction. */
const ERR_JSON_TOO_DEEP = 13606;

/** Storage v2 runs one listing transaction reads, so it doesn't hold off their writers for long. */
const JOURNAL_READ_BATCH_SIZE = 50;

const whereClause = (conditions: string[]) => (conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '');

function bindParams(request: sql.Request, params: Record<string, unknown>): sql.Request {
  for (const [name, value] of Object.entries(params)) request.input(name, value);
  return request;
}

/**
 * The summary snapshot `listWorkflowRuns({ summary: true })` returns, from the JSON column `state`
 * (a v1 snapshot or a storage v2 header): `status` and `timestamp`
 * when set, and `parentWorkflow` with only its `workflowId` and `runId` when both are non-empty.
 * Only these paths are read, so `context` is never sent. OPENJSON parses each snapshot once, and
 * FOR JSON PATH leaves out NULL values. A snapshot that isn't valid JSON lists as `{}`, since
 * OPENJSON would fail the whole listing on it. OPENJSON returns one row per element of a JSON
 * array, so `TOP (1)` keeps the summary to one object.
 */
const summarySnapshotSql = (state: string) => `COALESCE(CASE WHEN ISJSON(${state}) = 1 THEN (
    SELECT TOP (1) s.[status],
      TRY_CAST(s.[timestamp] AS BIGINT) AS [timestamp],
      CASE WHEN s.[workflowId] <> '' AND s.[runId] <> '' THEN s.[workflowId] END AS [parentWorkflow.workflowId],
      CASE WHEN s.[workflowId] <> '' AND s.[runId] <> '' THEN s.[runId] END AS [parentWorkflow.runId]
    FROM OPENJSON(${state}) WITH (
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
  #journal: MssqlRunJournal;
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
    this.#journal = new MssqlRunJournal({ schema: schemaName, skipDefaultIndexes });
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
    await this.#journal.createTables(this.pool);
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
    await this.db.clearTable({ tableName: TABLE_WORKFLOW_RUNS as TABLE_NAMES });
    await this.db.clearTable({ tableName: TABLE_WORKFLOW_RUN_ENTRIES as TABLE_NAMES });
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
      ...(row.version === 2 && { storageVersion: 2 as const }),
    };
  }

  /**
   * Selects v1 runs and storage v2 runs as one result, newest first. Each version has its own WHERE
   * clause; `null` leaves it out. With `summary`, each snapshot holds only its summary fields.
   */
  async #selectRuns({
    v1Where,
    v2Where,
    params,
    paging = '',
    summary,
  }: {
    v1Where: string | null;
    v2Where: string | null;
    params: Record<string, unknown>;
    paging?: string;
    summary?: boolean;
  }): Promise<WorkflowRun[]> {
    const branches: string[] = [];
    // The id columns of the two tables have different collations, which a UNION does not combine.
    const ids = `[workflow_name] COLLATE DATABASE_DEFAULT AS [workflow_name], [run_id] COLLATE DATABASE_DEFAULT AS [run_id]`;
    if (v1Where !== null) {
      // A table without resourceId lists without it.
      const resourceId = (await this.#resourceIdColumnExists())
        ? '[resourceId] COLLATE DATABASE_DEFAULT'
        : 'CAST(NULL AS NVARCHAR(400))';
      branches.push(
        `SELECT 1 AS [version], ${ids}, ${resourceId} AS [resourceId],
           ${summary ? summarySnapshotSql('[snapshot]') : '[snapshot]'} AS [snapshot], NULL AS [runToken], [createdAt], [updatedAt], [seq_id]
         FROM ${this.#snapshotTable} ${v1Where}`,
      );
    }
    if (v2Where !== null) {
      branches.push(
        `SELECT 2 AS [version], ${ids}, [resourceId] COLLATE DATABASE_DEFAULT AS [resourceId],
           ${summary ? summarySnapshotSql('[header]') : 'NULL'} AS [snapshot], [runToken], [createdAt], [updatedAt], [seq_id]
         FROM ${this.#journal.runsTable} ${v2Where}`,
      );
    }
    const { recordset } = await retryWriteRace(() =>
      bindParams(this.pool.request(), params).query(
        `SELECT * FROM (${branches.join(' UNION ALL ')}) r ORDER BY [createdAt] DESC, [seq_id] DESC ${paging}`,
      ),
    );
    if (summary) return recordset.map(row => this.parseWorkflowRun(row));

    const snapshots = new Map<string, WorkflowRunState>();
    const runTokens = recordset.flatMap(row => (row.runToken ? [row.runToken] : []));
    for (let start = 0; start < runTokens.length; start += JOURNAL_READ_BATCH_SIZE) {
      const batch = runTokens.slice(start, start + JOURNAL_READ_BATCH_SIZE);
      const runs = await inTransaction(this.pool, tx => this.#journal.readRuns(tx, batch));
      for (const run of runs) snapshots.set(run.row.runToken, toSnapshot(run));
    }
    return recordset.flatMap(row => {
      if (row.version === 1) return [this.parseWorkflowRun(row)];
      // A run deleted since the select above is left out.
      const snapshot = snapshots.get(row.runToken);
      return snapshot ? [this.parseWorkflowRun({ ...row, snapshot })] : [];
    });
  }

  // Storage v2 runs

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

  /** Runs one storage v2 operation in a transaction, behind the run's fence when it has one. */
  async #inJournal<T>(
    operation: string,
    { workflowName, runId }: RunKey,
    fn: (tx: sql.Transaction, run: RunKey) => Promise<T>,
    fenced?: { method: string; fence?: RunFence },
  ): Promise<T> {
    const fence = fenced && resolveRunFence(this, fenced.fence, runId);
    try {
      return await inTransaction(this.pool, async tx => {
        if (fence) await assertRunFence(tx, this.#runOwnersTable, fence, fenced.method);
        return fn(tx, { workflowName, runId });
      });
    } catch (error) {
      if (isRunFenceConflictError(error) || isWorkflowStepConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('MSSQL', operation, 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { workflowName, runId },
        },
        error,
      );
    }
  }

  async #loadStoredRun(run: RunKey): Promise<StoredRun | undefined> {
    const runToken = await this.#journal.findToken(this.pool, run);
    if (runToken === undefined) return undefined;
    const [stored] = await inTransaction(this.pool, tx => this.#journal.readRuns(tx, [runToken]));
    return stored;
  }

  async loadWorkflowRunHeader(run: RunKey): Promise<StoredWorkflowRunHeader | null> {
    return this.#inJournal('LOAD_WORKFLOW_RUN_HEADER', run, async (tx, key) => {
      const row = await this.#journal.readHeader(tx, key);
      return row ? { ...toStoredHeader(row), ...(row.resourceId !== null && { resourceId: row.resourceId }) } : null;
    });
  }

  async loadWorkflowRun({
    successfulSteps,
    ...run
  }: RunKey & { successfulSteps: 'full' | 'summary' }): Promise<StoredWorkflowRun | null> {
    return this.#inJournal('LOAD_WORKFLOW_RUN', run, async (tx, key) => {
      const runToken = await this.#journal.findToken(tx, key);
      const [stored] = runToken === undefined ? [] : await this.#journal.readRuns(tx, [runToken]);
      if (!stored) return null;
      const steps = Object.fromEntries(latestStepResults(stored.entries)) as StoredWorkflowRun['steps'];
      const summarizedStepIds =
        successfulSteps === 'summary'
          ? Object.keys(steps).filter(stepId => stepId !== 'input' && steps[stepId]?.status === 'success')
          : [];
      for (const stepId of summarizedStepIds) {
        steps[stepId] = summarizeStepResult(steps[stepId] as StepResultSummary);
      }
      return {
        ...toStoredHeader(stored.row),
        state: materializeState(stored.entries, { base: stored.base }),
        steps,
        summarizedStepIds,
      };
    });
  }

  async loadWorkflowRunSteps({
    stepIds,
    upToSeq,
    expectedLastSeq,
    expectedRunToken,
    ...run
  }: RunKey & {
    stepIds: string[];
    upToSeq?: number;
    expectedLastSeq?: number;
    expectedRunToken?: string;
  }): Promise<Record<string, StepResult<any, any, any, any>> | null> {
    return this.#inJournal('LOAD_WORKFLOW_RUN_STEPS', run, async (tx, key) => {
      const loaded = await this.#journal.loadSteps(tx, key, stepIds, upToSeq);
      if (!loaded) return null;
      if (expectedLastSeq !== undefined && loaded.row.lastSeq !== expectedLastSeq) return null;
      if (expectedRunToken !== undefined && loaded.row.runToken !== expectedRunToken) return null;
      return loaded.steps;
    });
  }

  async loadWorkflowRunStep({
    stepId,
    ...run
  }: RunKey & { stepId: string }): Promise<
    (StoredWorkflowRunHeader & { steps: Record<string, StepResult<any, any, any, any>> }) | null
  > {
    return this.#inJournal('LOAD_WORKFLOW_RUN_STEP', run, async (tx, key) => {
      const loaded = await this.#journal.loadSteps(tx, key, [stepId]);
      if (!loaded) return null;
      const { row, steps } = loaded;
      return { ...toStoredHeader(row), ...(row.resourceId !== null && { resourceId: row.resourceId }), steps };
    });
  }

  async loadWorkflowRunState({
    seq,
    keys,
    ...run
  }: RunKey & { seq?: number; keys?: string[] }): Promise<Record<string, any> | null> {
    return this.#inJournal('LOAD_WORKFLOW_RUN_STATE', run, async (tx, key) => {
      const state = await this.#journal.loadState(tx, key, seq);
      return state && pickStateKeys(state, keys);
    });
  }

  async updateWorkflowRunHeader({
    opts,
    fence,
    ...run
  }: RunKey & { opts: UpdateWorkflowStateOptions; fence?: RunFence }): Promise<StoredWorkflowRunHeader | undefined> {
    return this.#inJournal('UPDATE_WORKFLOW_RUN_HEADER', run, (tx, key) => this.#journal.patchHeader(tx, key, opts), {
      method: 'updateWorkflowRunHeader',
      fence,
    });
  }

  async writeWorkflowRunCheckpoint({
    fence,
    ...args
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
    return this.#inJournal(
      'WRITE_WORKFLOW_RUN_CHECKPOINT',
      args,
      async (tx, key) => {
        const row = await this.#journal.checkpoint(tx, key, args);
        return row && { lastSeq: row.lastSeq, runToken: row.runToken };
      },
      { method: 'writeWorkflowRunCheckpoint', fence },
    );
  }

  async appendWorkflowRunEntries({
    fence,
    ...args
  }: RunKey & {
    steps: Record<string, StepResult<any, any, any, any>>;
    stepPatches?: Record<string, StatePatchOp[]>;
    state?: Record<string, any>;
    statePatch?: StatePatchOp[];
    startStateSeq?: number;
    fence?: RunFence;
    expectedStatus?: WorkflowRunStatus | WorkflowRunStatus[];
    startGuard?: WorkflowStepStartGuard;
    completionGuard?: WorkflowStepCompletionGuard;
  } & WorkflowRunAppendHeader): Promise<{
    lastSeq: number;
    runToken: string;
    headerApplied?: boolean;
    header?: WorkflowRunHeader;
  } | null> {
    if (args.header) {
      if (args.startGuard || args.completionGuard) throw new Error('Step guards apply to header-less appends');
      if (args.headerPatch) throw new Error('A header patch applies to header-less appends');
    }
    const operation = 'APPEND_WORKFLOW_RUN_ENTRIES';
    const fenced = { method: 'appendWorkflowRunEntries', fence };
    if (args.header) {
      const { header } = args;
      return this.#inJournal(
        operation,
        args,
        async (tx, key) => {
          const row = await this.#journal.appendWithHeader(tx, key, { ...args, header });
          return row && { lastSeq: row.lastSeq, runToken: row.runToken };
        },
        fenced,
      );
    }
    return this.#afterAppend(
      args,
      await this.#inJournal(operation, args, (tx, key) => this.#journal.append(tx, key, args), fenced),
    );
  }

  async #afterAppend({ workflowName, runId }: RunKey, appended: Appended | null) {
    if (!appended) return null;
    const { row, ...patched } = appended;
    await this.checkpointStateIfDue({ workflowName, runId, columns: row });
    return { lastSeq: row.lastSeq, runToken: row.runToken, ...patched };
  }

  /** The named step's stored result is copied inside the database, so it is never sent here. */
  async appendWorkflowRunEntriesContinuing(args: WorkflowRunContinuingAppend): Promise<WorkflowRunAppendResult | null> {
    let appended: Appended | null;
    try {
      appended = await this.#inJournal(
        'APPEND_WORKFLOW_RUN_ENTRIES',
        args,
        (tx, key) => this.#journal.append(tx, key, args),
        { method: 'appendWorkflowRunEntriesContinuing', fence: args.fence },
      );
    } catch (error) {
      if (sqlErrorNumber(error) !== ERR_JSON_TOO_DEEP) throw error;
      // The default loads the stored result and marks it here instead.
      return super.appendWorkflowRunEntriesContinuing(args);
    }
    return this.#afterAppend(args, appended);
  }

  async mergeWorkflowRunStepResult({
    fence,
    ...args
  }: RunKey & {
    stepId: string;
    result: StepResult<any, any, any, any>;
    requestContext?: Record<string, any>;
    statePatch?: StatePatchOp[];
    fence?: RunFence;
  }): Promise<{ lastSeq: number; result: StepResult<any, any, any, any> } | null> {
    const merged = await this.#inJournal(
      'MERGE_WORKFLOW_RUN_STEP_RESULT',
      args,
      (tx, key) => this.#journal.mergeStep(tx, key, args),
      { method: 'mergeWorkflowRunStepResult', fence },
    );
    if (!merged) return null;
    await this.checkpointStateIfDue({ workflowName: args.workflowName, runId: args.runId, columns: merged.row });
    return { lastSeq: merged.row.lastSeq, result: merged.result };
  }

  async appendWorkflowRunStateDraft(
    args: RunKey & ({ on: StateVersion; ops: StatePatchOp[] } | { state: Record<string, any> }),
  ): Promise<{ seq: number }> {
    const { workflowName, runId, ...draft } = args;
    const seq = await this.#inJournal(
      'APPEND_WORKFLOW_RUN_STATE_DRAFT',
      args,
      (tx, key) => this.#journal.appendDraft(tx, key, draft),
      { method: 'appendWorkflowRunStateDraft' },
    );
    if (seq === undefined) throw new Error(`Storage v2 run ${workflowName}/${runId} is not stored`);
    return { seq };
  }

  /**
   * Unfenced: it writes the run's state as of `stateSeq`, which a stale owner rebuilds the same, and
   * only while that is still the run's latest state write.
   */
  protected async writeStateCheckpoint({
    stateSeq,
    state,
    ...run
  }: RunKey & { stateSeq: number; state: Record<string, any> }): Promise<void> {
    await inTransaction(this.pool, tx => this.#journal.writeFullState(tx, run, { stateSeq, state }));
  }

  async dropUnusedStateEntries({
    workflowName,
    runId,
    ...args
  }: RunKey & {
    expectedLastSeq: number;
    expectedRunToken?: string;
    protectDraftSeqs?: readonly number[];
  }): Promise<void> {
    try {
      await inTransaction(this.pool, tx => this.#journal.dropUnusedStateEntries(tx, { workflowName, runId }, args));
    } catch (error) {
      this.logger.warn('Failed to drop unused storage v2 state entries', { workflowName, runId, error });
    }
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
        if (!snapshot && (await this.#journal.findToken(transaction, { workflowName, runId }))) {
          throw new Error(`updateWorkflowResults does not support storage v2 runs (run ${runId})`);
        }
        assertWorkflowStepGuard({ snapshot, stepId, startGuard, completionGuard });
        // A late write must not bring a deleted run back.
        if (!snapshot) return {};

        if (completionGuard?.pruneOnly) {
          snapshot.context[stepId] = continuedResult(snapshot.context[stepId], result);
        } else {
          // Concurrent foreach items each write the whole output array with only their own item set,
          // so merge into the stored result instead of replacing it. The row lock serializes them.
          mergeWorkflowStepResult({ snapshot, stepId, result, requestContext, state });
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
      return await inTransaction(this.pool, async transaction => {
        if (fence) await assertRunFence(transaction, this.#runOwnersTable, fence, 'updateWorkflowState');

        if (storageVersion !== 1) {
          const run = { workflowName, runId };
          if ((await this.#journal.findToken(transaction, run)) !== undefined) {
            const patched = await this.#journal.patchHeader(transaction, run, opts);
            if (!patched) return undefined;
            const [stored] = await this.#journal.readRuns(transaction, [patched.runToken!]);
            return stored && toSnapshot(stored);
          }
          if (storageVersion === 2) return undefined;
        }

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
    const guard =
      expectedStatuses === undefined
        ? ''
        : expectedStatuses.length === 0
          ? ' AND 1 = 0'
          : ` AND JSON_VALUE(target.[snapshot], '$.status') IN (${expectedStatuses.map((_, i) => `@expectedStatus${i}`).join(', ')})`;
    try {
      // Two first writes of a run can both take `WHEN NOT MATCHED`; the loser
      // gets a duplicate key (or a deadlock) and its retry takes `WHEN MATCHED`.
      const resolvedFence = resolveRunFence(this, fence, runId);
      const write = async (q: Queryable) => {
        const request = q.request();
        request.input('workflow_name', workflowName);
        request.input('run_id', runId);
        request.input('resourceId', resourceId);
        request.input('snapshot', JSON.stringify(snapshot));
        request.input('createdAt', sql.DateTime2, createdAt ?? now);
        request.input('updatedAt', sql.DateTime2, updatedAt ?? now);
        expectedStatuses?.forEach((status, i) => request.input(`expectedStatus${i}`, status));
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
      };
      if (expectedLastTriggerEventId !== undefined) {
        // Compared here, since SQL Server can't parse a snapshot nested deeper than 128 levels.
        return await inTransaction(this.pool, async tx => {
          if (resolvedFence) await assertRunFence(tx, this.#runOwnersTable, resolvedFence, 'persistWorkflowSnapshot');
          const stored = await this.#lockSnapshot(tx, workflowName, runId);
          if (stored && (stored.appliedTriggerEventIds?.at(-1) ?? null) !== expectedLastTriggerEventId) return false;
          return write(tx);
        });
      }
      // A fenced write runs in a transaction, which retries on its own.
      if (!resolvedFence) return await retryWriteRace(() => write(this.pool));
      return await withRunFence(this.pool, this.#runOwnersTable, resolvedFence, 'persistWorkflowSnapshot', write);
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
    storageVersion,
  }: {
    workflowName: string;
    runId: string;
    storageVersion?: 1 | 2;
  }): Promise<WorkflowRunStatus | null> {
    try {
      const request = this.pool.request();
      request.input('workflow_name', workflowName);
      request.input('run_id', runId);
      const where = 'WHERE workflow_name = @workflow_name AND run_id = @run_id';
      const v1 = `(SELECT TOP 1 JSON_VALUE([snapshot], '$.status') COLLATE DATABASE_DEFAULT FROM ${this.#snapshotTable} ${where})`;
      const v2 = `(SELECT [status] COLLATE DATABASE_DEFAULT FROM ${this.#journal.runsTable} ${where})`;
      const result = await request.query(
        `SELECT ${storageVersion === 1 ? v1 : storageVersion === 2 ? v2 : `COALESCE(${v2}, ${v1})`} AS status`,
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
    storageVersion,
  }: {
    workflowName: string;
    runId: string;
    storageVersion?: 1 | 2;
  }): Promise<WorkflowRunState | null> {
    try {
      if (storageVersion !== 1) {
        const run = await this.#loadStoredRun({ workflowName, runId });
        if (run) return toSnapshot(run);
        if (storageVersion === 2) return null;
      }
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
    storageVersion,
  }: {
    runId: string;
    workflowName?: string;
    storageVersion?: 1 | 2;
  }): Promise<WorkflowRun | null> {
    try {
      const conditions: string[] = [];
      const params: Record<string, unknown> = {};

      if (runId) {
        conditions.push(`[run_id] = @runId`);
        params.runId = runId;
      }

      if (workflowName) {
        conditions.push(`[workflow_name] = @workflowName`);
        params.workflowName = workflowName;
      }

      const [run] = await this.#selectRuns({
        v1Where: storageVersion === 2 ? null : whereClause(conditions),
        v2Where: storageVersion === 1 ? null : whereClause(conditions),
        params,
        paging: 'OFFSET 0 ROWS FETCH NEXT 1 ROWS ONLY',
      });
      return run ?? null;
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
    const matches = (stored: Pick<WorkflowRunState, 'status' | 'guardedOnlySnapshotId'>) =>
      matchesExpectedWorkflowStatus(stored.status, expectedStatus) &&
      (expectedGuardedOnlySnapshotId === undefined || stored.guardedOnlySnapshotId === expectedGuardedOnlySnapshotId);
    try {
      await inTransaction(this.pool, async transaction => {
        if (fence) await assertRunFence(transaction, this.#runOwnersTable, fence, 'deleteWorkflowRunById');
        if (guarded && storageVersion !== 2) {
          const snapshot = await this.#lockSnapshot(transaction, workflowName, runId);
          if (snapshot && !matches(snapshot)) return;
        }
        if (storageVersion !== 1) {
          const deleted = await this.#journal.delete(
            transaction,
            { workflowName, runId },
            guarded ? matches : undefined,
          );
          if (!deleted || storageVersion === 2) return;
        }
        // XLOCK makes the delete lock the index entry before the row, as a read does. Otherwise it
        // locks the row first, and the two can deadlock.
        await transaction
          .request()
          .input('workflow_name', workflowName)
          .input('run_id', runId)
          .query(
            `DELETE FROM ${this.#snapshotTable} WITH (XLOCK, ROWLOCK) WHERE workflow_name = @workflow_name AND run_id = @run_id`,
          );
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
    threadId,
    status,
    summary,
  }: StorageListWorkflowRunsInput = {}): Promise<WorkflowRuns> {
    try {
      // v1 runs filter on their snapshot JSON, storage v2 runs on their header columns.
      const conditions: string[] = [];
      const v1Conditions: string[] = [];
      const v2Conditions: string[] = [];
      const params: Record<string, unknown> = {};

      if (workflowName) {
        conditions.push(`[workflow_name] = @workflowName`);
        params.workflowName = workflowName;
      }

      if (status) {
        v1Conditions.push(`JSON_VALUE([snapshot], '$.status') = @status`);
        v2Conditions.push(`[status] = @status`);
        params.status = status;
      }

      if (resourceId) {
        if (await this.#resourceIdColumnExists()) {
          v1Conditions.push(`[resourceId] = @resourceId`);
        } else {
          this.logger?.warn?.(`[${TABLE_WORKFLOW_SNAPSHOT}] resourceId column not found. Skipping resourceId filter.`);
        }
        v2Conditions.push(`[resourceId] = @resourceId`);
        params.resourceId = resourceId;
      }

      if (threadId) {
        // Only storage v2 stores the thread id outside the snapshot. The filter may return more
        // runs than asked for, so v1 runs are not filtered by it.
        v2Conditions.push(`[threadId] = @threadId`);
        params.threadId = threadId;
      }

      if (fromDate instanceof Date && !isNaN(fromDate.getTime())) {
        conditions.push(`[createdAt] >= @fromDate`);
        params.fromDate = fromDate.toISOString();
      }

      if (toDate instanceof Date && !isNaN(toDate.getTime())) {
        conditions.push(`[createdAt] <= @toDate`);
        params.toDate = toDate.toISOString();
      }

      const v1Where = whereClause([...conditions, ...v1Conditions]);
      const v2Where = whereClause([...conditions, ...v2Conditions]);
      let total = 0;
      let paging = '';

      const usePagination = typeof perPage === 'number' && typeof page === 'number';
      if (usePagination) {
        const countResult = await retryWriteRace(() =>
          bindParams(this.pool.request(), params).query(
            `SELECT (SELECT COUNT(*) FROM ${this.#snapshotTable} ${v1Where})
               + (SELECT COUNT(*) FROM ${this.#journal.runsTable} ${v2Where}) AS count`,
          ),
        );
        total = Number(countResult.recordset[0]?.count || 0);
        const normalizedPerPage = normalizePerPage(perPage, Number.MAX_SAFE_INTEGER);
        params.perPage = normalizedPerPage;
        params.offset = page * normalizedPerPage;
        paging = 'OFFSET @offset ROWS FETCH NEXT @perPage ROWS ONLY';
      }

      const runs = await this.#selectRuns({ v1Where, v2Where, params, paging, summary });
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
