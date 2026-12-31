import { ErrorCategory, ErrorDomain, MastraError } from '@mastra/core/error';
import {
  createStorageErrorId,
  isRunFenceConflictError,
  normalizePerPage,
  resolveRunFence,
  TABLE_WORKFLOW_RUN_OWNERS,
  TABLE_WORKFLOW_SNAPSHOT,
  matchesExpectedWorkflowStatus,
  WorkflowsStorage,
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
  WorkflowRun,
  WorkflowRuns,
  StorageListWorkflowRunsInput,
  UpdateWorkflowStateOptions,
  PruneOptions,
  PruneResult,
  RetentionTablesDescriptor,
  TableRetentionPolicy,
} from '@mastra/core/storage';
import type { StepResult, WorkflowRunState } from '@mastra/core/workflows';
import type { Service } from 'electrodb';
import type { WorkflowSnapshotEntityData } from '../../../entities/utils';
import { resolveDynamoDBConfig } from '../../db';
import type { DynamoDBDomainConfig } from '../../db';
import type { DynamoDBTtlConfig } from '../../index';
import { getTtlProps } from '../../ttl';
import { assertRunFence, goWithRunFence, retryOnTransactionConflict, pruneRunClaims } from '../run-fencing';
import type { RunFenceCheck } from '../run-fencing';
import { deleteTableData } from '../utils';

// Define the structure for workflow snapshot items retrieved from DynamoDB
interface WorkflowSnapshotDBItem {
  entity: string; // Typically 'workflow_snapshot'
  workflow_name: string;
  run_id: string;
  snapshot: WorkflowRunState; // Should be WorkflowRunState after ElectroDB get attribute processing
  createdAt: string; // ISO Date string
  updatedAt: string; // ISO Date string
  resourceId?: string;
}

function formatWorkflowRun(snapshotData: WorkflowSnapshotDBItem): WorkflowRun {
  return {
    workflowName: snapshotData.workflow_name,
    runId: snapshotData.run_id,
    snapshot: snapshotData.snapshot as WorkflowRunState,
    createdAt: new Date(snapshotData.createdAt),
    updatedAt: new Date(snapshotData.updatedAt),
    resourceId: snapshotData.resourceId,
  };
}

/**
 * A snapshot reduced to what `listWorkflowRuns({ summary: true })` returns: `status` and
 * `timestamp` when set, and `parentWorkflow` only when both of its IDs are non-empty strings.
 * A missing snapshot reduces to `{}`.
 */
function summarySnapshot(snapshot: unknown): WorkflowRunState {
  const source = (snapshot !== null && typeof snapshot === 'object' ? snapshot : {}) as Partial<WorkflowRunState>;
  const { status, timestamp, parentWorkflow } = source;
  const summary: Record<string, unknown> = {};

  if (status !== undefined && status !== null) {
    summary.status = status;
  }

  if (timestamp !== undefined && timestamp !== null) {
    summary.timestamp = timestamp;
  }

  const workflowId = parentWorkflow?.workflowId;
  const runId = parentWorkflow?.runId;
  if (typeof workflowId === 'string' && workflowId !== '' && typeof runId === 'string' && runId !== '') {
    summary.parentWorkflow = { workflowId, runId };
  }

  return summary as unknown as WorkflowRunState;
}

interface RunOwnerItem {
  run_id: string;
  generation: number;
  ownerId: string;
  leaseExpiresAt?: number;
  updatedAt?: number;
}

function toRunOwnershipRecord(item: RunOwnerItem): RunOwnershipRecord {
  return {
    runId: item.run_id,
    generation: Number(item.generation),
    ownerId: item.ownerId,
    leaseExpiresAt: item.leaseExpiresAt === undefined ? null : new Date(item.leaseExpiresAt),
    live: item.leaseExpiresAt !== undefined && item.leaseExpiresAt > Date.now(),
  };
}

