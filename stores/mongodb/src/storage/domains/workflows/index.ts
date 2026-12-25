import { ErrorDomain, ErrorCategory, MastraError } from '@mastra/core/error';
import {
  assertWorkflowStepGuard,
  createStorageErrorId,
  isRunFenceConflictError,
  isWorkflowStepConflictError,
  resolveRunFence,
  WorkflowsStorage,
  TABLE_WORKFLOW_RUN_OWNERS,
  TABLE_WORKFLOW_SNAPSHOT,
  safelyParseJSON,
  normalizePerPage,
} from '@mastra/core/storage';
import type {
  ClaimRunOwnershipInput,
  ClaimRunOwnershipResult,
  PruneOptions,
  PruneResult,
  RenewRunOwnershipInput,
  RenewRunOwnershipResult,
  RetentionTablesDescriptor,
  RunFence,
  RunOwnershipRecord,
  TableRetentionPolicy,
  WorkflowRun,
  WorkflowRuns,
  StorageListWorkflowRunsInput,
  UpdateWorkflowStateOptions,
  WorkflowStepCompletionGuard,
  WorkflowStepStartGuard,
} from '@mastra/core/storage';
import type { StepResult, WorkflowRunState, WorkflowRunStatus } from '@mastra/core/workflows';
import type { ClientSession, Document, Filter } from 'mongodb';
import type { MongoDBConnector } from '../../connectors/MongoDBConnector';
import { resolveMongoDBConfig } from '../../db';
import { resolveTargets, runPrune } from '../../retention';
import type { MongoDBDomainConfig, MongoDBIndexConfig } from '../../types';
import { getRunClaims, isDuplicateKeyError, withRunFence } from '../run-fencing';
import type { RunClaimDocument, RunFenceCheck } from '../run-fencing';

// Ownership documents are keyed by runId and judged on the database clock.
const RUN_OWNER_PROJECTION = {
  generation: 1,
  ownerId: 1,
  leaseExpiresAt: 1,
  updatedAt: 1,
  live: { $gt: ['$leaseExpiresAt', '$$NOW'] },
};
/** Run ids per query in `getRunOwnerships`, keeping each query document small. */
const RUN_OWNERSHIP_BATCH_SIZE = 1_000;
/** Bounds the retries of a write that keeps losing to concurrent writes of the same run. */
const MAX_WRITE_ATTEMPTS = 50;
const NOT_LIVE: Filter<RunClaimDocument> = {
  $or: [{ leaseExpiresAt: null }, { $expr: { $lte: ['$leaseExpiresAt', '$$NOW'] } }],
};

/**
 * Fields a `listWorkflowRuns({ summary: true })` document carries: the run columns plus the
 * snapshot fields a summary returns, so the rest of the snapshot is never sent.
 */
const SUMMARY_PROJECTION = {
  workflow_name: 1,
  run_id: 1,
  resourceId: 1,
  createdAt: 1,
  updatedAt: 1,
  'snapshot.status': 1,
  'snapshot.timestamp': 1,
  'snapshot.parentWorkflow.workflowId': 1,
  'snapshot.parentWorkflow.runId': 1,
};

/**
 * The reduced snapshot of a `SUMMARY_PROJECTION` document: `status` and `timestamp` when set, and
 * `parentWorkflow` only when both of its IDs are non-empty strings. A missing snapshot reduces
 * to `{}`, and so does a legacy snapshot stored as a JSON string, since the projection can't
 * read fields inside a string.
 */
