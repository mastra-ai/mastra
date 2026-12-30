import { ErrorDomain, ErrorCategory, MastraError } from '@mastra/core/error';
import {
  createEmptyWorkflowSnapshot,
  createStorageErrorId,
  mergeWorkflowStepResult,
  isRunFenceConflictError,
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
} from '@mastra/core/storage';
import type { StepResult, WorkflowRunState } from '@mastra/core/workflows';
import type { Collection, Document, Filter } from 'mongodb';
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
  live: { $gt: ['$leaseExpiresAt', '$$NOW'] },
};
/** Run ids per query in `getRunOwnerships`, keeping each query document small. */
const RUN_OWNERSHIP_BATCH_SIZE = 1_000;
const NOT_LIVE: Filter<RunClaimDocument> = {
  $or: [{ leaseExpiresAt: null }, { $expr: { $lte: ['$leaseExpiresAt', '$$NOW'] } }],
};

type IndexKeys = MongoDBIndexConfig['keys'];
type IndexDefinition = Pick<MongoDBIndexConfig, 'keys' | 'options'> & { collection?: string };
/** An index as the server reports it, which is all we compare against. */
type CatalogIndex = { name?: string; key?: Record<string, unknown>; unique?: boolean };

/** Directions the driver accepts and the catalog can spell out. */
const INDEX_DIRECTION_ALIASES: Record<string, string> = {
  '1': '1',
  asc: '1',
  ascending: '1',
  '-1': '-1',
  desc: '-1',
  descending: '-1',
};

function normalizeIndexDirection(direction: unknown): string {
  const raw = typeof direction === 'string' ? direction : String(direction);
  return INDEX_DIRECTION_ALIASES[raw.toLowerCase()] ?? raw;
}

/**
 * The ordered `field:direction` pairs of an index key spec. Nested key objects are flattened to
 * dotted paths so a catalog key reported as `{ snapshot: { status: 1 } }` compares equal to the
 * configured `{ 'snapshot.status': 1 }`. Order is kept because MongoDB treats `{ a: 1, b: -1 }`
 * and `{ b: -1, a: 1 }` as different indexes.
 */
function indexKeyPairs(keys: IndexKeys, prefix = ''): Array<[string, string]> {
  if (typeof keys === 'string') {
    return [[`${prefix}${keys}`, '1']];
  }
  if (Array.isArray(keys)) {
    return keys.map(entry =>
      Array.isArray(entry)
        ? ([`${prefix}${String(entry[0])}`, normalizeIndexDirection(entry[1])] as [string, string])
        : ([`${prefix}${String(entry)}`, '1'] as [string, string]),
    );
  }
  if (!keys || typeof keys !== 'object') {
    return [];
  }
  return Object.entries(keys as Record<string, unknown>).flatMap(([field, value]) =>
    value && typeof value === 'object'
      ? indexKeyPairs(value as IndexKeys, `${prefix}${field}.`)
      : [[`${prefix}${field}`, normalizeIndexDirection(value)] as [string, string]],
  );
}

/** Ordered signature telling whether two definitions describe the same keys. */
function indexKeySignature(keys: IndexKeys): string {
  return indexKeyPairs(keys)
    .map(([field, direction]) => `${field}:${direction}`)
    .join(',');
}

/** Signature of a catalog index, for comparing it against a configured definition. */
function catalogSignature(index: CatalogIndex): string {
  return index.key ? indexKeySignature(index.key as IndexKeys) : '';
}

/** MongoDB names an index by joining its `field_direction` pairs, e.g. `resourceId_1_createdAt_-1`. */
function generatedIndexName(keys: IndexKeys): string {
  return indexKeyPairs(keys)
    .map(([field, direction]) => `${field}_${direction}`)
    .join('_');
}

/** The name a definition ends up with: the configured one, or the generated one. */
function indexNameOf(definition: IndexDefinition): string {
  return definition.options?.name ?? generatedIndexName(definition.keys);
}

/** Readable key list for error messages, e.g. `{ resourceId: 1 }, { createdAt: -1 }`. */
function describeIndexKeys(keys: IndexKeys): string {
  return indexKeyPairs(keys)
    .map(([field, direction]) => `{ ${field}: ${direction} }`)
    .join(', ');
}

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
    live: Boolean(doc.live),
  };
}