// Maximum retry attempts for optimistic locking conflicts
const MAX_RETRIES = 5;
const BASE_DELAY_MS = 50;
// BatchGetItem accepts at most 100 keys per call.
const BATCH_GET_MAX_KEYS = 100;

export class WorkflowStorageDynamoDB extends WorkflowsStorage {
  /**
   * Tables `prune()` can clean up. Run ownership records anchor on `updatedAt` (epoch ms), which every
   * claim, renewal and release refreshes, so a live execution's record is never
   * older than its renew interval.
   */
  static override readonly retentionTables: RetentionTablesDescriptor = {
    runOwnership: { table: TABLE_WORKFLOW_RUN_OWNERS, column: 'updatedAt', indexed: false, anchorType: 'epoch-ms' },
  };

  private service: Service<Record<string, any>>;
  private ttlConfig?: DynamoDBTtlConfig;

  constructor(config: DynamoDBDomainConfig) {
    super();
    const resolved = resolveDynamoDBConfig(config);
    this.service = resolved.service;
    this.ttlConfig = resolved.ttl;
  }

  supportsConcurrentUpdates(): boolean {
    return true;
  }

  override supportsRunFencing(): boolean {
    return true;
  }

  async prune(policies: Record<string, TableRetentionPolicy>, options?: PruneOptions): Promise<PruneResult[]> {
    const targets = resolveRetentionTargets({
      policies,
      descriptor: WorkflowStorageDynamoDB.retentionTables,
      order: ['runOwnership'],
    });
    return executeRetentionPrune({
      domain: 'workflows',
      targets,
      options,
      cutoffFor: (target, now) => retentionCutoffMs(target.policy, now),
      deleteBatch: (_target, cutoff, limit) =>
        pruneRunClaims(this.service, 'workflow_run_owner', 'updatedAt', Number(cutoff), limit),
    });
  }

  async dangerouslyClearAll(): Promise<void> {
    await deleteTableData(this.service, TABLE_WORKFLOW_SNAPSHOT);
    await deleteTableData(this.service, TABLE_WORKFLOW_RUN_OWNERS);
  }