function summarySnapshot(projected: unknown): WorkflowRunState {
  const source = (projected !== null && typeof projected === 'object' ? projected : {}) as Partial<WorkflowRunState>;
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

function toRunOwnershipRecord(doc: Document): RunOwnershipRecord {
  return {
    runId: doc._id,
    generation: Number(doc.generation),
    ownerId: doc.ownerId,
    leaseExpiresAt: doc.leaseExpiresAt ?? null,
    updatedAt: doc.updatedAt,
    live: Boolean(doc.live),
  };
}

/** Filter conditions for the guards a write or delete puts on the stored snapshot. */
function snapshotGuards({
  expectedStatus,
  expectedLastTriggerEventId,
  expectedGuardedOnlySnapshotId,
}: {
  expectedStatus?: WorkflowRunStatus | WorkflowRunStatus[];
  expectedLastTriggerEventId?: string | null;
  expectedGuardedOnlySnapshotId?: string;
}): Filter<Document> {
  const lastTriggerEventId = { $ifNull: [{ $arrayElemAt: ['$snapshot.appliedTriggerEventIds', -1] }, null] };
  return {
    ...(expectedStatus !== undefined && { 'snapshot.status': { $in: [expectedStatus].flat() } }),
    ...(expectedLastTriggerEventId !== undefined && {
      $expr: { $eq: [lastTriggerEventId, { $literal: expectedLastTriggerEventId }] },
    }),
    ...(expectedGuardedOnlySnapshotId !== undefined && {
      'snapshot.guardedOnlySnapshotId': expectedGuardedOnlySnapshotId,
    }),
  };
}

/**
 * A copy of `value` with its errors as their `toJSON()`, as the SQL stores save them. BSON ignores
 * `toJSON` and an error's message isn't enumerable, so an error would be stored as `{}`.
 */
function withSerializedErrors<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Error) {
    return 'toJSON' in value && typeof value.toJSON === 'function' ? value.toJSON() : value;
  }
  if (Array.isArray(value)) return value.map(withSerializedErrors) as T;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withSerializedErrors(item)])) as T;
}

/**
 * Expression: the snapshot's step `stepId` has the `status` and `metadata` of `stored`, which are all a
 * step guard reads. Neither field exists while the step isn't stored.
 */
