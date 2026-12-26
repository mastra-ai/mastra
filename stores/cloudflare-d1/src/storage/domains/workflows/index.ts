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
  StoredWorkflowRun,
  StoredWorkflowRunHeader,
  TABLE_NAMES,
  UpdateWorkflowStateOptions,
  WorkflowRunHeader,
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
  TABLE_WORKFLOW_RUN_ENTRIES,
  TABLE_WORKFLOW_RUN_OWNERS,
  TABLE_WORKFLOW_RUNS,
  TABLE_WORKFLOW_SNAPSHOT,
  TABLE_SCHEMAS,
  WORKFLOW_RUN_JOURNAL_TABLE_CONFIGS,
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
import { runIndexes, RUNS_TABLE_SCHEMA, WorkflowRunTransactions } from '../../transactions/workflow-runs';
import type {
  AppendArgs,
  AppendedRun,
  CheckpointArgs,
  CleanupArgs,
  ContinuingAppendArgs,
  DeleteArgs,
  DraftArgs,
  MergeArgs,
  RunKey,
  StepGuards,
} from '../../transactions/workflow-runs';
import { isArrayOfRecords } from '../utils';

const RUN_OWNER_COLUMNS = `generation, ownerId, leaseExpiresAt, updatedAt, ${DB_NOW_MS} AS nowMs`;

/** Runs of a listing whose entries are read together. */
const RUNS_PER_READ = 50;

/**
 * A run's first generation is the database clock, so a run claimed again after
 * its ownership record was pruned still gets a higher generation than its fence.
 */
const FIRST_GENERATION = `MAX(1, ${DB_NOW_MS})`;

/**
 * The fields a `listWorkflowRuns({ summary: true })` row carries, read in SQL from a snapshot or a storage v2
 * header so the document itself is never sent. One multi-path `json_extract` parses it once and
 * returns `[status, timestamp, parentWorkflowId, parentRunId]` as a JSON array.
 */
function summaryFields(column: 'snapshot' | 'header'): string {
  return `CASE WHEN json_valid(${column}) THEN json_extract(${column}, '$.status', '$.timestamp', '$.parentWorkflow.workflowId', '$.parentWorkflow.runId') END AS summaryFields`;
}

function selectWhere(columns: string, table: string, conditions: SqlCondition[]): SqlCondition {
  const where = conditions.map(({ sql }) => sql).join(' AND ');
  return {
    sql: `SELECT ${columns} FROM ${table}${where && ` WHERE ${where}`}`,
    params: conditions.flatMap(({ params }) => params),
  };
}