  #runFenceCheck(fence: RunFence | undefined, runId: string, operation: string): RunFenceCheck | undefined {
    const resolved = resolveRunFence(this, fence, runId);
    return resolved && { claims: 'workflow_run_owner', fence: resolved, operation };
  }

  #runOwnerKey(runId: string) {
    return { entity: 'workflow_run_owner', run_id: runId };
  }

  async #readRunOwner(runId: string): Promise<RunOwnershipRecord | null> {
    const { data } = await this.service.entities.workflow_run_owner!.get(this.#runOwnerKey(runId)).go({
      consistent: true,
    });
    return data ? toRunOwnershipRecord(data as RunOwnerItem) : null;
  }

  #ownershipError(operation: string, runId: string, error: unknown): MastraError {
    return new MastraError(
      {
        id: createStorageErrorId('DYNAMODB', operation, 'FAILED'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.THIRD_PARTY,
        details: { runId },
      },
      error,
    );
  }

  // Each claim, renewal and release is one conditional write to the run's
  // ownership item, so racing claimers resolve one at a time. DynamoDB has no
  // server clock, so leases are computed on this process's clock: clock skew
  // between processes can move when an expired lease becomes claimable, but
  // fenced writes stay safe because they check the generation, not the lease.

  async claimRunOwnership({
    runId,
    ownerId,
    leaseMs,
    force,
    expectedGeneration,
  }: ClaimRunOwnershipInput): Promise<ClaimRunOwnershipResult> {
    try {
      const owners = this.service.entities.workflow_run_owner!;
      const now = Date.now();

      if (!expectedGeneration) {
        try {
          // create() only succeeds when the item does not exist yet. The first
          // generation comes from the clock, so a claim after this item is
          // pruned still outranks a surviving fence.
          const item = {
            ...this.#runOwnerKey(runId),
            generation: Math.max(1, now),
            ownerId,
            leaseExpiresAt: now + leaseMs,
            updatedAt: now,
          };
          await retryOnTransactionConflict(() => owners.create(item).go());
          return { acquired: true, record: toRunOwnershipRecord(item) };
        } catch (error) {
          if (!this.isConditionalCheckFailed(error)) throw error;
        }
        if (expectedGeneration === 0) return { acquired: false, record: await this.#readRunOwner(runId) };
      }

      try {
        const { data } = await retryOnTransactionConflict<{ data: RunOwnerItem }>(() =>
          owners
            .patch(this.#runOwnerKey(runId))
            .set({ ownerId, leaseExpiresAt: now + leaseMs, updatedAt: now })
            .add({ generation: 1 })
            .where((attr: any, op: any) =>
              [
                expectedGeneration !== undefined ? op.eq(attr.generation, expectedGeneration) : '',
                force ? '' : `(${op.notExists(attr.leaseExpiresAt)} OR ${op.lte(attr.leaseExpiresAt, now)})`,
              ]
                .filter(Boolean)
                .join(' AND '),
            )
            .go({ response: 'all_new' }),
        );
        return { acquired: true, record: toRunOwnershipRecord(data) };
      } catch (error) {
        if (!this.isConditionalCheckFailed(error)) throw error;
        return { acquired: false, record: await this.#readRunOwner(runId) };
      }
    } catch (error) {
      throw this.#ownershipError('CLAIM_RUN_OWNERSHIP', runId, error);
    }
  }

  async renewRunOwnership({ leaseMs, ...fence }: RenewRunOwnershipInput): Promise<RenewRunOwnershipResult> {
    try {
      const { data } = await retryOnTransactionConflict<{ data: RunOwnerItem }>(() => {
        const now = Date.now();
        return this.service.entities
          .workflow_run_owner!.patch(this.#runOwnerKey(fence.runId))
          .set({ leaseExpiresAt: now + leaseMs, updatedAt: now })
          .where(
            (attr: any, op: any) =>
              `${op.eq(attr.generation, fence.generation)} AND ${op.eq(attr.ownerId, fence.ownerId)} AND ${op.exists(attr.leaseExpiresAt)}`,
          )
          .go({ response: 'all_new' });
      });
      return { renewed: true, record: toRunOwnershipRecord(data) };
    } catch (error) {
      if (!this.isConditionalCheckFailed(error)) throw this.#ownershipError('RENEW_RUN_OWNERSHIP', fence.runId, error);
      try {
        return { renewed: false, record: await this.#readRunOwner(fence.runId) };
      } catch (readError) {
        throw this.#ownershipError('RENEW_RUN_OWNERSHIP', fence.runId, readError);
      }
    }
  }

  async releaseRunOwnership(fence: RunFence): Promise<boolean> {
    try {
      await retryOnTransactionConflict(() =>
        this.service.entities
          .workflow_run_owner!.patch(this.#runOwnerKey(fence.runId))
          .set({ updatedAt: Date.now() })
          .remove(['leaseExpiresAt'])
          .where(
            (attr: any, op: any) =>
              `${op.eq(attr.generation, fence.generation)} AND ${op.eq(attr.ownerId, fence.ownerId)}`,
          )
          .go(),
      );
      return true;
    } catch (error) {
      if (this.isConditionalCheckFailed(error)) return false;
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

  /**
   * Reads the records with one strongly consistent BatchGetItem per 100 runs,
   * the most one call accepts. Keys DynamoDB leaves unprocessed (throttling,
   * response size) are read again with backoff.
   */
  async getRunOwnerships({ runIds }: { runIds: string[] }): Promise<Map<string, RunOwnershipRecord>> {
    const records = new Map<string, RunOwnershipRecord>();
    const ids = [...new Set(runIds)];

    try {
      const owners = this.service.entities.workflow_run_owner!;
      for (let start = 0; start < ids.length; start += BATCH_GET_MAX_KEYS) {
        // ElectroDB lowercases key values, so IDs that differ only in case name the same item, as
        // they do in the single-run read. Request each item once and key it by every ID asked for.
        const requestedByKey = new Map<string, string[]>();
        for (const runId of ids.slice(start, start + BATCH_GET_MAX_KEYS)) {
          const key = runId.toLowerCase();
          requestedByKey.set(key, [...(requestedByKey.get(key) ?? []), runId]);
        }

        let pending = [...requestedByKey.keys()];

        for (let attempt = 0; pending.length > 0; attempt++) {
          if (attempt > MAX_RETRIES) {
            throw new Error(`DynamoDB left ${pending.length} run ownership reads unprocessed`);
          }

          if (attempt > 0) {
            await new Promise(resolve => setTimeout(resolve, BASE_DELAY_MS * 2 ** (attempt - 1)));
          }

          const { data, unprocessed } = (await owners
            .get(pending.map(runId => this.#runOwnerKey(runId)))
            .go({ consistent: true })) as { data: RunOwnerItem[]; unprocessed: { run_id: string }[] };
          for (const item of data) {
            for (const runId of requestedByKey.get(item.run_id.toLowerCase()) ?? []) {
              records.set(runId, toRunOwnershipRecord(item));
            }
          }

          pending = unprocessed.map(key => key.run_id.toLowerCase());
        }
      }

      return records;
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('DYNAMODB', 'GET_RUN_OWNERSHIPS', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { runCount: ids.length },
        },
        error,
      );
    }
  }

  /**
   * Helper to check if an error is a DynamoDB conditional check failure
   */
  private isConditionalCheckFailed(error: unknown): boolean {
    if (error && typeof error === 'object') {
      const err = error as { name?: string; code?: string; __type?: string; message?: string; cause?: unknown };
      // Check direct DynamoDB error properties
      if (
        err.name === 'ConditionalCheckFailedException' ||
        err.code === 'ConditionalCheckFailedException' ||
        (err.__type?.includes('ConditionalCheckFailedException') ?? false)
      ) {
        return true;
      }
      // Check ElectroDB wrapped error message
      if (err.message?.includes('conditional request failed')) {
        return true;
      }
      // Check nested cause for the original DynamoDB error
      if (err.cause && typeof err.cause === 'object') {
        const cause = err.cause as { name?: string; code?: string };
        if (cause.name === 'ConditionalCheckFailedException' || cause.code === 'ConditionalCheckFailedException') {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Helper to delay with exponential backoff and jitter
   */
  private async delay(attempt: number): Promise<void> {
    const backoff = BASE_DELAY_MS * Math.pow(2, attempt);
    const jitter = Math.random() * backoff * 0.5;
    await new Promise(resolve => setTimeout(resolve, backoff + jitter));
  }

  async updateWorkflowResults({
    workflowName,
    runId,
    stepId,
    result,
    requestContext,
    state,
    fence,
  }: {
    workflowName: string;
    runId: string;
    stepId: string;
    result: StepResult<any, any, any, any>;
    requestContext: Record<string, any>;
    state?: Record<string, any>;
    fence?: RunFence;
  }): Promise<Record<string, StepResult<any, any, any, any>>> {
    const check = this.#runFenceCheck(fence, runId, 'updateWorkflowResults');
    // Use optimistic locking with retry for atomic updates
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      try {
        // Load existing record with updatedAt for version checking
        const existingRecord = await this.service.entities.workflow_snapshot
          .get({
            entity: 'workflow_snapshot',
            workflow_name: workflowName,
            run_id: runId,
          })
          .go({ consistent: true });

        const now = new Date();
        let snapshot: WorkflowRunState;
        let previousUpdatedAt: string | undefined;

        if (!existingRecord.data) {
          // Create new snapshot if none exists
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
          snapshot = existingRecord.data.snapshot as WorkflowRunState;
          previousUpdatedAt = existingRecord.data.updatedAt;
        }

        // Merge the new step result and request context
        // Concurrent foreach items each write the whole output array with only their own item set,
        // so merge into the stored result instead of replacing it.
        mergeWorkflowStepResult({ snapshot, stepId, result, requestContext, state });

        const data: WorkflowSnapshotEntityData = {
          entity: 'workflow_snapshot',
          workflow_name: workflowName,
          run_id: runId,
          snapshot: JSON.stringify(snapshot),
          createdAt: existingRecord.data?.createdAt ?? now.toISOString(),
          updatedAt: now.toISOString(),
          ...getTtlProps('workflow_snapshot', this.ttlConfig),
        };

        // Existing record: only succeed if updatedAt hasn't changed. New record: only if it still doesn't exist.
        const write = previousUpdatedAt
          ? this.service.entities.workflow_snapshot
              .upsert(data)
              .where((attr: any, op: any) => op.eq(attr.updatedAt, previousUpdatedAt!))
          : this.service.entities.workflow_snapshot
              .create(data)
              .where((attr: any, op: any) => op.notExists(attr.run_id));
        await goWithRunFence(this.service, check, write);

        return snapshot.context;
      } catch (error) {
        if (this.isConditionalCheckFailed(error)) {
          // Conflict detected, retry with backoff
          if (attempt < MAX_RETRIES - 1) {
            this.logger.debug(
              `Optimistic locking conflict in updateWorkflowResults, retrying (attempt ${attempt + 1})`,
            );
            await this.delay(attempt);
            continue;
          }
        }
        // Non-retryable error or max retries exceeded
        if (error instanceof MastraError) throw error;
        throw new MastraError(
          {
            id: createStorageErrorId('DYNAMODB', 'UPDATE_WORKFLOW_RESULTS', 'FAILED'),
            domain: ErrorDomain.STORAGE,
            category: ErrorCategory.THIRD_PARTY,
            details: { workflowName, runId, stepId },
          },
          error,
        );
      }
    }

    // Should not reach here, but TypeScript needs this
    throw new MastraError(
      {
        id: createStorageErrorId('DYNAMODB', 'UPDATE_WORKFLOW_RESULTS', 'MAX_RETRIES_EXCEEDED'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.THIRD_PARTY,
        details: { workflowName, runId, stepId },
      },
      new Error('Max retries exceeded for optimistic locking'),
    );
  }

  async updateWorkflowState({
    workflowName,
    runId,
    opts,
    fence,
  }: {
    workflowName: string;
    runId: string;
    opts: UpdateWorkflowStateOptions;
    fence?: RunFence;
  }): Promise<WorkflowRunState | undefined> {
    const check = this.#runFenceCheck(fence, runId, 'updateWorkflowState');
    // Use optimistic locking with retry for atomic updates
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      try {
        // Load existing record with updatedAt for version checking
        const existingRecord = await this.service.entities.workflow_snapshot
          .get({
            entity: 'workflow_snapshot',
            workflow_name: workflowName,
            run_id: runId,
          })
          .go({ consistent: true });

        const existingSnapshot = existingRecord.data?.snapshot as WorkflowRunState | undefined;
        const { expectedStatus, ...state } = opts;
        if (!existingSnapshot?.context || !matchesExpectedWorkflowStatus(existingSnapshot.status, expectedStatus)) {
          await assertRunFence(this.service, check);
          return undefined;
        }

        const previousUpdatedAt = existingRecord.data.updatedAt;

        // Merge the new options with the existing snapshot
        const updatedSnapshot = { ...existingSnapshot, ...state };

        const now = new Date();
        const data: WorkflowSnapshotEntityData = {
          entity: 'workflow_snapshot',
          workflow_name: workflowName,
          run_id: runId,
          snapshot: JSON.stringify(updatedSnapshot),
          createdAt: existingRecord.data.createdAt,
          updatedAt: now.toISOString(),
          resourceId: existingRecord.data.resourceId,
          ...getTtlProps('workflow_snapshot', this.ttlConfig),
        };

        // Use conditional update - only succeed if updatedAt hasn't changed
        await goWithRunFence(
          this.service,
          check,
          this.service.entities.workflow_snapshot
            .upsert(data)
            .where((attr: any, op: any) => op.eq(attr.updatedAt, previousUpdatedAt)),
        );

        return updatedSnapshot;
      } catch (error) {
        if (this.isConditionalCheckFailed(error)) {
          // Conflict detected, retry with backoff
          if (attempt < MAX_RETRIES - 1) {
            this.logger.debug(`Optimistic locking conflict in updateWorkflowState, retrying (attempt ${attempt + 1})`);
            await this.delay(attempt);
            continue;
          }
        }
        // Non-retryable error or max retries exceeded
        if (error instanceof MastraError) throw error;
        throw new MastraError(
          {
            id: createStorageErrorId('DYNAMODB', 'UPDATE_WORKFLOW_STATE', 'FAILED'),
            domain: ErrorDomain.STORAGE,
            category: ErrorCategory.THIRD_PARTY,
            details: { workflowName, runId },
          },
          error,
        );
      }
    }

    // Should not reach here, but TypeScript needs this
    throw new MastraError(
      {
        id: createStorageErrorId('DYNAMODB', 'UPDATE_WORKFLOW_STATE', 'MAX_RETRIES_EXCEEDED'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.THIRD_PARTY,
        details: { workflowName, runId },
      },
      new Error('Max retries exceeded for optimistic locking'),
    );
  }

  // Workflow operations
  async persistWorkflowSnapshot({
    workflowName,
    runId,
    resourceId,
    snapshot,
    createdAt,
    updatedAt,
    fence,
  }: {
    workflowName: string;
    runId: string;
    resourceId?: string;
    snapshot: WorkflowRunState;
    createdAt?: Date;
    updatedAt?: Date;
    fence?: RunFence;
  }): Promise<void> {
    this.logger.debug('Persisting workflow snapshot', { workflowName, runId });
    const check = this.#runFenceCheck(fence, runId, 'persistWorkflowSnapshot');

    try {
      const now = new Date();
      const createdAtValue = (createdAt ?? now).toISOString();
      const updatedAtValue = (updatedAt ?? now).toISOString();

      const data: WorkflowSnapshotEntityData = {
        entity: 'workflow_snapshot',
        workflow_name: workflowName,
        run_id: runId,
        snapshot: JSON.stringify(snapshot),
        createdAt: createdAtValue,
        updatedAt: updatedAtValue,
        resourceId,
        ...getTtlProps('workflow_snapshot', this.ttlConfig),
      };

      try {
        await goWithRunFence(
          this.service,
          check,
          this.service.entities.workflow_snapshot.create(data).where((attr: any, op: any) => op.notExists(attr.run_id)),
        );
      } catch (error) {
        if (!this.isConditionalCheckFailed(error)) {
          throw error;
        }

        await goWithRunFence(
          this.service,
          check,
          this.service.entities.workflow_snapshot
            .update({
              entity: 'workflow_snapshot',
              workflow_name: workflowName,
              run_id: runId,
            })
            .set({
              snapshot: JSON.stringify(snapshot),
              updatedAt: updatedAtValue,
              resourceId,
              ...getTtlProps('workflow_snapshot', this.ttlConfig),
            }),
        );
      }
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('DYNAMODB', 'PERSIST_WORKFLOW_SNAPSHOT', 'FAILED'),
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
    this.logger.debug('Loading workflow snapshot', { workflowName, runId });

    try {
      // Provide *all* composite key components for the primary index ('entity', 'workflow_name', 'run_id')
      const result = await this.service.entities.workflow_snapshot
        .get({
          entity: 'workflow_snapshot', // Add entity type
          workflow_name: workflowName,
          run_id: runId,
        })
        .go({ consistent: true });

      if (!result.data?.snapshot) {
        // Check snapshot exists
        return null;
      }

      // Parse the snapshot string
      return result.data.snapshot as WorkflowRunState;
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('DYNAMODB', 'LOAD_WORKFLOW_SNAPSHOT', 'FAILED'),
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
  async listWorkflowRuns(args?: StorageListWorkflowRunsInput): Promise<WorkflowRuns> {
    this.logger.debug('Getting workflow runs', { args });

    try {
      // Default values
      const perPage = args?.perPage !== undefined ? args.perPage : 10;
      const page = args?.page !== undefined ? args.page : 0;

      if (page < 0) {
        throw new MastraError(
          {
            id: createStorageErrorId('DYNAMODB', 'LIST_WORKFLOW_RUNS', 'INVALID_PAGE'),
            domain: ErrorDomain.STORAGE,
            category: ErrorCategory.USER,
            details: { page },
          },
          new Error('page must be >= 0'),
        );
      }

      const normalizedPerPage = normalizePerPage(perPage, 10);
      const offset = page * normalizedPerPage;

      let query;

      if (args?.workflowName) {
        // Query by workflow name using the primary index
        // Provide *all* composite key components for the PK ('entity', 'workflow_name')
        query = this.service.entities.workflow_snapshot.query.primary({
          entity: 'workflow_snapshot', // Add entity type
          workflow_name: args.workflowName,
        });
      } else {
        // If no workflow name, we need to scan
        // This is not ideal for production with large datasets
        this.logger.warn('Performing a scan operation on workflow snapshots - consider using a more specific query');
        query = this.service.entities.workflow_snapshot.scan; // Scan still uses the service entity
      }

      const allMatchingSnapshots: WorkflowSnapshotDBItem[] = [];
      let cursor: string | null = null;
      const DYNAMODB_PAGE_SIZE = 100; // Sensible page size for fetching

      do {
        const pageResults: { data: WorkflowSnapshotDBItem[]; cursor: string | null } = await query.go({
          limit: DYNAMODB_PAGE_SIZE,
          cursor,
        });

        if (pageResults.data && pageResults.data.length > 0) {
          let pageFilteredData: WorkflowSnapshotDBItem[] = pageResults.data;

          if (args?.status) {
            pageFilteredData = pageFilteredData.filter((snapshot: WorkflowSnapshotDBItem) => {
              return snapshot.snapshot.status === args.status;
            });
          }

          // Apply date filters if specified
          if (args?.fromDate || args?.toDate) {
            pageFilteredData = pageFilteredData.filter((snapshot: WorkflowSnapshotDBItem) => {
              const createdAt = new Date(snapshot.createdAt);
              if (args.fromDate && createdAt < args.fromDate) {
                return false;
              }
              if (args.toDate && createdAt > args.toDate) {
                return false;
              }
              return true;
            });
          }

          // Filter by resourceId if specified
          if (args?.resourceId) {
            pageFilteredData = pageFilteredData.filter((snapshot: WorkflowSnapshotDBItem) => {
              return snapshot.resourceId === args.resourceId;
            });
          }

          // The snapshot is one JSON string attribute, so DynamoDB can't project fields out of it.
          // Reducing each page here keeps only the summary fields of the matching runs in memory.
          if (args?.summary) {
            pageFilteredData = pageFilteredData.map(item => ({ ...item, snapshot: summarySnapshot(item.snapshot) }));
          }

          allMatchingSnapshots.push(...pageFilteredData);
        }

        cursor = pageResults.cursor;
      } while (cursor);

      if (!allMatchingSnapshots.length) {
        return { runs: [], total: 0 };
      }

      // Apply offset and limit to the accumulated filtered results
      const total = allMatchingSnapshots.length;
      const paginatedData = allMatchingSnapshots.slice(offset, offset + normalizedPerPage);

      // Format and return the results
      const runs = paginatedData.map((snapshot: WorkflowSnapshotDBItem) => formatWorkflowRun(snapshot));

      return {
        runs,
        total,
      };
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('DYNAMODB', 'LIST_WORKFLOW_RUNS', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { workflowName: args?.workflowName || '', resourceId: args?.resourceId || '' },
        },
        error,
      );
    }
  }

  async getWorkflowRunById(args: { runId: string; workflowName?: string }): Promise<WorkflowRun | null> {
    const { runId, workflowName } = args;
    this.logger.debug('Getting workflow run by ID', { runId, workflowName });

    try {
      // If we have a workflowName, we can do a direct get using the primary key
      if (workflowName) {
        this.logger.debug('WorkflowName provided, using direct GET operation.');
        const result = await this.service.entities.workflow_snapshot
          .get({
            entity: 'workflow_snapshot', // Entity type for PK
            workflow_name: workflowName,
            run_id: runId,
          })
          .go({ consistent: true });

        if (!result.data) {
          return null;
        }

        const snapshot = result.data.snapshot;
        return {
          workflowName: result.data.workflow_name,
          runId: result.data.run_id,
          snapshot,
          createdAt: new Date(result.data.createdAt),
          updatedAt: new Date(result.data.updatedAt),
          resourceId: result.data.resourceId,
        };
      }

      // Otherwise, if workflowName is not provided, use the GSI on runId.
      // This is more efficient than a full table scan.
      this.logger.debug(
        'WorkflowName not provided. Attempting to find workflow run by runId using GSI. Ensure GSI (e.g., "byRunId") is defined on the workflowSnapshot entity with run_id as its key and provisioned in DynamoDB.',
      );

      // IMPORTANT: This assumes a GSI (e.g., named 'byRunId') exists on the workflowSnapshot entity
      // with 'run_id' as its partition key. This GSI must be:
      // 1. Defined in your ElectroDB model (e.g., in stores/dynamodb/src/entities/index.ts).
      // 2. Provisioned in the actual DynamoDB table (e.g., via CDK/CloudFormation).
      // The query key object includes 'entity' as it's good practice with ElectroDB and single-table design,
      // aligning with how other GSIs are queried in this file.
      const result = await this.service.entities.workflow_snapshot.query
        .gsi2({ entity: 'workflow_snapshot', run_id: runId }) // Replace 'byRunId' with your actual GSI name
        .go();

      // If the GSI query returns multiple items (e.g., if run_id is not globally unique across all snapshots),
      // this will take the first one. The original scan logic also effectively took the first match found.
      // If run_id is guaranteed unique, result.data should contain at most one item.
      const matchingRunDbItem: WorkflowSnapshotDBItem | null =
        result.data && result.data.length > 0 ? result.data[0] : null;

      if (!matchingRunDbItem) {
        return null;
      }

      const snapshot = matchingRunDbItem.snapshot;
      return {
        workflowName: matchingRunDbItem.workflow_name,
        runId: matchingRunDbItem.run_id,
        snapshot,
        createdAt: new Date(matchingRunDbItem.createdAt),
        updatedAt: new Date(matchingRunDbItem.updatedAt),
        resourceId: matchingRunDbItem.resourceId,
      };
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('DYNAMODB', 'GET_WORKFLOW_RUN_BY_ID', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { runId, workflowName: args?.workflowName || '' },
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
    this.logger.debug('Deleting workflow run by ID', { runId, workflowName });

    try {
      await goWithRunFence(
        this.service,
        this.#runFenceCheck(fence, runId, 'deleteWorkflowRunById'),
        this.service.entities.workflow_snapshot.delete({
          entity: 'workflow_snapshot',
          workflow_name: workflowName,
          run_id: runId,
        }),
      );
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('DYNAMODB', 'DELETE_WORKFLOW_RUN_BY_ID', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { runId, workflowName },
        },
        error,
      );
    }
  }
}
