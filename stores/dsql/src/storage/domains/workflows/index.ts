import { ErrorCategory, ErrorDomain, MastraError } from '@mastra/core/error';
import {
  normalizePerPage,
  TABLE_WORKFLOW_SNAPSHOT,
  TABLE_WORKFLOW_RUN_OWNERS,
  TABLE_SCHEMAS,
  RUN_FENCING_TABLE_SCHEMAS,
  matchesExpectedWorkflowStatus,
  WorkflowsStorage,
  createStorageErrorId,
  isRunFenceConflictError,
  resolveRunFence,
  executeRetentionPrune,
  resolveRetentionTargets,
  retentionCutoffMs,
  mergeWorkflowStepResult,
} from '@mastra/core/storage';
import type {
  ClaimRunOwnershipInput,
  ClaimRunOwnershipResult,
  RenewRunOwnershipInput,
  RenewRunOwnershipResult,
  RunFence,
  RunOwnershipRecord,
  StorageListWorkflowRunsInput,
  UpdateWorkflowStateOptions,
  WorkflowRun,
  WorkflowRuns,
  CreateIndexOptions,
  TABLE_NAMES,
  PruneOptions,
  PruneResult,
  RetentionTablesDescriptor,
  TableRetentionPolicy,
} from '@mastra/core/storage';
import type { StepResult, WorkflowRunState, WorkflowRunStatus } from '@mastra/core/workflows';
import { withRetry } from '../../../shared/retry';
import { DsqlDB, resolveDsqlConfig } from '../../db';
import type { DsqlDomainConfig } from '../../db';
import { assertRunFence, DB_NOW_MS, isRetriableRunFenceWrite, withRunFence } from '../../db/run-fencing';
import type { Queryable } from '../../db/run-fencing';
import { getTableName, getSchemaName } from '../utils';

interface RunOwnerRow {
  /** BIGINT columns come back as strings. */
  generation: string | number;
  ownerId: string;
  leaseExpiresAt: string | number | null;
  nowMs: string | number;
}

const RUN_OWNER_COLUMNS = `generation, "ownerId", "leaseExpiresAt", ${DB_NOW_MS} AS "nowMs"`;

function toRunOwnershipRecord(runId: string, row: RunOwnerRow): RunOwnershipRecord {
  const leaseExpiresAt = row.leaseExpiresAt === null ? null : Number(row.leaseExpiresAt);
  return {
    runId,
    generation: Number(row.generation),
    ownerId: row.ownerId,
    leaseExpiresAt: leaseExpiresAt === null ? null : new Date(leaseExpiresAt),
    live: leaseExpiresAt !== null && leaseExpiresAt > Number(row.nowMs),
  };
}

/**
 * The snapshot fields a `listWorkflowRuns({ summary: true })` row carries instead of the
 * snapshot, so `context` is never sent. The snapshot is stored as TEXT. These columns use only the
 * `::jsonb` cast and `->>` that the status filter already runs on Aurora DSQL, plus `->`, and
 * `summarySnapshot` builds the summary from them in the app.
 */
const SUMMARY_COLUMNS_SQL = [
  `snapshot::jsonb ->> 'status' AS "summaryStatus"`,
  `snapshot::jsonb ->> 'timestamp' AS "summaryTimestamp"`,
  `snapshot::jsonb -> 'parentWorkflow' ->> 'workflowId' AS "summaryParentWorkflowId"`,
  `snapshot::jsonb -> 'parentWorkflow' ->> 'runId' AS "summaryParentRunId"`,
].join(', ');

/**
 * The reduced snapshot of a summary row: `status` and `timestamp` when set, and `parentWorkflow`
 * only when both of its IDs are non-empty strings.
 */
function summarySnapshot(row: Record<string, any>): WorkflowRunState {
  const snapshot: Record<string, unknown> = {};

  if (row.summaryStatus !== null && row.summaryStatus !== undefined) {
    snapshot.status = row.summaryStatus;
  }

  if (row.summaryTimestamp !== null && row.summaryTimestamp !== undefined) {
    snapshot.timestamp = Number(row.summaryTimestamp);
  }

  const { summaryParentWorkflowId: workflowId, summaryParentRunId: runId } = row;
  if (typeof workflowId === 'string' && workflowId !== '' && typeof runId === 'string' && runId !== '') {
    snapshot.parentWorkflow = { workflowId, runId };
  }

  return snapshot as unknown as WorkflowRunState;
}