/** How many times `updateWorkflowResults` reads and merges again after another write won. */
const UPDATE_RESULTS_MAX_ATTEMPTS = 100;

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
    // An unusable index configuration has to fail before any index is created, not halfway through.
    this.#validateConfiguredIndexes();
    await this.createDefaultIndexes();
    await this.createCustomIndexes();
  }

  #runFenceCheck(fence: RunFence | undefined, runId: string, operation: string): RunFenceCheck | undefined {
    const resolved = resolveRunFence(this, fence, runId);
    return resolved && { claims: TABLE_WORKFLOW_RUN_OWNERS, fence: resolved, operation };
  }

  async #readRunOwner(runId: string): Promise<RunOwnershipRecord | null> {
    const owners = await getRunClaims(this.#connector, TABLE_WORKFLOW_RUN_OWNERS);
    const doc = await owners.findOne({ _id: runId }, { projection: RUN_OWNER_PROJECTION });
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
        const docs = await owners.find({ _id: { $in: chunk } }, { projection: RUN_OWNER_PROJECTION }).toArray();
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
   *
   * `listWorkflowRuns()` filters on `resourceId` and/or `snapshot.status` and always sorts by
   * `createdAt: -1`. Each filter therefore gets an index whose second key supplies that sort, so
   * the server can walk the index in order instead of sorting the matches in memory. The
   * single-field `resourceId_1` / `snapshot.status_1` indexes these replace are still present on
   * databases created before this change; they are left in place rather than dropped.
   *
   * A configured index that claims a definition by the same keys or the same name takes precedence:
   * the default is skipped so the configured keys, name, uniqueness and options are what the
   * catalog ends up with. See `#claimedDefaultSignatures()`.
   */
  getDefaultIndexDefinitions(): MongoDBIndexConfig[] {
    return [
      { collection: TABLE_WORKFLOW_SNAPSHOT, keys: { workflow_name: 1, run_id: 1 }, options: { unique: true } },
      { collection: TABLE_WORKFLOW_SNAPSHOT, keys: { run_id: 1 } },
      { collection: TABLE_WORKFLOW_SNAPSHOT, keys: { workflow_name: 1 } },
      { collection: TABLE_WORKFLOW_SNAPSHOT, keys: { resourceId: 1, createdAt: -1 } },
      { collection: TABLE_WORKFLOW_SNAPSHOT, keys: { createdAt: -1 } },
      { collection: TABLE_WORKFLOW_SNAPSHOT, keys: { 'snapshot.status': 1, createdAt: -1 } },
    ];
  }

  /**
   * Creates default indexes for optimal query performance.
   *
   * Definitions a configured index claims are skipped: creating the default first would take the
   * index name and leave the configured uniqueness and options unapplied, because both definitions
   * would resolve to the same catalog entry.
   */
  async createDefaultIndexes(): Promise<void> {
    if (this.#skipDefaultIndexes) {
      return;
    }

    const claimed = this.#claimedDefaultSignatures();
    for (const indexDef of this.getDefaultIndexDefinitions()) {
      if (claimed.has(this.#definitionSignature(indexDef))) {
        continue;
      }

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
   *
   * A configured index is reconciled against the catalog rather than created blindly, because an
   * index that already exists under the same name or on the same keys is what the driver would
   * report as success. Missing ones are created with the configured keys, name and options;
   * configured uniqueness that the catalog cannot satisfy fails loudly instead of being dropped to
   * a warning, since uniqueness is an integrity constraint and not only an optimization.
   */
  async createCustomIndexes(): Promise<void> {
    if (!this.#indexes || this.#indexes.length === 0) {
      return;
    }

    this.#validateConfiguredIndexes();

    for (const indexDef of this.#indexes) {
      const collection = await this.getCollection(indexDef.collection);
      const name = indexNameOf(indexDef);
      const signature = indexKeySignature(indexDef.keys);
      const existing = (await this.#listIndexes(collection)).find(
        index => index.name === name || (signature.length > 0 && catalogSignature(index) === signature),
      );

      if (existing) {
        this.#assertCollisionIsCompatible(indexDef, existing, indexDef.collection);
        continue;
      }

      try {
        await collection.createIndex(indexDef.keys, indexDef.options);
      } catch (error) {
        if (indexDef.options?.unique) {
          // The configured uniqueness could not be applied: never continue with only a log line.
          throw this.#indexMigrationError({
            collection: indexDef.collection,
            requested: `unique index "${name}" on ${describeIndexKeys(indexDef.keys)}`,
            actual: `index creation failed with ${error instanceof Error ? error.message : String(error)}`,
            cause: error,
          });
        }
        // Log but continue - indexes are performance optimizations
        this.logger?.warn?.(`Failed to create custom index on ${indexDef.collection}:`, error);
      }
    }

    // The driver also reports success when a matching index already existed, so read the catalog
    // back and confirm every configured unique definition is really unique in the end.
    for (const collectionName of new Set(this.#indexes.map(index => index.collection))) {
      await this.#assertConfiguredUniqueIndexes(collectionName);
    }
  }

  #definitionSignature(definition: IndexDefinition): string {
    return `${definition.collection ?? ''}|${indexKeySignature(definition.keys)}`;
  }

  /** Default definitions a configured index claims, by the same keys or the same effective name. */
  #claimedDefaultSignatures(): Set<string> {
    const claimed = new Set<string>();
    if (this.#skipDefaultIndexes) {
      return claimed;
    }

    for (const definition of this.getDefaultIndexDefinitions()) {
      const configured = (this.#indexes ?? []).some(
        index =>
          index.collection === definition.collection &&
          (indexKeySignature(index.keys) === indexKeySignature(definition.keys) ||
            indexNameOf(index) === indexNameOf(definition)),
      );
      if (configured) {
        claimed.add(this.#definitionSignature(definition));
      }
    }
    return claimed;
  }

  async #listIndexes(collection: Collection<Document>): Promise<CatalogIndex[]> {
    try {
      return (await collection.listIndexes().toArray()) as CatalogIndex[];
    } catch (error) {
      // The collection has not been created yet, so there is nothing to reconcile against.
      if ((error as { code?: number } | null)?.code === 26) {
        return [];
      }
      throw error;
    }
  }

  /**
   * Two definitions that end up with the same name on different keys cannot both exist, and which
   * one the catalog keeps would come down to creation order. Fail before any DDL instead.
   */
  #validateConfiguredIndexes(): void {
    const definitions: IndexDefinition[] = [
      ...(this.#skipDefaultIndexes ? [] : this.getDefaultIndexDefinitions()),
      ...(this.#indexes ?? []),
    ];
    const seen = new Map<string, { signature: string; keys: string }>();

    for (const definition of definitions) {
      if (!definition.collection) continue;
      const name = indexNameOf(definition);
      const lookup = `${definition.collection}|${name}`;
      const signature = indexKeySignature(definition.keys);
      const previous = seen.get(lookup);

      if (previous && previous.signature !== signature) {
        throw new MastraError({
          id: createStorageErrorId('MONGODB', 'CONFIGURE_INDEXES', 'AMBIGUOUS_KEYS'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.USER,
          details: { collection: definition.collection, index: name },
          text:
            `Ambiguous index configuration: ${definition.collection} would have two indexes named ` +
            `"${name}", one on ${previous.keys} and one on ${describeIndexKeys(definition.keys)}. ` +
            `Give the configured index a distinct "options.name" so both definitions can exist.`,
        });
      }

      seen.set(lookup, { signature, keys: describeIndexKeys(definition.keys) });
    }
  }

  /**
   * Decides what to do about an existing index the configuration collides with: the configured
   * definition is applied where it can be, and reported where it cannot. Nothing here drops an
   * index or touches a document.
   */
  #assertCollisionIsCompatible(definition: MongoDBIndexConfig, existing: CatalogIndex, collectionName: string): void {
    const name = indexNameOf(definition);
    const signature = indexKeySignature(definition.keys);
    const existingSignature = catalogSignature(existing);

    if (existing.name === name && existingSignature !== signature) {
      throw this.#indexMigrationError({
        collection: collectionName,
        requested: `index "${name}" on ${describeIndexKeys(definition.keys)}`,
        actual: `an existing index on ${existingSignature || 'unknown keys'}`,
      });
    }

    if (definition.options?.unique && existing.unique !== true) {
      throw this.#indexMigrationError({
        collection: collectionName,
        requested: `unique index "${name}" on ${describeIndexKeys(definition.keys)}`,
        actual: `an existing index${existing.name ? ` "${existing.name}"` : ''} on the same keys that is not unique`,
      });
    }

    // An existing unique index is left as it is even when the configuration no longer asks for
    // uniqueness: initialization does not drop constraints on its own.
  }

  /** Confirms each configured unique index is present and unique in the final catalog. */
  async #assertConfiguredUniqueIndexes(collectionName: string): Promise<void> {
    const configured = (this.#indexes ?? []).filter(
      index => index.collection === collectionName && index.options?.unique === true,
    );
    if (configured.length === 0) {
      return;
    }

    const catalog = await this.#listIndexes(await this.getCollection(collectionName));
    for (const definition of configured) {
      const name = indexNameOf(definition);
      const signature = indexKeySignature(definition.keys);
      const satisfied = catalog.some(
        index => index.unique === true && (index.name === name || catalogSignature(index) === signature),
      );

      if (!satisfied) {
        throw this.#indexMigrationError({
          collection: collectionName,
          requested: `unique index "${name}" on ${describeIndexKeys(definition.keys)}`,
          actual: 'initialization ending without a unique index on those keys in the catalog',
        });
      }
    }
  }

  /** Failure for a configured index the database cannot satisfy: what is wrong and what to do. */
  #indexMigrationError(input: { collection: string; requested: string; actual: string; cause?: unknown }): MastraError {
    const text =
      `MIGRATION REQUIRED: ${input.collection} needs the configured ${input.requested}, but it is ` +
      `blocked by ${input.actual}. Mastra does not drop indexes or delete documents automatically. ` +
      `Look for duplicate keys in a maintenance window, drop the conflicting index with ` +
      `db.${input.collection}.dropIndex("<name>"), then initialize the storage again.`;

    return new MastraError(
      {
        id: createStorageErrorId('MONGODB', 'CONFIGURE_INDEXES', 'MIGRATION_REQUIRED'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.USER,
        details: { collection: input.collection, requested: input.requested },
        text,
      },
      input.cause,
    );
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
    try {
      const collection = await this.getCollection(TABLE_WORKFLOW_SNAPSHOT);
      // Concurrent foreach items each write the whole output array with only their own item set,
      // so the stored step result is merged with core's merge and written only if the snapshot has
      // not changed since it was read; otherwise read and merge again. `$literal` keeps strings
      // that start with `$` in the stored snapshot from being read as field paths.
      for (let attempt = 0; ; attempt++) {
        const doc = await collection.findOne(
          { workflow_name: workflowName, run_id: runId },
          { projection: { snapshot: 1 } },
        );
        const stored = doc?.snapshot ?? null;
        const snapshot: WorkflowRunState =
          stored === null
            ? ({ ...createEmptyWorkflowSnapshot(runId), requestContext: {} } as WorkflowRunState)
            : typeof stored === 'string'
              ? JSON.parse(stored)
              : structuredClone(stored);
        snapshot.context ??= {};
        const context = mergeWorkflowStepResult({ snapshot, stepId, result, requestContext, state });
        const now = new Date();

        try {
          const written = await withRunFence(this.#connector, check, session =>
            doc
              ? collection.updateOne(
                  {
                    workflow_name: workflowName,
                    run_id: runId,
                    $expr: { $eq: [{ $ifNull: ['$snapshot', null] }, { $literal: stored }] },
                  },
                  { $set: { snapshot, updatedAt: now } },
                  { session },
                )
              : // A run that is missing is created, as before, unless another write created it first.
                collection.updateOne(
                  { workflow_name: workflowName, run_id: runId },
                  {
                    $setOnInsert: {
                      workflow_name: workflowName,
                      run_id: runId,
                      snapshot,
                      createdAt: now,
                      updatedAt: now,
                    },
                  },
                  { upsert: true, session },
                ),
          );
          if (doc ? written.matchedCount === 1 : written.upsertedCount === 1) return context;
        } catch (error) {
          if (!isDuplicateKeyError(error)) throw error;
        }
        if (attempt >= UPDATE_RESULTS_MAX_ATTEMPTS) {
          throw new Error(`updateWorkflowResults kept conflicting with other writes to run ${runId}`);
        }
        await new Promise(resolve => setTimeout(resolve, Math.random() * 10 * Math.min(attempt + 1, 10)));
      }
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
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
                  $mergeObjects: ['$snapshot', state],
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
  }: {
    workflowName: string;
    runId: string;
    resourceId?: string;
    snapshot: WorkflowRunState;
    createdAt?: Date;
    updatedAt?: Date;
    fence?: RunFence;
  }): Promise<void> {
    const check = this.#runFenceCheck(fence, runId, 'persistWorkflowSnapshot');
    try {
      const now = new Date();
      const collection = await this.getCollection(TABLE_WORKFLOW_SNAPSHOT);
      await withRunFence(this.#connector, check, session =>
        collection.updateOne(
          { workflow_name: workflowName, run_id: runId },
          {
            $set: {
              workflow_name: workflowName,
              run_id: runId,
              resourceId,
              snapshot,
              updatedAt: updatedAt ?? now,
            },
            $setOnInsert: {
              createdAt: createdAt ?? now,
            },
          },
          { upsert: true, session },
        ),
      );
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
  }: {
    runId: string;
    workflowName: string;
    fence?: RunFence;
  }): Promise<void> {
    const check = this.#runFenceCheck(fence, runId, 'deleteWorkflowRunById');
    try {
      const collection = await this.getCollection(TABLE_WORKFLOW_SNAPSHOT);
      await withRunFence(this.#connector, check, session =>
        collection.deleteOne({ workflow_name: workflowName, run_id: runId }, { session }),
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