/**
 * The reduced snapshot of a summary row from `summaryFields`: `status` and `timestamp`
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
  #tables: { snapshots: string; runs: string; entries: string };
  #tablePrefix: string;
  /** Set once the snapshot table is seen with a `resourceId` column, which is never dropped. */
  #hasResourceIdColumn = false;

  constructor(config: D1DomainConfig) {
    super();
    this.#db = new D1DB(resolveD1Config(config));
    this.#tablePrefix = config.tablePrefix ?? '';
    this.#tables = {
      snapshots: this.#db.getTableName(TABLE_WORKFLOW_SNAPSHOT),
      runs: this.#db.getTableName(TABLE_WORKFLOW_RUNS as TABLE_NAMES),
      entries: this.#db.getTableName(TABLE_WORKFLOW_RUN_ENTRIES as TABLE_NAMES),
    };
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

  override supportsGuardedRunDeletes(): boolean {
    return this.#db.atomic;
  }

  override supportsRunJournal(): boolean {
    return this.#db.atomic;
  }

  override supportsVersionedRunStatus(): boolean {
    return true;
  }

  override supportsAppendHeaderPatch(): boolean {
    return this.#db.atomic;
  }

  async init(): Promise<void> {
    const schema = TABLE_SCHEMAS[TABLE_WORKFLOW_SNAPSHOT];
    await this.#db.createTable({ tableName: TABLE_WORKFLOW_SNAPSHOT, schema });
    // Tables created before the column existed
    await this.#db.alterTable({ tableName: TABLE_WORKFLOW_SNAPSHOT, schema, ifNotExists: ['resourceId'] });
    await this.#db.createTable({
      tableName: TABLE_WORKFLOW_RUN_OWNERS as TABLE_NAMES,
      schema: RUN_FENCING_TABLE_SCHEMAS[TABLE_WORKFLOW_RUN_OWNERS],
    });
    // Also over REST: a script may create the tables for a Worker that uses the binding.
    for (const [tableName, { columns, compositePrimaryKey }] of Object.entries(WORKFLOW_RUN_JOURNAL_TABLE_CONFIGS)) {
      await this.#db.createTable({
        tableName: tableName as TABLE_NAMES,
        schema: tableName === TABLE_WORKFLOW_RUNS ? RUNS_TABLE_SCHEMA : columns,
        compositePrimaryKey,
      });
    }
    for (const sql of runIndexes(this.#tables, this.#tablePrefix)) await this.#db.executeQuery({ sql });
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
    await this.#db.clearTable({ tableName: TABLE_WORKFLOW_RUN_ENTRIES as TABLE_NAMES });
    await this.#db.clearTable({ tableName: TABLE_WORKFLOW_RUNS as TABLE_NAMES });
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
    storageVersion,
    ...run
  }: RunKey & {
    opts: UpdateWorkflowStateOptions;
    fence?: RunFence;
    storageVersion?: 1 | 2;
  }): Promise<WorkflowRunState | undefined> {
    const check = this.#runFenceCheck(fence, run.runId, 'updateWorkflowState');
    if (storageVersion !== 1) {
      const updated = await this.#transact('UPDATE_WORKFLOW_STATE', run, check, () =>
        this.#transactions.updateHeader(run, opts),
      );
      if (updated) return (await this.loadWorkflowSnapshot({ ...run, storageVersion: 2 })) ?? undefined;
      if (storageVersion === 2) return undefined;
    }
    return this.#transact('UPDATE_WORKFLOW_STATE', run, check, () => this.#transactions.updateSnapshotState(run, opts));
  }

  // Storage v2 runs

  override async loadWorkflowRunHeader(run: RunKey): Promise<StoredWorkflowRunHeader | null> {
    return this.#transact('LOAD_WORKFLOW_RUN_HEADER', run, undefined, () => this.#transactions.loadHeader(run));
  }

  override async loadWorkflowRun({
    successfulSteps,
    ...run
  }: RunKey & { successfulSteps: 'full' | 'summary' }): Promise<StoredWorkflowRun | null> {
    return this.#transact('LOAD_WORKFLOW_RUN', run, undefined, () =>
      this.#transactions.loadRun(run, { summary: successfulSteps === 'summary' }),
    );
  }

  override async loadWorkflowRunSteps(
    args: RunKey & { stepIds: string[]; upToSeq?: number; expectedLastSeq?: number; expectedRunToken?: string },
  ): Promise<Record<string, StepResult<any, any, any, any>> | null> {
    return this.#transact('LOAD_WORKFLOW_RUN_STEPS', args, undefined, () => this.#transactions.loadSteps(args));
  }

  override async loadWorkflowRunStep({
    stepId,
    ...run
  }: RunKey & { stepId: string }): Promise<
    (StoredWorkflowRunHeader & { steps: Record<string, StepResult<any, any, any, any>> }) | null
  > {
    return this.#transact('LOAD_WORKFLOW_RUN_STEP', run, undefined, () => this.#transactions.loadStep(run, stepId));
  }

  override async loadWorkflowRunState({
    seq,
    keys,
    ...run
  }: RunKey & { seq?: number; keys?: string[] }): Promise<Record<string, any> | null> {
    return this.#transact('LOAD_WORKFLOW_RUN_STATE', run, undefined, () =>
      this.#transactions.loadState(run, seq, keys),
    );
  }

  override async updateWorkflowRunHeader({
    opts,
    fence,
    ...run
  }: RunKey & { opts: UpdateWorkflowStateOptions; fence?: RunFence }): Promise<StoredWorkflowRunHeader | undefined> {
    const check = this.#runFenceCheck(fence, run.runId, 'updateWorkflowRunHeader');
    return this.#transact('UPDATE_WORKFLOW_RUN_HEADER', run, check, () => this.#transactions.updateHeader(run, opts));
  }

  override async writeWorkflowRunCheckpoint({
    fence,
    ...args
  }: CheckpointArgs & { fence?: RunFence }): Promise<{ lastSeq: number; runToken: string } | null> {
    const check = this.#runFenceCheck(fence, args.runId, 'writeWorkflowRunCheckpoint');
    return this.#transact('WRITE_WORKFLOW_RUN_CHECKPOINT', args, check, () => this.#transactions.checkpoint(args));
  }

  override async appendWorkflowRunEntries({ fence, ...args }: AppendArgs & { fence?: RunFence }): Promise<{
    lastSeq: number;
    runToken: string;
    headerApplied?: boolean;
    header?: WorkflowRunHeader;
  } | null> {
    const check = this.#runFenceCheck(fence, args.runId, 'appendWorkflowRunEntries');
    const appended = await this.#transact('APPEND_WORKFLOW_RUN_ENTRIES', args, check, () =>
      this.#transactions.append(args as AppendArgs),
    );
    if (!appended) return null;
    if (!args.header) await this.#checkpointState(args, appended);
    return { lastSeq: appended.lastSeq, runToken: appended.runToken, ...appended.patched };
  }

  override async appendWorkflowRunEntriesContinuing({
    fence,
    ...args
  }: ContinuingAppendArgs & { fence?: RunFence }): Promise<{
    lastSeq: number;
    runToken: string;
    headerApplied?: boolean;
    header?: WorkflowRunHeader;
  } | null> {
    const check = this.#runFenceCheck(fence, args.runId, 'appendWorkflowRunEntriesContinuing');
    const appended = await this.#transact('APPEND_WORKFLOW_RUN_ENTRIES', args, check, () =>
      this.#transactions.appendContinuing(args),
    );
    if (!appended) return null;
    await this.#checkpointState(args, appended);
    return { lastSeq: appended.lastSeq, runToken: appended.runToken, ...appended.patched };
  }

  override async mergeWorkflowRunStepResult({ fence, ...args }: MergeArgs & { fence?: RunFence }): Promise<{
    lastSeq: number;
    result: StepResult<any, any, any, any>;
  } | null> {
    const check = this.#runFenceCheck(fence, args.runId, 'mergeWorkflowRunStepResult');
    const merged = await this.#transact('MERGE_WORKFLOW_RUN_STEP_RESULT', args, check, () =>
      this.#transactions.merge(args),
    );
    if (!merged) return null;
    await this.#checkpointState(args, merged.appended);
    return { lastSeq: merged.appended.lastSeq, result: merged.result };
  }

  #checkpointState({ workflowName, runId }: RunKey, { columns }: AppendedRun): Promise<void> {
    return this.checkpointStateIfDue({ workflowName, runId, columns });
  }

  /** Unfenced: a run that lost its claim rebuilds the same state, and stores it only while it is still the latest. */
  protected override async writeStateCheckpoint({
    stateSeq,
    state,
    ...run
  }: RunKey & { stateSeq: number; state: Record<string, any> }): Promise<void> {
    return this.#transact('WRITE_STATE_CHECKPOINT', run, undefined, () =>
      this.#transactions.writeStateCheckpoint(run, stateSeq, state),
    );
  }

  override async appendWorkflowRunStateDraft(args: DraftArgs): Promise<{ seq: number }> {
    const check = this.#runFenceCheck(undefined, args.runId, 'appendWorkflowRunStateDraft');
    return this.#transact('APPEND_WORKFLOW_RUN_STATE_DRAFT', args, check, () => this.#transactions.appendDraft(args));
  }

  override async dropUnusedStateEntries(args: CleanupArgs): Promise<void> {
    const { workflowName, runId } = args;
    try {
      await this.#db.transact(undefined, () => this.#transactions.dropUnusedState(args));
    } catch (error) {
      this.logger.warn('Failed to drop unused storage v2 state entries', { workflowName, runId, error });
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
    storageVersion,
  }: {
    workflowName: string;
    runId: string;
    storageVersion?: 1 | 2;
  }): Promise<WorkflowRunStatus | null> {
    try {
      const v1 = `(SELECT CASE WHEN json_valid(snapshot) THEN json_extract(snapshot, '$.status') END FROM ${this.#tables.snapshots} WHERE workflow_name = ?1 AND run_id = ?2)`;
      const v2 = `(SELECT status FROM ${this.#tables.runs} WHERE workflow_name = ?1 AND run_id = ?2)`;
      const version = this.#db.atomic ? storageVersion : 1;
      const row = await this.#db.executeQuery({
        sql: `SELECT ${version === 1 ? v1 : version === 2 ? v2 : `COALESCE(${v2}, ${v1})`} AS status`,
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

  async loadWorkflowSnapshot(params: {
    workflowName: string;
    runId: string;
    storageVersion?: 1 | 2;
  }): Promise<WorkflowRunState | null> {
    const { workflowName, runId, storageVersion } = params;

    this.logger.debug('Loading workflow snapshot', { workflowName, runId });

    if (this.#db.atomic && storageVersion !== 1) {
      const run = { workflowName, runId };
      const [snapshot] = await this.#transact('LOAD_WORKFLOW_SNAPSHOT', run, undefined, () =>
        this.#transactions.loadSnapshots([run]),
      );
      if (snapshot || storageVersion === 2) return snapshot ?? null;
    }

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
   * Reads runs of both storage versions, newest first. `null` leaves a version out. A v2 row carries no snapshot
   * unless `summary` is set, see `#toWorkflowRuns`. A snapshot table created before `resourceId` existed is listed
   * without that column.
   */
  async #selectRuns({
    v1,
    v2,
    summary,
    page,
  }: {
    v1: SqlCondition[] | null;
    v2: SqlCondition[] | null;
    summary?: boolean;
    page?: { limit: number; offset: number };
  }): Promise<Record<string, any>[]> {
    if (!this.#hasResourceIdColumn) {
      this.#hasResourceIdColumn = await this.#db.hasColumn(this.#tables.snapshots, 'resourceId');
    }
    const branches: SqlCondition[] = [];
    if (v1) {
      const resourceId = this.#hasResourceIdColumn ? 'resourceId' : 'NULL AS resourceId';
      branches.push(
        selectWhere(
          `workflow_name, run_id, ${resourceId}, createdAt, updatedAt, 1 AS version, ${summary ? summaryFields('snapshot') : 'snapshot'}`,
          this.#tables.snapshots,
          v1,
        ),
      );
    }
    if (v2 && this.#db.atomic) {
      branches.push(
        selectWhere(
          `workflow_name, run_id, resourceId, createdAt, updatedAt, 2 AS version, ${summary ? summaryFields('header') : 'NULL AS snapshot'}`,
          this.#tables.runs,
          v2,
        ),
      );
    }
    const rows = await this.#db.executeQuery({
      sql: `${branches.map(({ sql }) => sql).join(' UNION ALL ')} ORDER BY createdAt DESC${page ? ' LIMIT ? OFFSET ?' : ''}`,
      params: [...branches.flatMap(({ params }) => params), ...(page ? [page.limit, page.offset] : [])],
    });
    return isArrayOfRecords(rows) ? rows : [];
  }

  /** Rows of `#selectRuns` as runs. A v2 run deleted since its row was read is left out. */
  async #toWorkflowRuns(rows: Record<string, any>[], { summary }: { summary?: boolean } = {}): Promise<WorkflowRun[]> {
    const snapshots = new Map<Record<string, any>, WorkflowRunState | null>();
    const v2 = summary ? [] : rows.filter(row => Number(row.version) === 2);
    for (let start = 0; start < v2.length; start += RUNS_PER_READ) {
      const chunk = v2.slice(start, start + RUNS_PER_READ);
      const runs = chunk.map(row => ({ workflowName: row.workflow_name as string, runId: row.run_id as string }));
      const loaded = await this.#db.transact(undefined, () => this.#transactions.loadSnapshots(runs));
      chunk.forEach((row, i) => snapshots.set(row, loaded[i] ?? null));
    }
    return rows.flatMap(row => {
      if (Number(row.version) !== 2) return [this.parseWorkflowRun(row, { summary })];
      const snapshot = summary ? undefined : snapshots.get(row);
      if (snapshot === null) return [];
      return [{ ...this.parseWorkflowRun({ ...row, snapshot }, { summary }), storageVersion: 2 as const }];
    });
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
      const both: SqlCondition[] = [];
      if (workflowName) both.push({ sql: 'workflow_name = ?', params: [workflowName] });
      if (fromDate) {
        both.push({ sql: 'createdAt >= ?', params: [fromDate instanceof Date ? fromDate.toISOString() : fromDate] });
      }
      if (toDate) {
        both.push({ sql: 'createdAt <= ?', params: [toDate instanceof Date ? toDate.toISOString() : toDate] });
      }

      const v1 = [...both];
      const v2 = [...both];
      if (status) {
        v1.push({
          sql: "CASE WHEN json_valid(snapshot) THEN json_extract(snapshot, '$.status') END = ?",
          params: [status],
        });
        v2.push({ sql: 'status = ?', params: [status] });
      }
      if (resourceId) {
        const { snapshots } = this.#tables;
        if (await this.#db.hasColumn(snapshots, 'resourceId')) {
          v1.push({ sql: 'resourceId = ?', params: [resourceId] });
        } else {
          this.logger.warn(`[${snapshots}] resourceId column not found. Skipping resourceId filter.`);
        }
        v2.push({ sql: 'resourceId = ?', params: [resourceId] });
      }
      if (threadId) {
        // Must match `getSnapshotMemoryInfo` in @mastra/core, which v2 runs store the result of.
        v1.push({
          sql: `CASE WHEN json_valid(snapshot) THEN (
              EXISTS (
                SELECT 1 FROM json_each(snapshot, '$.context') step WHERE json_extract(step.value, '$.status') = 'suspended'
                  AND json_extract(step.value, '$.suspendPayload.__streamState.messageList.memoryInfo.threadId') = ?
              ) OR json_extract(snapshot, '$.context.input.messageListState.memoryInfo.threadId') = ?
            ) ELSE 0 END`,
          params: [threadId, threadId],
        });
        v2.push({ sql: 'threadId = ?', params: [threadId] });
      }

      let total = 0;
      let slice: { limit: number; offset: number } | undefined;
      if (typeof perPage === 'number' && typeof page === 'number') {
        slice = { limit: perPage, offset: page * perPage };
        const counts = [selectWhere('COUNT(*) AS n', this.#tables.snapshots, v1)];
        if (this.#db.atomic) counts.push(selectWhere('COUNT(*) AS n', this.#tables.runs, v2));
        const counted = (await this.#db.executeQuery({
          sql: `SELECT SUM(n) AS count FROM (${counts.map(({ sql }) => sql).join(' UNION ALL ')})`,
          params: counts.flatMap(({ params }) => params),
          first: true,
        })) as Record<string, unknown> | null;
        total = Number(counted?.count ?? 0);
      }

      const rows = await this.#selectRuns({ v1, v2, summary, page: slice });
      const runs = await this.#toWorkflowRuns(rows, { summary });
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
    storageVersion,
  }: {
    runId: string;
    workflowName?: string;
    storageVersion?: 1 | 2;
  }): Promise<WorkflowRun | null> {
    if (storageVersion === 2 && !this.#db.atomic) return null;
    try {
      const conditions: SqlCondition[] = [];
      if (runId) conditions.push({ sql: 'run_id = ?', params: [runId] });
      if (workflowName) conditions.push({ sql: 'workflow_name = ?', params: [workflowName] });
      const rows = await this.#selectRuns({
        v1: storageVersion === 2 ? null : conditions,
        v2: storageVersion === 1 ? null : conditions,
        page: { limit: 1, offset: 0 },
      });
      const [run] = await this.#toWorkflowRuns(rows);
      return run ?? null;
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

  async deleteWorkflowRunById({ fence, ...args }: DeleteArgs & { fence?: RunFence }): Promise<void> {
    const { workflowName, runId } = args;
    const fullTableName = this.#db.getTableName(TABLE_WORKFLOW_SNAPSHOT);
    const check = this.#runFenceCheck(fence, runId, 'deleteWorkflowRunById');
    if (this.#db.atomic) {
      return this.#transact('DELETE_WORKFLOW_RUN_BY_ID', args, check, () => this.#transactions.deleteRun(args));
    }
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