function parseWorkflowRun(row: Record<string, any>): WorkflowRun {
  let parsedSnapshot: WorkflowRunState | string = row.snapshot as string;
  if (typeof parsedSnapshot === 'string') {
    try {
      parsedSnapshot = JSON.parse(row.snapshot as string) as WorkflowRunState;
    } catch (e) {
      console.warn(`Failed to parse snapshot for workflow ${row.workflow_name}: ${e}`);
    }
  }
  return {
    workflowName: row.workflow_name as string,
    runId: row.run_id as string,
    snapshot: parsedSnapshot,
    resourceId: row.resourceId as string,
    createdAt: new Date(row.createdAtZ || (row.createdAt as string)),
    updatedAt: new Date(row.updatedAtZ || (row.updatedAt as string)),
  };
}

export class WorkflowsDSQL extends WorkflowsStorage {
  #db: DsqlDB;
  #schema: string;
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
    runOwnership: { table: TABLE_WORKFLOW_RUN_OWNERS, column: 'updatedAt', indexed: false, anchorType: 'epoch-ms' },
  };

  constructor(config: DsqlDomainConfig) {
    super();
    const { client, schemaName, skipDefaultIndexes, indexes } = resolveDsqlConfig(config);
    this.#db = new DsqlDB({ client, schemaName });
    this.#schema = schemaName || 'public';
    this.#skipDefaultIndexes = skipDefaultIndexes;
    // Filter indexes to only those for tables managed by this domain
    this.#indexes = indexes?.filter(idx => (WorkflowsDSQL.MANAGED_TABLES as readonly string[]).includes(idx.table));
  }

  supportsConcurrentUpdates(): boolean {
    return true;
  }

  supportsGuardedSnapshotWrites(): boolean {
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
    if (this.#skipDefaultIndexes) {
      // oxlint-disable-next-line no-useless-return -- Preserve the explicit skip-index guard and its property read.
      return;
    }
    // No default indexes for workflows domain
  }

  async init(): Promise<void> {
    await this.#db.createTable({ tableName: TABLE_WORKFLOW_SNAPSHOT, schema: TABLE_SCHEMAS[TABLE_WORKFLOW_SNAPSHOT] });
    await this.#db.alterTable({
      tableName: TABLE_WORKFLOW_SNAPSHOT,
      schema: TABLE_SCHEMAS[TABLE_WORKFLOW_SNAPSHOT],
      ifNotExists: ['resourceId'],
    });
    await this.#db.createTable({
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
    if (!this.#indexes || this.#indexes.length === 0) {
      return;
    }

    for (const indexDef of this.#indexes) {
      try {
        await this.#db.createIndex(indexDef);
      } catch (error) {
        // Log but continue - indexes are performance optimizations
        this.logger?.warn?.(`Failed to create custom index ${indexDef.name}:`, error);
      }
    }
  }

  async prune(policies: Record<string, TableRetentionPolicy>, options?: PruneOptions): Promise<PruneResult[]> {
    const targets = resolveRetentionTargets({
      policies,
      descriptor: WorkflowsDSQL.retentionTables,
      order: ['runOwnership'],
    });
    return executeRetentionPrune({
      domain: 'workflows',
      targets,
      options,
      cutoffFor: (target, now) => retentionCutoffMs(target.policy, now),
      deleteBatch: (target, cutoff, limit) =>
        this.#db.pruneBatch({ tableName: target.table as TABLE_NAMES, column: target.column, cutoff, limit }),
    });
  }

  async dangerouslyClearAll(): Promise<void> {
    await this.#db.clearTable({ tableName: TABLE_WORKFLOW_SNAPSHOT });
    await this.#db.clearTable({ tableName: TABLE_WORKFLOW_RUN_OWNERS as TABLE_NAMES });
  }

  // Aurora DSQL resolves contention at commit rather than with lock waits: a
  // claim, renewal, or fenced write that touched the owner row while another
  // committed against it fails with an OCC conflict, and the retry re-reads it.

  supportsRunFencing(): boolean {
    return true;
  }

  #runOwnersTable(): string {
    return getTableName({ indexName: TABLE_WORKFLOW_RUN_OWNERS, schemaName: getSchemaName(this.#schema) });
  }

  async #readRunOwner(q: Queryable, runId: string): Promise<RunOwnershipRecord | null> {
    const row = await q.oneOrNone<RunOwnerRow>(
      `SELECT ${RUN_OWNER_COLUMNS} FROM ${this.#runOwnersTable()} WHERE "runId" = $1`,
      [runId],
    );
    return row ? toRunOwnershipRecord(runId, row) : null;
  }

  #ownershipError(operation: string, runId: string, error: unknown): MastraError {
    return new MastraError(
      {
        id: createStorageErrorId('DSQL', operation, 'FAILED'),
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
    const table = this.#runOwnersTable();
    try {
      const { result } = await withRetry(
        () =>
          this.#db.client.tx(async (t): Promise<ClaimRunOwnershipResult> => {
            const existing = await t.oneOrNone(`SELECT 1 FROM ${table} WHERE "runId" = $1 FOR UPDATE`, [runId]);
            if (!existing) {
              if (expectedGeneration !== undefined && expectedGeneration !== 0) {
                return { acquired: false, record: null };
              }
              // A concurrent first claim makes this insert fail with an OCC
              // conflict or a duplicate key; the retry sees its row and takes
              // the update path below. The first generation comes from the
              // database clock, so a claim after this row is pruned still
              // outranks a surviving fence.
              const inserted = await t.one<RunOwnerRow>(
                `INSERT INTO ${table} ("runId", generation, "ownerId", "leaseExpiresAt", "updatedAt")
                 VALUES ($1, ${DB_NOW_MS}, $2, ${DB_NOW_MS} + $3, ${DB_NOW_MS})
                 RETURNING ${RUN_OWNER_COLUMNS}`,
                [runId, ownerId, leaseMs],
              );
              return { acquired: true, record: toRunOwnershipRecord(runId, inserted) };
            }
            const claimed = await t.oneOrNone<RunOwnerRow>(
              `UPDATE ${table}
               SET generation = generation + 1, "ownerId" = $2, "leaseExpiresAt" = ${DB_NOW_MS} + $3,
                   "updatedAt" = ${DB_NOW_MS}
               WHERE "runId" = $1
                 AND ($4::bigint IS NULL OR generation = $4)
                 AND ($5::boolean OR "leaseExpiresAt" IS NULL OR "leaseExpiresAt" <= ${DB_NOW_MS})
               RETURNING ${RUN_OWNER_COLUMNS}`,
              [runId, ownerId, leaseMs, expectedGeneration ?? null, force === true],
            );
            if (claimed) return { acquired: true, record: toRunOwnershipRecord(runId, claimed) };
            return { acquired: false, record: await this.#readRunOwner(t, runId) };
          }),
        { isRetriable: isRetriableRunFenceWrite },
      );
      return result;
    } catch (error) {
      throw this.#ownershipError('CLAIM_RUN_OWNERSHIP', runId, error);
    }
  }

  async renewRunOwnership({ leaseMs, ...fence }: RenewRunOwnershipInput): Promise<RenewRunOwnershipResult> {
    try {
      const { result } = await withRetry(async (): Promise<RenewRunOwnershipResult> => {
        const renewed = await this.#db.client.oneOrNone<RunOwnerRow>(
          `UPDATE ${this.#runOwnersTable()}
           SET "leaseExpiresAt" = ${DB_NOW_MS} + $4, "updatedAt" = ${DB_NOW_MS}
           WHERE "runId" = $1 AND generation = $2 AND "ownerId" = $3 AND "leaseExpiresAt" IS NOT NULL
           RETURNING ${RUN_OWNER_COLUMNS}`,
          [fence.runId, fence.generation, fence.ownerId, leaseMs],
        );
        if (renewed) return { renewed: true, record: toRunOwnershipRecord(fence.runId, renewed) };
        return { renewed: false, record: await this.#readRunOwner(this.#db.client, fence.runId) };
      });
      return result;
    } catch (error) {
      throw this.#ownershipError('RENEW_RUN_OWNERSHIP', fence.runId, error);
    }
  }

  async releaseRunOwnership(fence: RunFence): Promise<boolean> {
    try {
      const { result } = await withRetry(() =>
        this.#db.client.oneOrNone(
          `UPDATE ${this.#runOwnersTable()}
           SET "leaseExpiresAt" = NULL, "updatedAt" = ${DB_NOW_MS}
           WHERE "runId" = $1 AND generation = $2 AND "ownerId" = $3
           RETURNING "runId"`,
          [fence.runId, fence.generation, fence.ownerId],
        ),
      );
      return result !== null;
    } catch (error) {
      throw this.#ownershipError('RELEASE_RUN_OWNERSHIP', fence.runId, error);
    }
  }

  async getRunOwnership({ runId }: { runId: string }): Promise<RunOwnershipRecord | null> {
    try {
      return await this.#readRunOwner(this.#db.client, runId);
    } catch (error) {
      throw this.#ownershipError('GET_RUN_OWNERSHIP', runId, error);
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
  }: {
    workflowName: string;
    runId: string;
    stepId: string;
    result: StepResult<any, any, any, any>;
    requestContext: Record<string, any>;
    state?: Record<string, any>;
    fence?: RunFence;
  }): Promise<Record<string, StepResult<any, any, any, any>>> {
    const fence = resolveRunFence(this, explicitFence, runId);
    try {
      const { result: context } = await withRetry(
        async () => {
          return this.#db.client.tx(async t => {
            if (fence) await assertRunFence(t, this.#runOwnersTable(), fence, 'updateWorkflowResults');
            const tableName = getTableName({
              indexName: TABLE_WORKFLOW_SNAPSHOT,
              schemaName: getSchemaName(this.#schema),
            });

            const existingSnapshotResult = await t.oneOrNone<{ snapshot: WorkflowRunState | string }>(
              `SELECT snapshot FROM ${tableName} WHERE workflow_name = $1 AND run_id = $2`,
              [workflowName, runId],
            );

            let snapshot: WorkflowRunState;
            if (!existingSnapshotResult) {
              snapshot = {
                context: {},
                activePaths: [],
                timestamp: Date.now(),
                suspendedPaths: {},
                activeStepsPath: {},
                resumeLabels: {},
                serializedStepGraph: [],
                status: 'pending',
                value: {},
                waitingPaths: {},
                runId,
                requestContext: {},
              } as WorkflowRunState;
            } else {
              const existingSnapshot = existingSnapshotResult.snapshot;
              snapshot = typeof existingSnapshot === 'string' ? JSON.parse(existingSnapshot) : existingSnapshot;
            }

            // Concurrent foreach items each write the whole output array with only their own item set,
            // so merge into the stored result instead of replacing it.
            mergeWorkflowStepResult({ snapshot, stepId, result, requestContext, state });

            const now = new Date();
            await t.none(
              `INSERT INTO ${tableName} (workflow_name, run_id, snapshot, "createdAt", "updatedAt")
               VALUES ($1, $2, $3, $4, $5)
               ON CONFLICT (workflow_name, run_id) DO UPDATE
               SET snapshot = $3, "updatedAt" = $5`,
              [workflowName, runId, JSON.stringify(snapshot), now, now],
            );

            return snapshot.context;
          });
        },
        {
          onRetry: (error, attempt, delay) => {
            this.logger?.warn?.(
              `updateWorkflowResults retry ${attempt} for workflow ${workflowName}/${runId} after ${delay}ms: ${error.message}`,
            );
          },
        },
      );

      return context;
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('DSQL', 'UPDATE_WORKFLOW_RESULTS', 'FAILED'),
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
      const { result } = await withRetry(
        async () => {
          return this.#db.client.tx(async t => {
            if (fence) await assertRunFence(t, this.#runOwnersTable(), fence, 'updateWorkflowState');
            const tableName = getTableName({
              indexName: TABLE_WORKFLOW_SNAPSHOT,
              schemaName: getSchemaName(this.#schema),
            });

            const existingSnapshotResult = await t.oneOrNone<{ snapshot: WorkflowRunState | string }>(
              `SELECT snapshot FROM ${tableName} WHERE workflow_name = $1 AND run_id = $2`,
              [workflowName, runId],
            );

            if (!existingSnapshotResult) {
              return undefined;
            }

            const existingSnapshot = existingSnapshotResult.snapshot;
            const snapshot = typeof existingSnapshot === 'string' ? JSON.parse(existingSnapshot) : existingSnapshot;

            if (!snapshot || !snapshot?.context) {
              throw new Error(`Snapshot not found for runId ${runId}`);
            }

            const { expectedStatus, ...state } = opts;
            if (!matchesExpectedWorkflowStatus(snapshot.status, expectedStatus)) {
              return undefined;
            }

            const updatedSnapshot = { ...snapshot, ...state };

            await t.none(
              `UPDATE ${tableName} SET snapshot = $1, "updatedAt" = $2 WHERE workflow_name = $3 AND run_id = $4`,
              [JSON.stringify(updatedSnapshot), new Date(), workflowName, runId],
            );

            return updatedSnapshot;
          });
        },
        {
          onRetry: (error, attempt, delay) => {
            this.logger?.warn?.(
              `updateWorkflowState retry ${attempt} for workflow ${workflowName}/${runId} after ${delay}ms: ${error.message}`,
            );
          },
        },
      );

      return result;
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('DSQL', 'UPDATE_WORKFLOW_STATE', 'FAILED'),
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
  }: {
    workflowName: string;
    runId: string;
    resourceId?: string;
    snapshot: WorkflowRunState;
    createdAt?: Date;
    updatedAt?: Date;
    fence?: RunFence;
    expectedStatus?: WorkflowRunStatus | WorkflowRunStatus[];
  }): Promise<boolean> {
    try {
      const now = new Date();
      const createdAtValue = createdAt ? createdAt : now;
      const updatedAtValue = updatedAt ? updatedAt : now;
      const resolvedFence = resolveRunFence(this, fence, runId);
      // The status guard sits on the upsert itself, so a concurrent status change can't land
      // between the check and the write. An empty list matches no status.
      const guard = expectedStatus === undefined ? '' : ` WHERE t.snapshot::jsonb ->> 'status' = ANY($7::text[])`;
      const written = await withRetry(() =>
        withRunFence(this.#db.client, this.#runOwnersTable(), resolvedFence, 'persistWorkflowSnapshot', q =>
          q.oneOrNone<{ written: number }>(
            `INSERT INTO ${getTableName({ indexName: TABLE_WORKFLOW_SNAPSHOT, schemaName: getSchemaName(this.#schema) })} AS t (workflow_name, run_id, "resourceId", snapshot, "createdAt", "updatedAt")
                 VALUES ($1, $2, $3, $4, $5, $6)
                 ON CONFLICT (workflow_name, run_id) DO UPDATE
                 SET "resourceId" = $3, snapshot = $4, "updatedAt" = $6${guard}
                 RETURNING 1 AS written`,
            [
              workflowName,
              runId,
              resourceId,
              JSON.stringify(snapshot),
              createdAtValue.toISOString(),
              updatedAtValue.toISOString(),
              ...(expectedStatus === undefined
                ? []
                : [Array.isArray(expectedStatus) ? expectedStatus : [expectedStatus]]),
            ],
          ),
        ),
      );
      return written !== null;
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('DSQL', 'PERSIST_WORKFLOW_SNAPSHOT', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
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
      const row = await this.#db.client.oneOrNone<{ status: unknown }>(
        `SELECT snapshot::jsonb ->> 'status' AS status FROM ${getTableName({ indexName: TABLE_WORKFLOW_SNAPSHOT, schemaName: getSchemaName(this.#schema) })} WHERE "workflow_name" = $1 AND "run_id" = $2 ORDER BY "createdAt" DESC LIMIT 1`,
        [workflowName, runId],
      );
      const status = row?.status;
      return (status ?? null) as WorkflowRunStatus | null;
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('DSQL', 'LOAD_WORKFLOW_RUN_STATUS', 'FAILED'),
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
      const result = await this.#db.load<{ snapshot: WorkflowRunState }>({
        tableName: TABLE_WORKFLOW_SNAPSHOT,
        keys: { workflow_name: workflowName, run_id: runId },
      });

      return result ? result.snapshot : null;
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('DSQL', 'LOAD_WORKFLOW_SNAPSHOT', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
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
      const values: any[] = [];
      let paramIndex = 1;

      if (runId) {
        conditions.push(`run_id = $${paramIndex}`);
        values.push(runId);
        paramIndex++;
      }

      if (workflowName) {
        conditions.push(`workflow_name = $${paramIndex}`);
        values.push(workflowName);
        paramIndex++;
      }

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

      const query = `
          SELECT * FROM ${getTableName({ indexName: TABLE_WORKFLOW_SNAPSHOT, schemaName: getSchemaName(this.#schema) })}
          ${whereClause}
          ORDER BY "createdAt" DESC LIMIT 1
        `;

      const queryValues = values;

      const result = await this.#db.client.oneOrNone(query, queryValues);

      if (!result) {
        return null;
      }

      return parseWorkflowRun(result);
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('DSQL', 'GET_WORKFLOW_RUN_BY_ID', 'FAILED'),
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
    fence,
  }: {
    runId: string;
    workflowName: string;
    fence?: RunFence;
  }): Promise<void> {
    try {
      const resolvedFence = resolveRunFence(this, fence, runId);
      await withRetry(() =>
        withRunFence(this.#db.client, this.#runOwnersTable(), resolvedFence, 'deleteWorkflowRunById', q =>
          q.none(
            `DELETE FROM ${getTableName({ indexName: TABLE_WORKFLOW_SNAPSHOT, schemaName: getSchemaName(this.#schema) })} WHERE run_id = $1 AND workflow_name = $2`,
            [runId, workflowName],
          ),
        ),
      );
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('DSQL', 'DELETE_WORKFLOW_RUN_BY_ID', 'FAILED'),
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
    perPage,
    page,
    resourceId,
    status,
    summary,
  }: StorageListWorkflowRunsInput = {}): Promise<WorkflowRuns> {
    try {
      const conditions: string[] = [];
      const values: any[] = [];
      let paramIndex = 1;

      if (workflowName) {
        conditions.push(`workflow_name = $${paramIndex}`);
        values.push(workflowName);
        paramIndex++;
      }

      if (status) {
        conditions.push(`snapshot::jsonb ->> 'status' = $${paramIndex}`);
        values.push(status);
        paramIndex++;
      }

      if (resourceId) {
        const hasResourceId = await this.#db.hasColumn(TABLE_WORKFLOW_SNAPSHOT, 'resourceId');
        if (hasResourceId) {
          conditions.push(`"resourceId" = $${paramIndex}`);
          values.push(resourceId);
          paramIndex++;
        } else {
          console.warn(`[${TABLE_WORKFLOW_SNAPSHOT}] resourceId column not found. Skipping resourceId filter.`);
        }
      }

      if (fromDate) {
        conditions.push(`"createdAt" >= $${paramIndex}`);
        values.push(fromDate instanceof Date ? fromDate.toISOString() : fromDate);
        paramIndex++;
      }

      if (toDate) {
        conditions.push(`"createdAt" <= $${paramIndex}`);
        values.push(toDate instanceof Date ? toDate.toISOString() : toDate);
        paramIndex++;
      }
      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

      let total = 0;
      const usePagination = typeof perPage === 'number' && typeof page === 'number';
      if (usePagination) {
        const countResult = await this.#db.client.one(
          `SELECT COUNT(*) as count FROM ${getTableName({ indexName: TABLE_WORKFLOW_SNAPSHOT, schemaName: getSchemaName(this.#schema) })} ${whereClause}`,
          values,
        );
        total = Number(countResult.count);
      }

      const normalizedPerPage = usePagination ? normalizePerPage(perPage, Number.MAX_SAFE_INTEGER) : 0;
      const offset = usePagination ? page! * normalizedPerPage : undefined;

      // On older tables createTable adds the Z columns and init() adds resourceId, so they can be named here.
      const columns = summary
        ? `workflow_name, run_id, "resourceId", ${SUMMARY_COLUMNS_SQL}, "createdAt", "createdAtZ", "updatedAt", "updatedAtZ"`
        : '*';
      const query = `
          SELECT ${columns} FROM ${getTableName({ indexName: TABLE_WORKFLOW_SNAPSHOT, schemaName: getSchemaName(this.#schema) })}
          ${whereClause}
          ORDER BY "createdAt" DESC
          ${usePagination ? ` LIMIT $${paramIndex} OFFSET $${paramIndex + 1}` : ''}
        `;

      const queryValues = usePagination ? [...values, normalizedPerPage, offset] : values;

      const result = await this.#db.client.manyOrNone(query, queryValues);

      const runs = (result || []).map(row => {
        return summary ? { ...parseWorkflowRun(row), snapshot: summarySnapshot(row) } : parseWorkflowRun(row);
      });

      return { runs, total: total || runs.length };
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('DSQL', 'LIST_WORKFLOW_RUNS', 'FAILED'),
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
