import { randomUUID } from 'node:crypto';
import { ErrorDomain, ErrorCategory, MastraError } from '@mastra/core/error';
import {
  applyStateColumnsWrite,
  assertWorkflowStepGuard,
  createStorageErrorId,
  isRunFenceConflictError,
  isWorkflowStepConflictError,
  latestStepResults,
  matchesExpectedWorkflowStatus,
  materializeState,
  mergeStepResult,
  pickStateKeys,
  resolveRunFence,
  stateBaseOf,
  stateColumnsWrite,
  summarizeStepResult,
  unusedStateEntries,
  WorkflowsStorage,
  WorkflowStepConflictError,
  TABLE_WORKFLOW_RUN_ENTRIES,
  TABLE_WORKFLOW_RUN_OWNERS,
  TABLE_WORKFLOW_RUNS,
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
  StateColumnsWrite,
  StatePatchOp,
  StateRef,
  StateVersion,
  StoredWorkflowRun,
  StoredWorkflowRunHeader,
  TableRetentionPolicy,
  WorkflowRun,
  WorkflowRunAppendHeader,
  WorkflowRunAppendResult,
  WorkflowRunContinuingAppend,
  WorkflowRunEntry,
  WorkflowRunHeader,
  WorkflowRuns,
  StorageListWorkflowRunsInput,
  UpdateWorkflowStateOptions,
  WorkflowStepCompletionGuard,
  WorkflowStepStartGuard,
} from '@mastra/core/storage';
import { safeStringify } from '@mastra/core/utils/safe-stringify';
import type { StepResult, WorkflowRunState, WorkflowRunStatus } from '@mastra/core/workflows';
import type { ClientSession, Collection, Document, Filter } from 'mongodb';
import type { MongoDBConnector } from '../../connectors/MongoDBConnector';
import { resolveMongoDBConfig } from '../../db';
import { resolveTargets, runPrune } from '../../retention';
import type { MongoDBDomainConfig, MongoDBIndexConfig } from '../../types';
import { getRunClaims, isDuplicateKeyError, withRunFence } from '../run-fencing';
import type { RunClaimDocument, RunFenceCheck } from '../run-fencing';
import {
  entryFields,
  entryKey,
  entryResult,
  headerFields,
  journalEntries,
  stateColumnsOf,
  STEP_KINDS,
  toEntries,
  toStoredHeader,
} from './journal';
import type {
  DraftPayload,
  EntryDocument,
  EntryInput,
  HeaderlessAppend,
  RunDocument,
  RunKey,
  RunWrite,
  StateWrite,
} from './journal';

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
/** How many times `updateWorkflowResults` reads and merges again after another write won. */
const UPDATE_RESULTS_MAX_ATTEMPTS = 100;
const RUN_ENTRIES = { collection: TABLE_WORKFLOW_RUN_ENTRIES };
const JOURNAL_INDEXES: MongoDBIndexConfig[] = [
  { collection: TABLE_WORKFLOW_RUNS, keys: { run_id: 1 } },
  { collection: TABLE_WORKFLOW_RUNS, keys: { createdAt: -1 } },
  { collection: TABLE_WORKFLOW_RUNS, keys: { workflow_name: 1, createdAt: -1 } },
  { collection: TABLE_WORKFLOW_RUNS, keys: { workflow_name: 1, status: 1, createdAt: -1 } },
  { collection: TABLE_WORKFLOW_RUNS, keys: { resourceId: 1, createdAt: -1 } },
  { collection: TABLE_WORKFLOW_RUNS, keys: { status: 1, createdAt: -1 } },
  { collection: TABLE_WORKFLOW_RUNS, keys: { threadId: 1 } },
  { ...RUN_ENTRIES, keys: { workflow_name: 1, run_id: 1, seq: 1 }, options: { unique: true } },
  { ...RUN_ENTRIES, keys: { workflow_name: 1, run_id: 1, kind: 1, step_id: 1, seq: 1 } },
  // Finds the runs built on a run's state, to detach them when it is deleted.
  {
    ...RUN_ENTRIES,
    keys: { 'base.workflowName': 1, 'base.runId': 1 },
    options: { partialFilterExpression: { kind: 'state-base' } },
  },
];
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
 * Filter: the snapshot belongs to the thread, as `getSnapshotMemoryInfo` in core finds it: in a
 * suspended step's payload, or in the workflow input of a durable agent run.
 */