function storedStepIs(stepId: string, stored: StepResult<any, any, any, any> | undefined): Document {
  const step = { $getField: { field: { $literal: stepId }, input: '$snapshot.context' } };
  const same = (['status', 'metadata'] as const).map(field => ({
    $eq: [{ $ifNull: [{ $getField: { field, input: step } }, null] }, { $literal: stored?.[field] ?? null }],
  }));
  return { $and: same };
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

/** Whether `stored` is still the successful result of the occurrence `previous.eventId` started. */
function isRetiredBy(
  stored: { status?: unknown; metadata?: Record<string, any> | null } | null | undefined,
  stepId: string,
  previous: { stepId: string; eventId: string },
): boolean {
  return previous.stepId !== stepId && stored?.status === 'success' && stored.metadata?.startedBy === previous.eventId;
}

/** The predecessor a start guard retires along with the step it starts, keyed by its step id. */
function retiredPreviousStep(
  context: WorkflowRunState['context'],
  stepId: string,
  startGuard: WorkflowStepStartGuard | undefined,
): Record<string, StepResult<any, any, any, any>> {
  const previous = startGuard?.previousStep;
  if (!previous) return {};
  const stored = context[previous.stepId] as StepResult<any, any, any, any> | undefined;
  return isRetiredBy(stored, stepId, previous) ? { [previous.stepId]: continuedResult(stored, previous.result) } : {};
}

export class WorkflowsStorageMongoDB extends WorkflowsStorage {
  #connector: MongoDBConnector;
  #skipDefaultIndexes?: boolean;
  #indexes?: MongoDBIndexConfig[];

  /** Collections managed by this domain */
  static readonly MANAGED_COLLECTIONS = [TABLE_WORKFLOW_SNAPSHOT, TABLE_WORKFLOW_RUN_OWNERS] as const;

  /**
   * Both anchors are `updatedAt` (BSON date), so the policies read as
   * inactivity: a run is pruned only after its snapshot has not been touched
   * for `maxAge`, and an ownership document only after no claim, renewal or
   * release has touched it for `maxAge`.
   */
  static override readonly retentionTables: RetentionTablesDescriptor = {
    workflowSnapshot: { table: TABLE_WORKFLOW_SNAPSHOT, column: 'updatedAt', indexed: true },
    runOwnership: { table: TABLE_WORKFLOW_RUN_OWNERS, column: 'updatedAt', indexed: true },
  };

  constructor(config: MongoDBDomainConfig) {
    super();
    this.#connector = resolveMongoDBConfig(config);
    this.#skipDefaultIndexes = config.skipDefaultIndexes;
    // Filter indexes to only those for collections managed by this domain
    this.#indexes = config.indexes?.filter(idx =>
      (WorkflowsStorageMongoDB.MANAGED_COLLECTIONS as readonly string[]).includes(idx.collection),
    );
  }

  /** Delete workflow snapshots and ownership documents idle for longer than each policy's `maxAge`, batched. */
  async prune(policies: Record<string, TableRetentionPolicy>, options?: PruneOptions): Promise<PruneResult[]> {
    const targets = resolveTargets({
      policies,
      descriptor: WorkflowsStorageMongoDB.retentionTables,
      order: ['workflowSnapshot', 'runOwnership'],
    });
    return runPrune({ connector: this.#connector, domain: 'workflows', targets, options, logger: this.logger });
  }

  supportsConcurrentUpdates(): boolean {
    return true;
  }

  supportsWorkflowStepGuards(): boolean {
    return true;
  }

  supportsGuardedSnapshotWrites(): boolean {
    return true;
  }

  supportsGuardedRunDeletes(): boolean {
    return true;
  }

  /**
   * Fenced writes need multi-document transactions, so only replica sets and
   * sharded clusters fence. Rejects while the deployment can't be probed.
   */
  supportsRunFencing(): Promise<boolean> {
    return this.#connector.probeTransactions();
  }

  private async getCollection(name: string) {
    return this.#connector.getCollection(name);
  }

  async init(): Promise<void> {
    await this.#connector.createTransactionCollections(WorkflowsStorageMongoDB.MANAGED_COLLECTIONS);
    await this.createDefaultIndexes();
    await this.createCustomIndexes();
  }

  #runFenceCheck(fence: RunFence | undefined, runId: string, operation: string): RunFenceCheck | undefined {
    const resolved = resolveRunFence(this, fence, runId);
    return resolved && { claims: TABLE_WORKFLOW_RUN_OWNERS, fence: resolved, operation };
  }

  async #readRunOwner(runId: string): Promise<RunOwnershipRecord | null> {
    const owners = await getRunClaims(this.#connector, TABLE_WORKFLOW_RUN_OWNERS);
    const doc = await owners.findOne({ _id: runId }, { projection: RUN_OWNER_PROJECTION, readPreference: 'primary' });
    return doc ? toRunOwnershipRecord(doc) : null;
  }

  #ownershipError(operation: string, runId: string, error: unknown): MastraError {
    return new MastraError(
      {
        id: createStorageErrorId('MONGODB', operation, 'FAILED'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.THIRD_PARTY,
        details: { runId },
      },
      error,
    );
  }

  // Each claim, renewal and release is one conditional write to the run's
  // ownership document, so racing claimers resolve one at a time. A claim
  // first tries to create the document; once it exists, the claim advances its
  // generation only when the expected generation and lease conditions still
  // hold.

  async claimRunOwnership({
    runId,
    ownerId,
    leaseMs,
    force,
    expectedGeneration,
  }: ClaimRunOwnershipInput): Promise<ClaimRunOwnershipResult> {
    try {
      const owners = await getRunClaims(this.#connector, TABLE_WORKFLOW_RUN_OWNERS);
      const claim = (generation: unknown) => [
        {
          $set: {
            generation,
            ownerId: { $literal: ownerId },
            leaseExpiresAt: { $add: ['$$NOW', leaseMs] },
            updatedAt: '$$NOW',
          },
        },
      ];

      if (!expectedGeneration) {
        try {
          // Matches only a document that doesn't exist; an existing one makes
          // the upsert's insert fail on the duplicate _id. The first
          // generation comes from the database clock, so a claim after this
          // document is pruned still outranks a surviving fence.
          const created = await owners.findOneAndUpdate(
            { _id: runId, generation: { $exists: false } },
            claim({ $max: [1, { $toLong: '$$NOW' }] }),
            { upsert: true, returnDocument: 'after', projection: RUN_OWNER_PROJECTION },
          );
          if (created) return { acquired: true, record: toRunOwnershipRecord(created) };
        } catch (error) {
          if (!isDuplicateKeyError(error)) throw error;
        }
        if (expectedGeneration === 0) return { acquired: false, record: await this.#readRunOwner(runId) };
      }

      const advanced = await owners.findOneAndUpdate(
        {
          _id: runId,
          ...(expectedGeneration !== undefined ? { generation: expectedGeneration } : {}),
          ...(force ? {} : NOT_LIVE),
        },
        claim({ $add: ['$generation', 1] }),
        { returnDocument: 'after', projection: RUN_OWNER_PROJECTION },
      );
      if (advanced) return { acquired: true, record: toRunOwnershipRecord(advanced) };
      return { acquired: false, record: await this.#readRunOwner(runId) };
    } catch (error) {
      throw this.#ownershipError('CLAIM_RUN_OWNERSHIP', runId, error);
    }
  }

  async renewRunOwnership({ leaseMs, ...fence }: RenewRunOwnershipInput): Promise<RenewRunOwnershipResult> {
    try {
      const owners = await getRunClaims(this.#connector, TABLE_WORKFLOW_RUN_OWNERS);
      const renewed = await owners.findOneAndUpdate(
        {
          _id: fence.runId,
          generation: fence.generation,
          ownerId: fence.ownerId,
          leaseExpiresAt: { $ne: null },
        },
        [{ $set: { leaseExpiresAt: { $add: ['$$NOW', leaseMs] }, updatedAt: '$$NOW' } }],
        { returnDocument: 'after', projection: RUN_OWNER_PROJECTION },
      );
      if (renewed) return { renewed: true, record: toRunOwnershipRecord(renewed) };
      return { renewed: false, record: await this.#readRunOwner(fence.runId) };
    } catch (error) {
      throw this.#ownershipError('RENEW_RUN_OWNERSHIP', fence.runId, error);
    }
  }

  async releaseRunOwnership(fence: RunFence): Promise<boolean> {
    try {
      const owners = await getRunClaims(this.#connector, TABLE_WORKFLOW_RUN_OWNERS);
      const released = await owners.updateOne(
        { _id: fence.runId, generation: fence.generation, ownerId: fence.ownerId },
        [{ $set: { leaseExpiresAt: null, updatedAt: '$$NOW' } }],
      );
      return released.matchedCount > 0;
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

  /** Reads the records with one query per {@link RUN_OWNERSHIP_BATCH_SIZE} runs. */
  async getRunOwnerships({ runIds }: { runIds: string[] }): Promise<Map<string, RunOwnershipRecord>> {
    const records = new Map<string, RunOwnershipRecord>();
    const ids = [...new Set(runIds)];

    try {
      const owners = await getRunClaims(this.#connector, TABLE_WORKFLOW_RUN_OWNERS);
      for (let start = 0; start < ids.length; start += RUN_OWNERSHIP_BATCH_SIZE) {
        const chunk = ids.slice(start, start + RUN_OWNERSHIP_BATCH_SIZE);
        const docs = await owners
          .find({ _id: { $in: chunk } }, { projection: RUN_OWNER_PROJECTION, readPreference: 'primary' })
          .toArray();
        for (const doc of docs) {
          records.set(doc._id, toRunOwnershipRecord(doc));
        }
      }

      return records;
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'GET_RUN_OWNERSHIPS', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { runCount: ids.length },
        },
        error,
      );
    }
  }

  /**
   * Returns default index definitions for the workflows domain collections.
   */
  getDefaultIndexDefinitions(): MongoDBIndexConfig[] {
    return [
      { collection: TABLE_WORKFLOW_SNAPSHOT, keys: { workflow_name: 1, run_id: 1 }, options: { unique: true } },
      { collection: TABLE_WORKFLOW_SNAPSHOT, keys: { run_id: 1 } },
      { collection: TABLE_WORKFLOW_SNAPSHOT, keys: { workflow_name: 1 } },
      { collection: TABLE_WORKFLOW_SNAPSHOT, keys: { resourceId: 1 } },
      { collection: TABLE_WORKFLOW_SNAPSHOT, keys: { createdAt: -1 } },
      { collection: TABLE_WORKFLOW_SNAPSHOT, keys: { 'snapshot.status': 1 } },
    ];
  }

  /**
   * Creates default indexes for optimal query performance.
   */
  async createDefaultIndexes(): Promise<void> {
    if (this.#skipDefaultIndexes) {
      return;
    }

    for (const indexDef of this.getDefaultIndexDefinitions()) {
      try {
        const collection = await this.getCollection(indexDef.collection);
        await collection.createIndex(indexDef.keys, indexDef.options);
      } catch (error) {
        // Log but continue - indexes are performance optimizations
        this.logger?.warn?.(`Failed to create index on ${indexDef.collection}:`, error);
      }
    }
  }

  /**
   * Creates custom user-defined indexes for this domain's collections.
   */
  async createCustomIndexes(): Promise<void> {
    if (!this.#indexes || this.#indexes.length === 0) {
      return;
    }

    for (const indexDef of this.#indexes) {
      try {
        const collection = await this.getCollection(indexDef.collection);
        await collection.createIndex(indexDef.keys, indexDef.options);
      } catch (error) {
        // Log but continue - indexes are performance optimizations
        this.logger?.warn?.(`Failed to create custom index on ${indexDef.collection}:`, error);
      }
    }
  }

  async dangerouslyClearAll(): Promise<void> {
    const collection = await this.getCollection(TABLE_WORKFLOW_SNAPSHOT);
    await collection.deleteMany({});
    const owners = await this.getCollection(TABLE_WORKFLOW_RUN_OWNERS);
    await owners.deleteMany({});
  }

  async updateWorkflowResults({
    workflowName,
    runId,
    stepId,
    result,
    requestContext,
    state,
    fence,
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
    const check = this.#runFenceCheck(fence, runId, 'updateWorkflowResults');
    try {
      const collection = await this.getCollection(TABLE_WORKFLOW_SNAPSHOT);
      const run = { workflow_name: workflowName, run_id: runId };

      // Use findOneAndUpdate with aggregation pipeline for atomic read-modify-write
      // This ensures concurrent updates don't overwrite each other. The values are literals: a
      // pipeline reads a string starting with `$` as a field path.
      const update = (
        filter: Filter<Document>,
        contextUpdate: Record<string, unknown>,
        requestContextUpdate: Record<string, any>,
        session?: ClientSession,
      ) =>
        collection.findOneAndUpdate(
          filter,
          [
            {
              $set: {
                snapshot: {
                  $mergeObjects: [
                    '$snapshot',
                    {
                      context: {
                        $mergeObjects: ['$snapshot.context', { $literal: withSerializedErrors(contextUpdate) }],
                      },
                      requestContext: {
                        $mergeObjects: ['$snapshot.requestContext', { $literal: requestContextUpdate }],
                      },
                    },
                  ],
                },
                updatedAt: new Date(),
              },
            },
          ],
          { returnDocument: 'after', ignoreUndefined: true, session },
        );
      const stateUpdate = state === undefined ? {} : { __state: state };

      if (!startGuard && !completionGuard) {
        const updated = await withRunFence(this.#connector, check, session =>
          update(run, { [stepId]: result, ...stateUpdate }, requestContext, session),
        );
        return updated?.snapshot?.context ?? {};
      }

      const previousStepId = startGuard?.previousStep?.stepId;
      const guardedStepIds = [stepId, ...(previousStepId === undefined ? [] : [previousStepId])];
      for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
        const updated = await withRunFence(this.#connector, check, async session => {
          const stored = await collection.findOne(run, { readPreference: 'primary', session });
          const snapshot: WorkflowRunState | null = stored?.snapshot ?? null;
          assertWorkflowStepGuard({ snapshot, stepId, startGuard, completionGuard });
          // Without a prototype: a step can be named like an `Object.prototype` member.
          const context: WorkflowRunState['context'] = Object.assign(Object.create(null), snapshot!.context);
          // The write lands only while the steps the guard looked at are as it saw them.
          const unchanged = { $and: guardedStepIds.map(id => storedStepIs(id, context[id])) };
          const filter = { ...run, $expr: unchanged };
          // A prune only marks the step: state and request context stay as stored.
          if (completionGuard?.pruneOnly) {
            return update(filter, { [stepId]: continuedResult(context[stepId], result) }, {}, session);
          }
          const retired = retiredPreviousStep(context, stepId, startGuard);
          return update(filter, { ...retired, [stepId]: result, ...stateUpdate }, requestContext, session);
        });
        if (updated) return updated.snapshot.context;
      }
      throw new Error(`updateWorkflowResults kept conflicting with concurrent writes (run ${runId})`);
    } catch (error) {
      if (isRunFenceConflictError(error) || isWorkflowStepConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'UPDATE_WORKFLOW_RESULTS', 'FAILED'),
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
    fence,
  }: {
    workflowName: string;
    runId: string;
    opts: UpdateWorkflowStateOptions;
    fence?: RunFence;
  }): Promise<WorkflowRunState | undefined> {
    const check = this.#runFenceCheck(fence, runId, 'updateWorkflowState');
    try {
      const collection = await this.getCollection(TABLE_WORKFLOW_SNAPSHOT);

      // `expectedStatus` is a compare-and-set guard, not state. It becomes part of the query
      // filter so the match and the write stay a single atomic operation, and it is stripped
      // from the merged document so it can never be persisted into the snapshot.
      const { expectedStatus, ...state } = opts;
      const filter: Record<string, unknown> = { workflow_name: workflowName, run_id: runId };
      if (expectedStatus !== undefined) {
        filter['snapshot.status'] = { $in: Array.isArray(expectedStatus) ? expectedStatus : [expectedStatus] };
      }

      // Use findOneAndUpdate with aggregation pipeline for atomic read-modify-write
      // This ensures concurrent updates don't overwrite each other
      const updatedDoc = await withRunFence(this.#connector, check, session =>
        collection.findOneAndUpdate(
          filter,
          [
            {
              $set: {
                snapshot: {
                  $mergeObjects: ['$snapshot', { $literal: withSerializedErrors(state) }],
                },
                updatedAt: new Date(),
              },
            },
          ],
          { returnDocument: 'after', session },
        ),
      );

      if (!updatedDoc) {
        return undefined;
      }

      const snapshot = typeof updatedDoc.snapshot === 'string' ? JSON.parse(updatedDoc.snapshot) : updatedDoc.snapshot;

      if (!snapshot?.context) {
        throw new MastraError({
          id: createStorageErrorId('MONGODB', 'UPDATE_WORKFLOW_STATE', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.USER,
          text: `Snapshot not found for runId ${runId}`,
          details: { workflowName, runId },
        });
      }

      return snapshot;
    } catch (error) {
      if (error instanceof MastraError || isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'UPDATE_WORKFLOW_STATE', 'FAILED'),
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
    const check = this.#runFenceCheck(fence, runId, 'persistWorkflowSnapshot');
    try {
      const now = new Date();
      const collection = await this.getCollection(TABLE_WORKFLOW_SNAPSHOT);
      const run = { workflow_name: workflowName, run_id: runId };
      const guards = snapshotGuards({ expectedStatus, expectedLastTriggerEventId });
      const guarded = requireStoredRun || Object.keys(guards).length > 0;
      const row = {
        ...run,
        ...(resourceId !== undefined && { resourceId }),
        snapshot: withSerializedErrors(snapshot),
        updatedAt: updatedAt ?? now,
      };
      const created = { createdAt: createdAt ?? now };

      const write = async (session?: ClientSession) => {
        // A guarded upsert would insert a second document for a run its guards reject.
        const { matchedCount, upsertedCount } = await collection.updateOne(
          { ...run, ...guards },
          { $set: row, $setOnInsert: created },
          { upsert: !guarded, session },
        );
        if (matchedCount || upsertedCount) return true;
        if (requireStoredRun) return false;
        if (await collection.findOne(run, { projection: { _id: 1 }, readPreference: 'primary', session })) return false;
        await collection.insertOne({ ...row, ...created }, { session });
        return true;
      };

      for (let attempt = 1; ; attempt++) {
        try {
          return await withRunFence(this.#connector, check, write);
        } catch (error) {
          // Another first write of the run got in between: check the guards against it.
          if (!isDuplicateKeyError(error) || attempt === MAX_WRITE_ATTEMPTS) throw error;
        }
      }
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'PERSIST_WORKFLOW_SNAPSHOT', 'FAILED'),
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
      const collection = await this.getCollection(TABLE_WORKFLOW_SNAPSHOT);
      const result = await collection.findOne({
        workflow_name: workflowName,
        run_id: runId,
      });

      if (!result) {
        return null;
      }

      return typeof result.snapshot === 'string' ? safelyParseJSON(result.snapshot as string) : result.snapshot;
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'LOAD_WORKFLOW_SNAPSHOT', 'FAILED'),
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
    const options = args || {};
    try {
      const query: any = {};
      if (options.workflowName) {
        query['workflow_name'] = options.workflowName;
      }
      if (options.status) {
        query['snapshot.status'] = options.status;
      }
      if (options.fromDate) {
        query['createdAt'] = { $gte: options.fromDate };
      }
      if (options.toDate) {
        if (query['createdAt']) {
          query['createdAt'].$lte = options.toDate;
        } else {
          query['createdAt'] = { $lte: options.toDate };
        }
      }
      if (options.resourceId) {
        query['resourceId'] = options.resourceId;
      }

      const collection = await this.getCollection(TABLE_WORKFLOW_SNAPSHOT);
      let total = 0;

      let cursor = collection
        .find(query, options.summary ? { projection: SUMMARY_PROJECTION } : undefined)
        .sort({ createdAt: -1 });
      if (options.page !== undefined && typeof options.perPage === 'number') {
        // Validate page is non-negative
        if (options.page < 0) {
          throw new MastraError(
            {
              id: createStorageErrorId('MONGODB', 'LIST_WORKFLOW_RUNS', 'INVALID_PAGE'),
              domain: ErrorDomain.STORAGE,
              category: ErrorCategory.USER,
              details: { page: options.page },
            },
            new Error('page must be >= 0'),
          );
        }

        total = await collection.countDocuments(query);
        const normalizedPerPage = normalizePerPage(options.perPage, Number.MAX_SAFE_INTEGER);

        // Handle perPage = 0 edge case (MongoDB limit(0) disables limit)
        if (normalizedPerPage === 0) {
          return { runs: [], total };
        }

        const offset = options.page * normalizedPerPage;
        cursor = cursor.skip(offset);
        // Cap to MongoDB's 32-bit signed integer max to prevent overflow
        cursor = cursor.limit(Math.min(normalizedPerPage, 2147483647));
      }

      const results = await cursor.toArray();

      const runs = results.map(row => this.parseWorkflowRun(row, { summary: options.summary }));

      return {
        runs,
        total: total || runs.length,
      };
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'LIST_WORKFLOW_RUNS', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { workflowName: options.workflowName || 'unknown' },
        },
        error,
      );
    }
  }

  async getWorkflowRunById(args: { runId: string; workflowName?: string }): Promise<WorkflowRun | null> {
    try {
      const query: any = {};
      if (args.runId) {
        query['run_id'] = args.runId;
      }
      if (args.workflowName) {
        query['workflow_name'] = args.workflowName;
      }

      const collection = await this.getCollection(TABLE_WORKFLOW_SNAPSHOT);
      const result = await collection.findOne(query);
      if (!result) {
        return null;
      }

      return this.parseWorkflowRun(result);
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'GET_WORKFLOW_RUN_BY_ID', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { runId: args.runId },
        },
        error,
      );
    }
  }

  async deleteWorkflowRunById({
    runId,
    workflowName,
    fence,
    expectedStatus,
    expectedGuardedOnlySnapshotId,
  }: {
    runId: string;
    workflowName: string;
    fence?: RunFence;
    expectedStatus?: WorkflowRunStatus | WorkflowRunStatus[];
    expectedGuardedOnlySnapshotId?: string;
  }): Promise<void> {
    const check = this.#runFenceCheck(fence, runId, 'deleteWorkflowRunById');
    try {
      const collection = await this.getCollection(TABLE_WORKFLOW_SNAPSHOT);
      const guards = snapshotGuards({ expectedStatus, expectedGuardedOnlySnapshotId });
      await withRunFence(this.#connector, check, session =>
        collection.deleteOne({ workflow_name: workflowName, run_id: runId, ...guards }, { session }),
      );
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('MONGODB', 'DELETE_WORKFLOW_RUN_BY_ID', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { runId, workflowName },
        },
        error,
      );
    }
  }

  /**
   * Maps a document to a workflow run. With `summary`, the document comes from
   * `SUMMARY_PROJECTION` and its snapshot holds only the projected fields.
   */
  private parseWorkflowRun(row: any, { summary }: { summary?: boolean } = {}): WorkflowRun {
    let parsedSnapshot: WorkflowRunState | string = summary ? summarySnapshot(row.snapshot) : (row.snapshot as string);
    if (typeof parsedSnapshot === 'string') {
      try {
        parsedSnapshot = typeof row.snapshot === 'string' ? safelyParseJSON(row.snapshot as string) : row.snapshot;
      } catch (e) {
        // If parsing fails, return the raw snapshot string
        this.logger.warn(`Failed to parse snapshot for workflow ${row.workflow_name}: ${e}`);
      }
    }

    return {
      workflowName: row.workflow_name as string,
      runId: row.run_id as string,
      snapshot: parsedSnapshot,
      createdAt: row.createdAt ? new Date(row.createdAt) : new Date(),
      updatedAt: row.updatedAt ? new Date(row.updatedAt) : new Date(),
      resourceId: row.resourceId,
    };
  }
}