function snapshotThreadIs(threadId: string): Filter<Document> {
  const isSuspendedOnThread = {
    $and: [
      { $eq: ['$$step.v.status', 'suspended'] },
      { $eq: ['$$step.v.suspendPayload.__streamState.messageList.memoryInfo.threadId', { $literal: threadId }] },
    ],
  };
  const steps = { $ifNull: [{ $objectToArray: '$snapshot.context' }, []] };
  return {
    $or: [
      { 'snapshot.context.input.messageListState.memoryInfo.threadId': threadId },
      { $expr: { $anyElementTrue: { $map: { input: steps, as: 'step', in: isSuspendedOnThread } } } },
    ],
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
 * step guard reads. Neither field exists while the step isn't stored. With `whole`, the step is
 * exactly `stored`.
 */
function storedStepIs(
  stepId: string,
  stored: StepResult<any, any, any, any> | undefined,
  { whole }: { whole?: boolean } = {},
): Document {
  const step = { $getField: { field: { $literal: stepId }, input: '$snapshot.context' } };
  if (whole) return { $eq: [{ $ifNull: [step, null] }, { $literal: stored ?? null }] };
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
  static readonly MANAGED_COLLECTIONS = [
    TABLE_WORKFLOW_SNAPSHOT,
    TABLE_WORKFLOW_RUN_OWNERS,
    TABLE_WORKFLOW_RUNS,
    TABLE_WORKFLOW_RUN_ENTRIES,
  ] as const;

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

  /**
   * Delete workflow runs and ownership documents idle for longer than each policy's `maxAge`, batched.
   * The `workflowSnapshot` policy covers both storage versions.
   */
  async prune(policies: Record<string, TableRetentionPolicy>, options?: PruneOptions): Promise<PruneResult[]> {
    const targets = resolveTargets({
      policies,
      descriptor: WorkflowsStorageMongoDB.retentionTables,
      order: ['workflowSnapshot', 'runOwnership'],
    });
    const snapshotTarget = targets.findIndex(target => target.table === TABLE_WORKFLOW_SNAPSHOT);
    if (snapshotTarget !== -1 && (await this.#hasJournal())) {
      targets.splice(snapshotTarget + 1, 0, { ...targets[snapshotTarget]!, table: TABLE_WORKFLOW_RUNS });
    }
    return runPrune({
      connector: this.#connector,
      domain: 'workflows',
      targets,
      options,
      logger: this.logger,
      deleteBatch: (target, cutoff, limit) =>
        target.table === TABLE_WORKFLOW_RUNS ? this.#pruneRunsBatch(cutoff as Date, limit) : undefined,
    });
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

  /** @experimental */
  override supportsRunJournal(): boolean {
    return this.#connector.hasTransactions;
  }

  override supportsVersionedRunStatus(): boolean {
    return true;
  }

  override supportsAppendHeaderPatch(): boolean {
    return this.#connector.hasTransactions;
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
      ...(this.#connector.hasTransactions ? JOURNAL_INDEXES : []),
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
    const { runs, entries } = await this.#journal();
    await runs.deleteMany({});
    await entries.deleteMany({});
  }

  // Storage v2 runs. Each write is a transaction that updates the run's document first
  // (`#lockRun`), so two writes of one run, or a write and a delete, conflict and one of them runs
  // again. A read of more than one document reads one snapshot of the database.

  async #journal(): Promise<{ runs: Collection<RunDocument>; entries: Collection<EntryDocument> }> {
    // Connector collections are untyped.
    return {
      runs: (await this.getCollection(TABLE_WORKFLOW_RUNS)) as unknown as Collection<RunDocument>,
      entries: (await this.getCollection(TABLE_WORKFLOW_RUN_ENTRIES)) as unknown as Collection<EntryDocument>,
    };
  }

  /** Whether storage v2 runs can be stored here, for the methods that look in both versions. */
  #hasJournal(): Promise<boolean> {
    return this.#connector.probeTransactions();
  }

  async #journalWrite<T>(check: RunFenceCheck | undefined, write: (session: ClientSession) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return check
          ? await withRunFence(this.#connector, check, session => write(session!))
          : await this.#connector.runTransaction(write);
      } catch (error) {
        // Another write created the run in between.
        if (!isDuplicateKeyError(error) || attempt === MAX_WRITE_ATTEMPTS) throw error;
      }
    }
  }

  #runError(operation: string, workflowName: string, runId: string, error: unknown): MastraError {
    return new MastraError(
      {
        id: createStorageErrorId('MONGODB', operation, 'FAILED'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.THIRD_PARTY,
        details: { workflowName, runId },
      },
      error,
    );
  }

  /** The run, or null when it isn't stored. No other write of it commits before this transaction ends. */
  async #lockRun(
    session: ClientSession,
    { workflowName, runId }: RunKey,
    set: Partial<RunDocument> = {},
  ): Promise<RunDocument | null> {
    const { runs } = await this.#journal();
    return runs.findOneAndUpdate(
      { _id: { workflowName, runId } },
      { ...(Object.keys(set).length > 0 && { $set: set }), $inc: { writes: 1 } },
      { returnDocument: 'after', session },
    );
  }

  /** Stores a run without entries or state, for {@link #appendEntries} to add them. */
  async #createRun(session: ClientSession, run: RunWrite): Promise<RunDocument> {
    const { runs } = await this.#journal();
    const now = new Date();
    const created: RunDocument = {
      _id: { workflowName: run.workflowName, runId: run.runId },
      workflow_name: run.workflowName,
      run_id: run.runId,
      ...headerFields(run),
      lastSeq: 0,
      startStateSeq: 0,
      stateShared: false,
      ...applyStateColumnsWrite(undefined, undefined, 0),
      runToken: randomUUID(),
      writes: 0,
      createdAt: now,
      updatedAt: now,
    };
    await runs.insertOne(created, { session });
    return created;
  }

  /**
   * Adds `entries` after the locked run's `lastSeq`, deletes the earlier entries of the steps they
   * replace, and writes `fields` and the state columns to the run. Returns the run as stored.
   */
  async #appendEntries(
    session: ClientSession,
    run: RunDocument,
    entries: EntryInput[],
    write: StateColumnsWrite | undefined,
    fields: Partial<RunDocument>,
  ): Promise<RunDocument> {
    const journal = await this.#journal();
    const key = entryKey(run._id);
    const stepIds = entries.flatMap(({ kind, step_id }) => (kind === 'step' ? [step_id!] : []));
    const firstSeqs = new Map<string, number>();
    if (stepIds.length > 0) {
      const replaced = await journal.entries
        .find(
          { ...key, kind: 'step', step_id: { $in: stepIds } },
          { projection: { seq: 1, first_seq: 1, step_id: 1 }, session },
        )
        .toArray();
      for (const { step_id, seq, first_seq } of replaced) {
        firstSeqs.set(step_id!, Math.min(first_seq ?? seq, firstSeqs.get(step_id!) ?? Infinity));
      }
      const continued = new Set(entries.filter(entry => entry.continued).map(entry => entry.step_id));
      const rewritten = [...firstSeqs.keys()].filter(stepId => !continued.has(stepId));
      if (rewritten.length > 0) {
        await journal.entries.deleteMany(
          { ...key, kind: { $in: STEP_KINDS }, step_id: { $in: rewritten } },
          { session },
        );
      }
    }

    const docs: Omit<EntryDocument, '_id'>[] = [];
    for (const [index, entry] of entries.entries()) {
      const seq = run.lastSeq + index + 1;
      const firstSeq = entry.kind === 'step' ? firstSeqs.get(entry.step_id!) : undefined;
      const position = { seq, ...(firstSeq !== undefined && { first_seq: firstSeq }) };
      if (entry.continued) {
        // Marked where it is stored, so its result never leaves the database.
        await journal.entries.updateOne(
          { ...key, kind: 'step', step_id: entry.step_id },
          { $set: { ...position, continued: true } },
          { session },
        );
      } else {
        docs.push({ ...key, ...position, ...entryFields(entry) } as Omit<EntryDocument, '_id'>);
      }
    }
    if (docs.length > 0) await journal.entries.insertMany(docs as EntryDocument[], { session });

    const lastSeq = run.lastSeq + entries.length;
    const written = { ...fields, ...applyStateColumnsWrite(run, write, lastSeq), lastSeq };
    await journal.runs.updateOne({ _id: run._id }, { $set: written }, { session });
    return { ...run, ...written };
  }

  /** The latest entry of each step (only of `stepIds` when given) up to `upToSeq`, and the step patches after it. */
  async #stepEntries(
    session: ClientSession,
    run: RunKey,
    { stepIds, upToSeq, summary }: { stepIds?: string[]; upToSeq?: number; summary?: boolean } = {},
  ): Promise<EntryDocument[]> {
    const { entries } = await this.#journal();
    const filter: Filter<EntryDocument> = {
      ...entryKey(run),
      kind: { $in: STEP_KINDS },
      ...(stepIds && { step_id: { $in: stepIds } }),
      ...(upToSeq !== undefined && { seq: { $lte: upToSeq } }),
    };
    if (!summary) return entries.find(filter, { session }).toArray();
    // A patched step is summarized from its patched result, so it is read in full.
    // Grouped, because a transaction can't run `distinct` on a sharded collection.
    const patchedSteps = await entries
      .aggregate<{ _id: string }>(
        [{ $match: { ...entryKey(run), kind: 'step-patch' } }, { $group: { _id: '$step_id' } }],
        {
          session,
        },
      )
      .toArray();
    const patched = patchedSteps.map(step => step._id);
    const summarized = {
      $and: [{ $eq: ['$status', 'success'] }, { $not: { $in: ['$step_id', { $literal: ['input', ...patched] }] } }],
    };
    return entries
      .aggregate<EntryDocument>(
        [{ $match: filter }, { $set: { payload: { $cond: [summarized, '$$REMOVE', '$payload'] } } }],
        { session },
      )
      .toArray();
  }

  /** The entries `materializeState` uses for a run's state as of `at` (latest without it). */
  async #stateEntries(session: ClientSession, run: RunKey, at?: StateVersion): Promise<WorkflowRunEntry[]> {
    const { entries } = await this.#journal();
    const key = { ...entryKey(run), step_id: null };
    const upTo = at ? { $lte: at.seq } : {};
    // The drafts a draft is on can build on any earlier version.
    if (at?.draft) {
      return toEntries(await entries.find({ ...key, kind: { $nin: STEP_KINDS }, seq: upTo }, { session }).toArray());
    }
    const base = await entries.findOne(
      { ...key, kind: { $in: ['state', 'state-base'] }, ...(at && { seq: upTo }) },
      { sort: { seq: -1 }, projection: { seq: 1 }, session },
    );
    const range = { $gte: base?.seq ?? 0, ...upTo };
    const kind = { $in: ['state' as const, 'state-base' as const, 'state-patch' as const] };
    return toEntries(await entries.find({ ...key, kind, seq: range }, { session }).toArray());
  }

  /** The state of the run's entries as of `at`, on the state of the run they build on. */
  async #resolveState(
    session: ClientSession,
    entries: WorkflowRunEntry[],
    at?: StateVersion,
  ): Promise<Record<string, any>> {
    const ref = stateBaseOf(entries, at);
    if (!ref) return materializeState(entries, { at });
    const baseEntries = await this.#stateEntries(session, ref, ref);
    const base = baseEntries.length > 0 ? await this.#resolveState(session, baseEntries, ref) : {};
    return materializeState(entries, { at, base });
  }

  async #findRun(session: ClientSession | undefined, { workflowName, runId }: RunKey): Promise<RunDocument | null> {
    const { runs } = await this.#journal();
    return runs.findOne({ _id: { workflowName, runId } }, { readPreference: 'primary', session });
  }

  /** A storage v2 run rebuilt as a `WorkflowRunState`. */
  async #materializeRun(session: ClientSession, run: RunDocument): Promise<WorkflowRunState> {
    const steps = toEntries(await this.#stepEntries(session, run._id));
    const value = await this.#resolveState(session, await this.#stateEntries(session, run._id));
    const context = Object.fromEntries(latestStepResults(steps));
    return { ...JSON.parse(run.header), context, value } as WorkflowRunState;
  }

  #loadStoredRun(key: RunKey): Promise<{ run: RunDocument; snapshot: WorkflowRunState } | null> {
    return this.#connector.readSnapshot(async session => {
      const run = await this.#findRun(session, key);
      return run && { run, snapshot: await this.#materializeRun(session, run) };
    });
  }

  async #stepResults(
    session: ClientSession,
    run: RunKey,
    stepIds: string[],
    upToSeq?: number,
  ): Promise<Record<string, StepResult<any, any, any, any>>> {
    const entries = toEntries(await this.#stepEntries(session, run, { stepIds, upToSeq }));
    return Object.fromEntries(latestStepResults(entries)) as Record<string, StepResult<any, any, any, any>>;
  }

  async loadWorkflowRunHeader({ workflowName, runId }: RunKey): Promise<StoredWorkflowRunHeader | null> {
    try {
      const run = await this.#findRun(undefined, { workflowName, runId });
      return run && { ...toStoredHeader(run), ...(run.resourceId != null && { resourceId: run.resourceId }) };
    } catch (error) {
      throw this.#runError('LOAD_WORKFLOW_RUN_HEADER', workflowName, runId, error);
    }
  }

  async loadWorkflowRun({
    workflowName,
    runId,
    successfulSteps,
  }: RunKey & { successfulSteps: 'full' | 'summary' }): Promise<StoredWorkflowRun | null> {
    const summary = successfulSteps === 'summary';
    try {
      return await this.#connector.readSnapshot(async session => {
        const run = await this.#findRun(session, { workflowName, runId });
        if (!run) return null;
        const entries = toEntries(await this.#stepEntries(session, run._id, { summary }));
        const summarizedStepIds: string[] = [];
        const steps = Object.fromEntries(
          [...(latestStepResults(entries) as Map<string, StoredWorkflowRun['steps'][string]>)].map(
            ([stepId, result]) => {
              if (!summary || stepId === 'input' || result?.status !== 'success') return [stepId, result];
              summarizedStepIds.push(stepId);
              return [stepId, summarizeStepResult(result)];
            },
          ),
        );
        const state = await this.#resolveState(session, await this.#stateEntries(session, run._id));
        return { ...toStoredHeader(run), state, steps, summarizedStepIds };
      });
    } catch (error) {
      throw this.#runError('LOAD_WORKFLOW_RUN', workflowName, runId, error);
    }
  }

  async loadWorkflowRunSteps({
    workflowName,
    runId,
    stepIds,
    upToSeq,
    expectedLastSeq,
    expectedRunToken,
  }: RunKey & {
    stepIds: string[];
    upToSeq?: number;
    expectedLastSeq?: number;
    expectedRunToken?: string;
  }): Promise<Record<string, StepResult<any, any, any, any>> | null> {
    try {
      return await this.#connector.readSnapshot(async session => {
        const run = await this.#findRun(session, { workflowName, runId });
        if (!run) return null;
        if (expectedLastSeq !== undefined && run.lastSeq !== expectedLastSeq) return null;
        if (expectedRunToken !== undefined && run.runToken !== expectedRunToken) return null;
        return this.#stepResults(session, run._id, stepIds, upToSeq);
      });
    } catch (error) {
      throw this.#runError('LOAD_WORKFLOW_RUN_STEPS', workflowName, runId, error);
    }
  }

  async loadWorkflowRunStep({
    workflowName,
    runId,
    stepId,
  }: RunKey & {
    stepId: string;
  }): Promise<(StoredWorkflowRunHeader & { steps: Record<string, StepResult<any, any, any, any>> }) | null> {
    try {
      return await this.#connector.readSnapshot(async session => {
        const run = await this.#findRun(session, { workflowName, runId });
        if (!run) return null;
        return {
          ...toStoredHeader(run),
          ...(run.resourceId != null && { resourceId: run.resourceId }),
          steps: await this.#stepResults(session, run._id, [stepId]),
        };
      });
    } catch (error) {
      throw this.#runError('LOAD_WORKFLOW_RUN_STEP', workflowName, runId, error);
    }
  }

  async loadWorkflowRunState({
    workflowName,
    runId,
    seq,
    keys,
  }: RunKey & { seq?: number; keys?: string[] }): Promise<Record<string, any> | null> {
    try {
      return await this.#connector.readSnapshot(async session => {
        const run = await this.#findRun(session, { workflowName, runId });
        if (!run) return null;
        const at = seq === undefined ? undefined : { seq };
        return pickStateKeys(
          await this.#resolveState(session, await this.#stateEntries(session, run._id, at), at),
          keys,
        );
      });
    } catch (error) {
      throw this.#runError('LOAD_WORKFLOW_RUN_STATE', workflowName, runId, error);
    }
  }

  async updateWorkflowRunHeader({
    workflowName,
    runId,
    opts,
    fence,
  }: RunKey & { opts: UpdateWorkflowStateOptions; fence?: RunFence }): Promise<StoredWorkflowRunHeader | undefined> {
    const check = this.#runFenceCheck(fence, runId, 'updateWorkflowRunHeader');
    try {
      return (await this.#patchHeader(check, { workflowName, runId }, opts)) || undefined;
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw this.#runError('UPDATE_WORKFLOW_RUN_HEADER', workflowName, runId, error);
    }
  }

  /** Null when the run isn't stored, false when its status isn't the expected one. */
  #patchHeader(
    check: RunFenceCheck | undefined,
    key: RunKey,
    { expectedStatus, ...patch }: UpdateWorkflowStateOptions,
  ): Promise<StoredWorkflowRunHeader | null | false> {
    return this.#journalWrite(check, async session => {
      const run = await this.#lockRun(session, key);
      if (!run) return null;
      if (!matchesExpectedWorkflowStatus(run.status, expectedStatus)) return false;
      const header: WorkflowRunHeader = { ...JSON.parse(run.header), ...patch };
      const { runs } = await this.#journal();
      const fields = { header: safeStringify(header), status: header.status, updatedAt: new Date() };
      await runs.updateOne({ _id: run._id }, { $set: fields }, { session });
      return { ...toStoredHeader(run), header };
    });
  }

  async writeWorkflowRunCheckpoint({
    fence,
    expectedStatus,
    expectedLastTriggerEventId,
    requireStoredRun,
    expectedRunToken,
    steps,
    state,
    stateBase,
    statePatch,
    ...run
  }: RunWrite &
    StateWrite & {
      steps: Record<string, StepResult<any, any, any, any>>;
      fence?: RunFence;
      expectedStatus?: WorkflowRunStatus | WorkflowRunStatus[];
      expectedLastTriggerEventId?: string | null;
      requireStoredRun?: boolean;
      expectedRunToken?: string;
    }): Promise<{ lastSeq: number; runToken: string } | null> {
    const check = this.#runFenceCheck(fence, run.runId, 'writeWorkflowRunCheckpoint');
    const entries = journalEntries(steps, { state, stateBase, statePatch }, true);
    const base = state === undefined ? stateBase : undefined;
    try {
      return await this.#journalWrite(check, async session => {
        const stored = await this.#lockRun(session, run);
        if (!stored && requireStoredRun) return null;
        if (stored) {
          if (expectedRunToken !== undefined && stored.runToken !== expectedRunToken) return null;
          if (!matchesExpectedWorkflowStatus(stored.status, expectedStatus)) return null;
          if (expectedLastTriggerEventId !== undefined) {
            const { appliedTriggerEventIds }: WorkflowRunHeader = JSON.parse(stored.header);
            if ((appliedTriggerEventIds?.at(-1) ?? null) !== expectedLastTriggerEventId) return null;
          }
        }
        if (base) await this.#shareState(session, run, base);

        const journal = await this.#journal();
        const current = stored ?? (await this.#createRun(session, run));
        // Other runs still read the earlier state entries of a shared state.
        const isShared = current.stateShared || (base?.workflowName === run.workflowName && base.runId === run.runId);
        await journal.entries.deleteMany(
          { ...entryKey(run), ...(isShared && { kind: { $in: STEP_KINDS } }) },
          { session },
        );
        const { lastSeq, runToken } = await this.#appendEntries(
          session,
          current,
          entries,
          stateColumnsWrite({ state, stateBase, statePatch }, true),
          { ...headerFields(run), startStateSeq: current.lastSeq + entries.length, updatedAt: new Date() },
        );
        return { lastSeq, runToken };
      });
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw this.#runError('WRITE_WORKFLOW_RUN_CHECKPOINT', run.workflowName, run.runId, error);
    }
  }

  /**
   * Marks the state of the run `base` names as shared, for a run about to build on it. Writing that
   * run makes a delete or cleanup of it conflict. Rejects a version that isn't stored or, so that
   * runs can't build on each other in a loop, not written yet.
   */
  async #shareState(session: ClientSession, run: RunKey, base: StateRef): Promise<void> {
    const { entries } = await this.#journal();
    const shared = await this.#lockRun(session, base, { stateShared: true });
    const version = base.draft
      ? { kind: 'state-draft' as const, seq: base.seq }
      : { kind: { $in: ['state' as const, 'state-base' as const] }, seq: { $lte: base.seq } };
    const isStored =
      shared &&
      base.seq <= shared.lastSeq &&
      (await entries.findOne({ ...entryKey(base), step_id: null, ...version }, { projection: { _id: 1 }, session }));
    if (!isStored) {
      throw new Error(
        `Workflow run ${run.workflowName}/${run.runId} builds on state version ${base.seq} of ${base.workflowName}/${base.runId}, which is not stored`,
      );
    }
  }

  async appendWorkflowRunEntries(
    args: {
      workflowName: string;
      runId: string;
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
  ): Promise<WorkflowRunAppendResult | null> {
    const { workflowName, runId, steps, stepPatches, state, statePatch, startStateSeq, expectedStatus } = args;
    const guarded = !!(args.startGuard || args.completionGuard);
    if (guarded && args.header) throw new Error('Step guards apply to header-less appends');
    if (args.headerPatch && args.header) throw new Error('A header patch applies to header-less appends');
    if (guarded)
      return this.#appendAndCheckpoint('appendWorkflowRunEntries', args, session => this.#appendGuarded(session, args));

    const entries = journalEntries(steps, { state, statePatch }, false, stepPatches);
    const write = stateColumnsWrite({ state, statePatch }, false);
    if (!args.header) {
      return this.#appendAndCheckpoint('appendWorkflowRunEntries', args, async session => {
        const run = await this.#lockRun(session, args);
        if (!run || !matchesExpectedWorkflowStatus(run.status, expectedStatus)) return null;
        return this.#appendWithoutHeader(session, run, entries, write, args);
      });
    }

    const { header, resourceId, threadId } = args;
    const check = this.#runFenceCheck(args.fence, runId, 'appendWorkflowRunEntries');
    try {
      return await this.#journalWrite(check, async session => {
        const run = { workflowName, runId, header, resourceId, threadId };
        const stored = await this.#lockRun(session, run);
        if (stored && !matchesExpectedWorkflowStatus(stored.status, expectedStatus)) return null;
        const { lastSeq, runToken } = await this.#appendEntries(
          session,
          stored ?? (await this.#createRun(session, run)),
          entries,
          write,
          { ...headerFields(run), ...(startStateSeq !== undefined && { startStateSeq }), updatedAt: new Date() },
        );
        return { lastSeq, runToken };
      });
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw this.#runError('APPEND_WORKFLOW_RUN_ENTRIES', workflowName, runId, error);
    }
  }

  /** `#appendGuarded` with the marked step's entry marked in place, so its result is never read here. */
  async appendWorkflowRunEntriesContinuing(args: WorkflowRunContinuingAppend): Promise<WorkflowRunAppendResult | null> {
    return this.#appendAndCheckpoint('appendWorkflowRunEntriesContinuing', args, session =>
      this.#appendGuarded(session, args),
    );
  }

  /** Commits a header-less append, then writes a full state when the run's state is due one. */
  async #appendAndCheckpoint(
    operation: string,
    {
      workflowName,
      runId,
      fence,
      headerPatch,
    }: RunKey & { fence?: RunFence; headerPatch?: UpdateWorkflowStateOptions },
    append: (session: ClientSession) => Promise<HeaderlessAppend | null>,
  ): Promise<WorkflowRunAppendResult | null> {
    const check = this.#runFenceCheck(fence, runId, operation);
    let appended: HeaderlessAppend | null;
    try {
      appended = await this.#journalWrite(check, append);
    } catch (error) {
      if (isRunFenceConflictError(error) || isWorkflowStepConflictError(error)) throw error;
      throw this.#runError('APPEND_WORKFLOW_RUN_ENTRIES', workflowName, runId, error);
    }
    if (!appended) return null;
    const { run, headerApplied } = appended;
    await this.checkpointStateIfDue({ workflowName, runId, columns: stateColumnsOf(run) });
    return {
      lastSeq: run.lastSeq,
      runToken: run.runToken,
      ...(headerPatch && { headerApplied, header: JSON.parse(run.header) }),
    };
  }

  /**
   * A header-less append to the locked run: merges `requestContext` into the stored header's, and
   * applies `headerPatch` when the stored status matches the patch's `expectedStatus`.
   */
  async #appendWithoutHeader(
    session: ClientSession,
    run: RunDocument,
    entries: EntryInput[],
    write: StateColumnsWrite | undefined,
    {
      requestContext,
      startStateSeq,
      headerPatch,
    }: { requestContext?: Record<string, any>; startStateSeq?: number; headerPatch?: UpdateWorkflowStateOptions } = {},
  ): Promise<HeaderlessAppend> {
    const fields: Partial<RunDocument> = {
      updatedAt: new Date(),
      ...(startStateSeq !== undefined && { startStateSeq }),
    };
    const { expectedStatus, ...patch } = headerPatch ?? {};
    const headerApplied = !!headerPatch && matchesExpectedWorkflowStatus(run.status, expectedStatus);
    if (requestContext !== undefined || headerApplied) {
      let header: WorkflowRunHeader = JSON.parse(run.header);
      if (requestContext !== undefined) {
        header = { ...header, requestContext: { ...header.requestContext, ...requestContext } };
      }
      if (headerApplied) header = { ...header, ...patch };
      fields.header = safeStringify(header);
      fields.status = header.status;
    }
    return { run: await this.#appendEntries(session, run, entries, write, fields), headerApplied };
  }

  /**
   * A header-less append of one step checked by its step guards against the run as stored, as
   * `updateWorkflowResults` checks a v1 snapshot.
   *
   * With `continued` (`appendWorkflowRunEntriesContinuing`), the step it names is marked continued:
   * under `startGuard` the predecessor, on the condition `retiredPreviousStep` uses; under a prune,
   * the guarded step itself. Only its summary is read, which has the `status` and `metadata` that the
   * guard and that condition look at. A step with patches after its entry, or a result that isn't an
   * object, is read in full and written as `continuedResult` makes it.
   */
  async #appendGuarded(
    session: ClientSession,
    {
      workflowName,
      runId,
      steps,
      stepPatches,
      state,
      statePatch,
      requestContext,
      startStateSeq,
      expectedStatus,
      startGuard,
      completionGuard,
      headerPatch,
      continued,
    }: RunKey & {
      steps: Record<string, StepResult<any, any, any, any>>;
      stepPatches?: Record<string, StatePatchOp[]>;
      state?: Record<string, any>;
      statePatch?: StatePatchOp[];
      requestContext?: Record<string, any>;
      startStateSeq?: number;
      expectedStatus?: WorkflowRunStatus | WorkflowRunStatus[];
      startGuard?: WorkflowStepStartGuard;
      completionGuard?: WorkflowStepCompletionGuard;
      headerPatch?: UpdateWorkflowStateOptions;
      continued?: { stepId: string; eventId?: string };
    },
  ): Promise<HeaderlessAppend | null> {
    const key = { workflowName, runId };
    const pruneOnly = completionGuard?.pruneOnly;
    // A prune by name writes no step of its own: it guards the step it marks.
    const pruneByName = !!(pruneOnly && continued);
    const [stepId, ...others] = pruneByName ? [continued!.stepId] : Object.keys(steps);
    if (!stepId || others.length) throw new Error('A guarded append writes exactly one step');

    const run = await this.#lockRun(session, key);
    if (run && !matchesExpectedWorkflowStatus(run.status, expectedStatus)) return null;
    if (!run) {
      assertWorkflowStepGuard({ snapshot: null, stepId, startGuard, completionGuard });
      return null;
    }

    const readIds = [
      ...(pruneByName ? [] : [stepId]),
      ...(startGuard?.previousStep ? [startGuard.previousStep.stepId] : []),
    ];
    // Without a prototype: a step can be named like an `Object.prototype` member.
    const context: WorkflowRunState['context'] = Object.assign(
      Object.create(null),
      readIds.length > 0 ? await this.#stepResults(session, key, readIds) : undefined,
    );
    const marked = continued && (await this.#readContinued(session, key, continued.stepId));
    if (pruneByName && marked) context[stepId] = marked.result;

    try {
      const snapshot = { ...JSON.parse(run.header), context } as WorkflowRunState;
      assertWorkflowStepGuard({ snapshot, stepId, startGuard, completionGuard });
    } catch (error) {
      if (!isWorkflowStepConflictError(error)) throw error;
      if (error.reason === 'completed') {
        // The whole run as stored, which core needs to recover the delivery.
        const stored = await this.#materializeRun(session, run);
        throw new WorkflowStepConflictError('completed', error.storedResult, stored.requestContext, stored);
      }
      if (pruneByName && marked && !marked.full) {
        throw new WorkflowStepConflictError(error.reason, (await this.#stepResults(session, key, [stepId]))[stepId]);
      }
      throw error;
    }

    const written: Record<string, StepResult<any, any, any, any>> = pruneByName
      ? {}
      : { [stepId]: pruneOnly ? continuedResult(context[stepId], steps[stepId]!) : steps[stepId]! };
    let markedStepId: string | undefined;
    const isMarked =
      marked &&
      (pruneByName ||
        (continued!.eventId !== undefined &&
          isRetiredBy(marked.result, stepId, { stepId: continued!.stepId, eventId: continued!.eventId })));
    if (isMarked && !marked.full) markedStepId = continued!.stepId;
    const retired =
      isMarked && marked.full ? { [continued!.stepId]: continuedResult(marked.result, marked.result) } : {};

    // A prune only marks the step: state and request context stay as stored.
    const stateWrite = pruneOnly ? {} : { state, statePatch };
    const allSteps = { ...written, ...retired, ...retiredPreviousStep(context, stepId, startGuard) };
    const entries = journalEntries(allSteps, stateWrite, false, stepPatches);
    // After the step entries, where `journalEntries` puts a step it is given.
    if (markedStepId !== undefined) {
      entries.splice(Object.keys(allSteps).length, 0, { kind: 'step', step_id: markedStepId, continued: true });
    }
    return this.#appendWithoutHeader(session, run, entries, stateColumnsWrite(stateWrite, false), {
      requestContext: pruneOnly ? undefined : requestContext,
      startStateSeq,
      headerPatch,
    });
  }

  /** The stored step a continuation marks: its summary, or its whole result with `full`. */
  async #readContinued(
    session: ClientSession,
    run: RunKey,
    stepId: string,
  ): Promise<{ result: StepResult<any, any, any, any>; full: boolean } | undefined> {
    const { entries } = await this.#journal();
    const step = { ...entryKey(run), step_id: stepId };
    const stored = await entries.findOne({ ...step, kind: 'step' }, { projection: { payload: 0 }, session });
    if (!stored) return undefined;
    const isPatched = await entries.findOne({ ...step, kind: 'step-patch' }, { projection: { _id: 1 }, session });
    if (stored.summary !== undefined && !isPatched) return { result: entryResult(stored)!, full: false };
    const result = (await this.#stepResults(session, run, [stepId]))[stepId];
    return result && { result, full: true };
  }

  async mergeWorkflowRunStepResult({
    workflowName,
    runId,
    stepId,
    result,
    requestContext,
    statePatch,
    fence,
  }: RunKey & {
    stepId: string;
    result: StepResult<any, any, any, any>;
    requestContext?: Record<string, any>;
    statePatch?: StatePatchOp[];
    fence?: RunFence;
  }): Promise<{ lastSeq: number; result: StepResult<any, any, any, any> } | null> {
    const check = this.#runFenceCheck(fence, runId, 'mergeWorkflowRunStepResult');
    let merged: { run: RunDocument; result: StepResult<any, any, any, any> } | null;
    try {
      merged = await this.#journalWrite(check, async session => {
        const run = await this.#lockRun(session, { workflowName, runId });
        if (!run) return null;
        const stored = await this.#stepResults(session, run._id, [stepId]);
        const next = mergeStepResult(Object.hasOwn(stored, stepId) ? stored[stepId] : undefined, result);
        const entries = journalEntries({ [stepId]: next }, { statePatch }, false);
        const write = stateColumnsWrite({ statePatch }, false);
        const appended = await this.#appendWithoutHeader(session, run, entries, write, { requestContext });
        return { run: appended.run, result: next };
      });
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw this.#runError('MERGE_WORKFLOW_RUN_STEP_RESULT', workflowName, runId, error);
    }
    if (!merged) return null;
    await this.checkpointStateIfDue({ workflowName, runId, columns: stateColumnsOf(merged.run) });
    return { lastSeq: merged.run.lastSeq, result: merged.result };
  }

  /**
   * Unfenced: it writes the run's state as of `stateSeq`, which a stale owner rebuilds the same, and
   * only while that is still the run's latest state write.
   */
  protected override async writeStateCheckpoint({
    workflowName,
    runId,
    stateSeq,
    state,
  }: RunKey & { stateSeq: number; state: Record<string, any> }): Promise<void> {
    await this.#journalWrite(undefined, async session => {
      const run = await this.#lockRun(session, { workflowName, runId });
      if (run?.stateSeq !== stateSeq) return;
      const entry: EntryInput = { kind: 'state', step_id: null, payload: state };
      await this.#appendEntries(session, run, [entry], stateColumnsWrite({ state }, false), {});
    });
  }

  async appendWorkflowRunStateDraft(
    args: RunKey & ({ on: StateVersion; ops: StatePatchOp[] } | { state: Record<string, any> }),
  ): Promise<{ seq: number }> {
    const { workflowName, runId } = args;
    const check = this.#runFenceCheck(undefined, runId, 'appendWorkflowRunStateDraft');
    const payload: DraftPayload =
      'state' in args
        ? { state: args.state }
        : { on: args.on.draft ? { seq: args.on.seq, draft: true } : { seq: args.on.seq }, ops: args.ops };
    try {
      return await this.#journalWrite(check, async session => {
        const run = await this.#lockRun(session, args);
        if (!run) throw new Error(`Storage v2 run ${workflowName}/${runId} is not stored`);
        const entry: EntryInput = { kind: 'state-draft', step_id: null, payload };
        const { lastSeq } = await this.#appendEntries(session, run, [entry], undefined, { stateShared: true });
        return { seq: lastSeq };
      });
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw this.#runError('APPEND_WORKFLOW_RUN_STATE_DRAFT', workflowName, runId, error);
    }
  }

  async dropUnusedStateEntries({
    workflowName,
    runId,
    expectedLastSeq,
    expectedRunToken,
    protectDraftSeqs,
  }: RunKey & {
    expectedLastSeq: number;
    expectedRunToken?: string;
    protectDraftSeqs?: readonly number[];
  }): Promise<void> {
    try {
      await this.#journalWrite(undefined, async session => {
        const run = await this.#lockRun(session, { workflowName, runId });
        if (run?.lastSeq !== expectedLastSeq) return;
        if (expectedRunToken !== undefined && run.runToken !== expectedRunToken) return;
        const { entries } = await this.#journal();
        const state = { ...entryKey(run._id), step_id: null };
        const stored = await entries
          .find(state, { projection: { payload: 0 }, session })
          .sort({ seq: 1 })
          .toArray();
        const children = await this.#stateChildren(session, run._id);
        const unused = unusedStateEntries(stored, run.startStateSeq, [
          ...children.map(child => JSON.parse(child.payload!) as StateRef),
          // A protected draft counts as referenced: its child's linking write may not have landed yet.
          ...(protectDraftSeqs ?? []).map(seq => ({ seq, draft: true as const })),
        ]);
        if (unused.length > 0) await entries.deleteMany({ ...state, seq: { $in: unused } }, { session });
      });
    } catch (error) {
      this.logger.warn('Failed to drop unused storage v2 state entries', { workflowName, runId, error });
    }
  }

  /** The `state-base` entries of the runs built on a run's state. */
  async #stateChildren(session: ClientSession, { workflowName, runId }: RunKey): Promise<EntryDocument[]> {
    const { entries } = await this.#journal();
    const base = { 'base.workflowName': workflowName, 'base.runId': runId };
    return entries.find({ kind: 'state-base', ...base }, { session }).toArray();
  }

  /**
   * Deletes a locked run with its entries. The runs built on its state get the full state in place
   * of their `state-base` entry, so they keep reading the same state.
   */
  async #deleteRun(session: ClientSession, run: RunDocument): Promise<void> {
    const { runs, entries } = await this.#journal();
    if (run.stateShared) {
      const states = new Map<string, string>();
      for (const child of await this.#stateChildren(session, run._id)) {
        const ref: StateRef = JSON.parse(child.payload!);
        const version = `${ref.seq}:${ref.draft === true}`;
        let state = states.get(version);
        if (state === undefined) {
          state = safeStringify(await this.#resolveState(session, await this.#stateEntries(session, ref, ref), ref));
          states.set(version, state);
        }
        await entries.updateOne(
          { _id: child._id },
          { $set: { kind: 'state', payload: state }, $unset: { base: '' } },
          { session },
        );
      }
    }
    await entries.deleteMany(entryKey(run._id), { session });
    await runs.deleteOne({ _id: run._id }, { session });
  }

  /** Deletes up to `limit` storage v2 runs last written before `cutoff`, each in its own transaction. */
  async #pruneRunsBatch(cutoff: Date, limit: number): Promise<number> {
    const { runs } = await this.#journal();
    const aged = await runs
      .find({ updatedAt: { $lt: cutoff } }, { projection: { _id: 1 } })
      .limit(limit)
      .toArray();
    let deleted = 0;
    for (const { _id } of aged) {
      deleted += await this.#journalWrite(undefined, async session => {
        const run = await this.#lockRun(session, _id);
        if (!run || run.updatedAt >= cutoff) return 0;
        await this.#deleteRun(session, run);
        return 1;
      });
    }
    return deleted;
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

      // Concurrent foreach items each write the whole output array with only their own item set, so
      // the stored step result is merged with core's merge. The write lands only while the steps it
      // was built from are as they were read; otherwise read and merge again.
      const previousStepId = startGuard?.previousStep?.stepId;
      for (let attempt = 0; attempt < UPDATE_RESULTS_MAX_ATTEMPTS; attempt++) {
        const written = await withRunFence(this.#connector, check, async session => {
          const stored = await collection.findOne(run, { readPreference: 'primary', session });
          const snapshot: WorkflowRunState | null = stored?.snapshot ?? null;
          if (!snapshot) await this.#assertNotJournalRun({ workflowName, runId });
          assertWorkflowStepGuard({ snapshot, stepId, startGuard, completionGuard });
          if (!snapshot) return {};
          // Without a prototype: a step can be named like an `Object.prototype` member.
          const context: WorkflowRunState['context'] = Object.assign(Object.create(null), snapshot.context);
          // Only an array output is merged with the stored one.
          const whole = !completionGuard?.pruneOnly && 'output' in result && Array.isArray(result.output);
          const unchanged = [storedStepIs(stepId, context[stepId], { whole })];
          if (previousStepId !== undefined) unchanged.push(storedStepIs(previousStepId, context[previousStepId]));
          const filter = { ...run, $expr: { $and: unchanged } };
          // A prune only marks the step: state and request context stay as stored.
          const updated = completionGuard?.pruneOnly
            ? await update(filter, { [stepId]: continuedResult(context[stepId], result) }, {}, session)
            : await update(
                filter,
                {
                  ...retiredPreviousStep(context, stepId, startGuard),
                  [stepId]: mergeStepResult(context[stepId], result),
                  ...stateUpdate,
                },
                requestContext,
                session,
              );
          return updated?.snapshot.context;
        });
        if (written) return written;
        await new Promise(resolve => setTimeout(resolve, Math.random() * 10 * Math.min(attempt + 1, 10)));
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

  async #assertNotJournalRun(run: RunKey): Promise<void> {
    if ((await this.#hasJournal()) && (await this.#findRun(undefined, run))) {
      throw new Error(`updateWorkflowResults does not support storage v2 runs (run ${run.runId})`);
    }
  }

  async updateWorkflowState({
    workflowName,
    runId,
    opts,
    fence,
    storageVersion,
  }: {
    workflowName: string;
    runId: string;
    opts: UpdateWorkflowStateOptions;
    fence?: RunFence;
    storageVersion?: 1 | 2;
  }): Promise<WorkflowRunState | undefined> {
    const check = this.#runFenceCheck(fence, runId, 'updateWorkflowState');
    try {
      if (storageVersion !== 1 && (await this.#hasJournal())) {
        const patched = await this.#patchHeader(check, { workflowName, runId }, opts);
        if (patched) return (await this.#loadStoredRun({ workflowName, runId }))?.snapshot;
        if (patched === false) return undefined;
      }
      if (storageVersion === 2) return undefined;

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
          { returnDocument: 'after', ignoreUndefined: true, session },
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
        const update = () =>
          collection.updateOne(
            { ...run, ...guards },
            { $set: row, $setOnInsert: created },
            { upsert: !guarded, ignoreUndefined: true, session },
          );
        const { matchedCount, upsertedCount } = await update();
        if (matchedCount || upsertedCount) return true;
        if (requireStoredRun) return false;
        const isStored = () => collection.findOne(run, { projection: { _id: 1 }, readPreference: 'primary', session });
        // The run is stored: its guards refused the write, or another first write landed since.
        if (await isStored()) {
          if ((await update()).matchedCount) return true;
          if (await isStored()) return false;
        }
        await collection.insertOne({ ...row, ...created }, { ignoreUndefined: true, session });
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

  override async loadWorkflowRunStatus({
    workflowName,
    runId,
    storageVersion,
  }: {
    workflowName: string;
    runId: string;
    storageVersion?: 1 | 2;
  }): Promise<WorkflowRunStatus | null> {
    try {
      if (storageVersion !== 1 && (await this.#hasJournal())) {
        const { runs } = await this.#journal();
        const run = await runs.findOne(
          { _id: { workflowName, runId } },
          { projection: { status: 1 }, readPreference: 'primary' },
        );
        if (run) return run.status;
      }
      if (storageVersion === 2) return null;
      const collection = await this.getCollection(TABLE_WORKFLOW_SNAPSHOT);
      const stored = await collection.findOne(
        { workflow_name: workflowName, run_id: runId },
        { projection: { 'snapshot.status': 1 } },
      );
      return stored?.snapshot?.status ?? null;
    } catch (error) {
      throw this.#runError('LOAD_WORKFLOW_RUN_STATUS', workflowName, runId, error);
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
      if (storageVersion !== 1 && (await this.#hasJournal())) {
        const stored = await this.#loadStoredRun({ workflowName, runId });
        if (stored) return stored.snapshot;
      }
      if (storageVersion === 2) return null;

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
      const journal = (await this.#hasJournal()) ? await this.#journal() : undefined;
      const { 'snapshot.status': status, ...journalQuery } = query;
      if (status) journalQuery.status = status;
      if (options.threadId && journal) {
        journalQuery.threadId = options.threadId;
        Object.assign(query, snapshotThreadIs(options.threadId));
      }

      let total = 0;
      let offset = 0;
      // MongoDB's limit(0) means no limit
      let limit = 0;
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
        if (journal) total += await journal.runs.countDocuments(journalQuery);
        const normalizedPerPage = normalizePerPage(options.perPage, Number.MAX_SAFE_INTEGER);

        // Handle perPage = 0 edge case (MongoDB limit(0) disables limit)
        if (normalizedPerPage === 0) {
          return { runs: [], total };
        }

        offset = options.page * normalizedPerPage;
        // Cap to MongoDB's 32-bit signed integer max to prevent overflow
        limit = Math.min(normalizedPerPage, 2147483647);
      }

      const projection = options.summary ? { projection: SUMMARY_PROJECTION } : undefined;
      const newestFirst = { createdAt: -1 } as const;
      if (!journal) {
        const rows = await collection.find(query, projection).sort(newestFirst).skip(offset).limit(limit).toArray();
        const runs = rows.map(row => this.parseWorkflowRun(row, { summary: options.summary }));
        return { runs, total: total || runs.length };
      }

      // The page over both versions comes from their ids and dates, then its runs are read in full.
      const end = limit && Math.min(offset + limit, 2147483647);
      const dates = { projection: { createdAt: 1 } };
      const v1Rows = await collection.find(query, dates).sort(newestFirst).limit(end).toArray();
      const v2Rows = await journal.runs.find(journalQuery, dates).sort(newestFirst).limit(end).toArray();
      const page = [
        ...v1Rows.map(({ _id, createdAt }) => ({ v1: String(_id), v2: undefined, createdAt })),
        ...v2Rows.map(({ _id, createdAt }) => ({ v1: undefined, v2: _id, createdAt })),
      ]
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(offset, end || undefined);

      const inPage = new Set(page.map(({ v1 }) => v1));
      const v1Ids = v1Rows.flatMap(({ _id }) => (inPage.has(String(_id)) ? [_id] : []));
      const snapshots = new Map<string, WorkflowRun>();
      for (const row of v1Ids.length ? await collection.find({ _id: { $in: v1Ids } }, projection).toArray() : []) {
        snapshots.set(String(row._id), this.parseWorkflowRun(row, { summary: options.summary }));
      }
      const found = await Promise.all(
        page.map(({ v1, v2 }) => (v2 ? this.#readJournalRun(v2, options.summary) : snapshots.get(v1!))),
      );
      const runs = found.filter(run => run != null);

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

  /** A storage v2 run as listed, or null when it was deleted since. */
  async #readJournalRun(key: RunKey, summary?: boolean): Promise<WorkflowRun | null> {
    const run = summary ? await this.#findRun(undefined, key) : undefined;
    const stored = run
      ? { run, snapshot: summarySnapshot(JSON.parse(run.header)) }
      : !summary && (await this.#loadStoredRun(key));
    if (!stored) return null;
    const { workflow_name, run_id, resourceId, createdAt, updatedAt } = stored.run;
    return {
      workflowName: workflow_name,
      runId: run_id,
      snapshot: stored.snapshot,
      createdAt,
      updatedAt,
      ...(resourceId != null && { resourceId }),
      storageVersion: 2,
    };
  }

  async getWorkflowRunById(args: {
    runId: string;
    workflowName?: string;
    storageVersion?: 1 | 2;
  }): Promise<WorkflowRun | null> {
    try {
      const query: any = {};
      if (args.runId) {
        query['run_id'] = args.runId;
      }
      if (args.workflowName) {
        query['workflow_name'] = args.workflowName;
      }

      const newestFirst = { createdAt: -1 } as const;
      const collection = await this.getCollection(TABLE_WORKFLOW_SNAPSHOT);
      const result = args.storageVersion === 2 ? null : await collection.findOne(query, { sort: newestFirst });
      if (args.storageVersion !== 1 && (await this.#hasJournal())) {
        const { runs } = await this.#journal();
        const run = await runs.findOne(query, { projection: { createdAt: 1 }, sort: newestFirst });
        if (run && !(result && result.createdAt > run.createdAt)) return await this.#readJournalRun(run._id);
      }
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
    storageVersion,
    fence,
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
    const check = this.#runFenceCheck(fence, runId, 'deleteWorkflowRunById');
    try {
      const collection = await this.getCollection(TABLE_WORKFLOW_SNAPSHOT);
      const guards = snapshotGuards({ expectedStatus, expectedGuardedOnlySnapshotId });
      const snapshot = { workflow_name: workflowName, run_id: runId };
      if (storageVersion === 1 || !(await this.#hasJournal())) {
        if (storageVersion === 2) return;
        await withRunFence(this.#connector, check, session =>
          collection.deleteOne({ ...snapshot, ...guards }, { session }),
        );
        return;
      }

      await this.#journalWrite(check, async session => {
        const run = await this.#lockRun(session, { workflowName, runId });
        const { guardedOnlySnapshotId }: Partial<WorkflowRunHeader> = run ? JSON.parse(run.header) : {};
        const isExpected =
          matchesExpectedWorkflowStatus(run?.status, expectedStatus) &&
          (expectedGuardedOnlySnapshotId === undefined || guardedOnlySnapshotId === expectedGuardedOnlySnapshotId);
        if (run && !isExpected) return;
        if (storageVersion === undefined) {
          const { deletedCount } = await collection.deleteOne({ ...snapshot, ...guards }, { session });
          // Neither version goes while the snapshot is stored and its guards refuse.
          if (!deletedCount && (await collection.findOne(snapshot, { projection: { _id: 1 }, session }))) return;
        }
        if (run) await this.#deleteRun(session, run);
      });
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
