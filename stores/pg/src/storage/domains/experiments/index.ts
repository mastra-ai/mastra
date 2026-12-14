import { ErrorCategory, ErrorDomain, MastraError } from '@mastra/core/error';
import {
  createStorageErrorId,
  TABLE_DATASETS,
  TABLE_DATASET_ITEMS,
  TABLE_EXPERIMENTS,
  TABLE_EXPERIMENT_RESULTS,
  TABLE_SCHEMAS,
  EXPERIMENTS_SCHEMA,
  EXPERIMENT_RESULTS_SCHEMA,
  ExperimentsStorage,
  calculatePagination,
  normalizePerPage,
  resolveListOrderBy,
  safelyParseJSON,
  ensureDate,
} from '@mastra/core/storage';
import type {
  Experiment,
  ExperimentResult,
  ExperimentReviewCounts,
  ExperimentTenancyFilters,
  CreateExperimentInput,
  UpdateExperimentInput,
  AddExperimentResultInput,
  UpdateExperimentResultInput,
  UpsertExperimentResultInput,
  ListExperimentsInput,
  ListExperimentsOutput,
  ListExperimentResultsInput,
  ListExperimentResultsOutput,
  CreateIndexOptions,
  TABLE_NAMES,
  StorageColumn,
  PruneOptions,
  PruneResult,
  RetentionTablesDescriptor,
  TableRetentionPolicy,
} from '@mastra/core/storage';
import { schemaNamePrefix } from '../../../shared/schema-name';
import { runFlight } from '../../client';
import type { TxClient, TxOptions } from '../../client';
import { PgDB, resolvePgConfig, generateTableSQL } from '../../db';
import type { DbClient, PgDomainConfig } from '../../db';
import { toPgJson } from '../../db/sanitize-json';
import { cutoffFor, runBatchedDelete } from '../../retention';
import { getTableName, getSchemaName, tenancyWhere } from '../utils';

const DEFAULT_PRUNE_BATCH_SIZE = 1000;

/**
 * Column list for reading experiment rows. Each `timestamp` column comes back
 * twice: as itself, and as its `*Z` mirror derived in the query with
 * `AT TIME ZONE 'UTC'`. A plain `timestamp` otherwise round-trips through the
 * session timezone, and reading the stored `*Z` column instead would return the
 * insert time for rows written before the mirrors were filled in. Deriving it
 * here makes legacy rows read correctly with no backfill to run at startup.
 */
function selectWithMirrors(schema: Record<string, StorageColumn>): string {
  return Object.entries(schema)
    .flatMap(([name, definition]) =>
      definition.type === 'timestamp' ? [`"${name}"`, `"${name}" AT TIME ZONE 'UTC' AS "${name}Z"`] : [`"${name}"`],
    )
    .join(', ');
}

const EXPERIMENT_COLUMNS = selectWithMirrors(EXPERIMENTS_SCHEMA);
const EXPERIMENT_RESULT_COLUMNS = selectWithMirrors(EXPERIMENT_RESULTS_SCHEMA);

/**
 * For result writes. They wait for the dataset row lock and then read the item's purge marker,
 * which a purge may have committed during the wait; under a REPEATABLE READ session default the
 * snapshot would predate the wait and miss it. The first statement only takes that lock, so on a
 * pipelined connection `BEGIN` may travel with it.
 */
const RESULT_WRITE_TX: TxOptions = { isolationLevel: 'read committed', readOnlyUntilBegin: true };

/**
 * The `purged` CTE of a result write: the item's metadata when it was purged, read by the write
 * statement itself. It must stay in a statement after the dataset lock: a statement takes its
 * snapshot when it starts, so a purge check in the locking statement would not see a purge that
 * committed while that statement waited for the lock.
 */
function purgedItemCte(itemsTable: string, itemIdParam: string, datasetIdParam: string): string {
  return `WITH purged AS (
    SELECT "metadata" FROM ${itemsTable}
    WHERE "id" = ${itemIdParam} AND "datasetId" = ${datasetIdParam} AND "metadata"->>'__purged' = 'true'
    LIMIT 1
  )`;
}

/**
 * The `purged` CTE when the schema has no dataset tables, so no item can be purged. It still names
 * both parameters because Postgres can't infer the type of a parameter a statement never uses.
 */
function noPurgedItemCte(itemIdParam: string, datasetIdParam: string): string {
  return `WITH purged AS (
    SELECT NULL::jsonb AS "metadata" WHERE false AND ${itemIdParam}::text IS NULL AND ${datasetIdParam}::text IS NULL
  )`;
}

/** Whether a result write failed because the schema has no datasets or dataset items table. */
function isMissingDatasetTable(error: unknown): boolean {
  for (
    let e = error as { code?: unknown; message?: unknown; cause?: unknown } | undefined;
    e;
    e = e.cause as typeof e
  ) {
    if (
      e.code === '42P01' &&
      typeof e.message === 'string' &&
      (e.message.includes(`${TABLE_DATASETS}"`) || e.message.includes(`${TABLE_DATASET_ITEMS}"`))
    ) {
      return true;
    }
  }
  return false;
}

/** A payload column of a result write: the given value, or `scrubbed` when the item is purged. */
function unlessPurged(param: string, scrubbed = 'NULL'): string {
  return `CASE WHEN EXISTS (SELECT 1 FROM purged) THEN ${scrubbed} ELSE ${param}::jsonb END`;
}

/** The serialized payload values of a result write, before any purge scrubbing. */
function resultPayload(input: UpsertExperimentResultInput) {
  return {
    input: toPgJson(input.input) ?? null,
    output: input.output == null ? null : toPgJson(input.output),
    groundTruth: input.groundTruth == null ? null : toPgJson(input.groundTruth),
    metadata: toPgJson(input.metadata ?? null),
    error: input.error == null ? null : toPgJson(input.error),
    tags: input.tags == null ? null : toPgJson(input.tags),
    toolMockReport: input.toolMockReport == null ? null : toPgJson(input.toolMockReport),
  };
}

export class ExperimentsPG extends ExperimentsStorage {
  #db: PgDB;
  #schema: string;
  #skipDefaultIndexes?: boolean;
  #indexes?: CreateIndexOptions[];
  /**
   * Set while the schema has no dataset tables (an `ExperimentsPG` used without `DatasetsPG`). Result
   * writes then check for them first and, while they are missing, skip the dataset lock and purge
   * check: an item a result refers to existed before the result was written, so without dataset
   * tables there is no item to purge.
   */
  #datasetTablesMissing = false;

  static readonly MANAGED_TABLES = [TABLE_EXPERIMENTS, TABLE_EXPERIMENT_RESULTS] as const;

  /**
   * Experiments prune as whole units: an aged experiment and its result rows go
   * together, mirroring `deleteExperiment`. Anchored on `completedAt` rather
   * than its `completedAtZ` mirror: both are written together, but
   * `completedAt` is the column the retention index covers. `completedAt` is
   * written as a UTC ISO string and stays NULL while running, so
   * `completedAt < cutoff` is false for in-flight experiments.
   */
  static override readonly retentionTables: RetentionTablesDescriptor = {
    experiments: { table: TABLE_EXPERIMENTS, column: 'completedAt', indexed: true },
  };

  constructor(config: PgDomainConfig) {
    super();
    const { client, readClient, schemaName, skipDefaultIndexes, indexes } = resolvePgConfig(config);
    this.#db = new PgDB({ client, readClient, schemaName, skipDefaultIndexes });
    this.#schema = schemaName || 'public';
    this.#skipDefaultIndexes = skipDefaultIndexes;
    this.#indexes = indexes?.filter(idx => (ExperimentsPG.MANAGED_TABLES as readonly string[]).includes(idx.table));
  }

  static getExportDDL(schemaName?: string): string[] {
    const statements: string[] = [];
    for (const tableName of ExperimentsPG.MANAGED_TABLES) {
      statements.push(
        generateTableSQL({
          tableName,
          schema: TABLE_SCHEMAS[tableName],
          schemaName,
          includeAllConstraints: true,
        }),
      );
    }
    return statements;
  }

  async init(): Promise<void> {
    await this.#db.createTable({ tableName: TABLE_EXPERIMENTS, schema: EXPERIMENTS_SCHEMA });
    await this.#db.createTable({ tableName: TABLE_EXPERIMENT_RESULTS, schema: EXPERIMENT_RESULTS_SCHEMA });
    // Add columns introduced after initial schema for backwards compatibility
    await this.#db.alterTable({
      tableName: TABLE_EXPERIMENTS,
      schema: EXPERIMENTS_SCHEMA,
      ifNotExists: [
        'agentVersion',
        'organizationId',
        'projectId',
        'provenance',
        'runnerAttestation',
        'experimentSetId',
        'comparisonId',
        'variantId',
        'trialIndex',
        'scorerIds',
        'scorerVersions',
      ],
    });
    // Tables created before targetType/targetId became nullable keep NOT NULL,
    // which breaks caller-driven experiments.
    await this.#db.dropNotNull({ tableName: TABLE_EXPERIMENTS, columns: ['targetType', 'targetId'] });
    await this.#db.alterTable({
      tableName: TABLE_EXPERIMENT_RESULTS,
      schema: EXPERIMENT_RESULTS_SCHEMA,
      ifNotExists: [
        'status',
        'tags',
        'comment',
        'toolMockReport',
        'metadata',
        'organizationId',
        'projectId',
        'attempt',
      ],
    });
    await this.createDefaultIndexes();
    await this.createCustomIndexes();
  }

  /**
   * Lazily ensures a btree index exists on each configured policy's retention
   * anchor column so age-based `prune()` deletes stay fast on large tables.
   * Called from the prune path (not init) so only deployments that configure
   * retention pay the index's write/disk overhead. Best-effort: failures are
   * logged and pruning proceeds (correct, just slower).
   * Created even with `skipDefaultIndexes` — retention is an explicit opt-in,
   * so its supporting index is not part of the default index set.
   */
  private async ensureRetentionIndexes(policies: Record<string, TableRetentionPolicy>): Promise<void> {
    const prefix = this.#schema !== 'public' ? `${schemaNamePrefix(this.#schema)}_` : '';
    for (const [key, entry] of Object.entries(ExperimentsPG.retentionTables)) {
      if (!entry.indexed || !policies[key]) continue;
      try {
        await this.#db.ensureIndex({
          indexName: `${prefix}mastra_${key}_retention_idx`,
          tableName: entry.table as TABLE_NAMES,
          column: entry.column,
        });
      } catch (error) {
        this.logger?.warn?.(`Failed to create retention index for ${entry.table}:`, error);
      }
    }
  }

  /**
   * Delete experiments whose `completedAt` is older than the policy's `maxAge`.
   *
   * Each batch selects up to `batchSize` aged experiments and deletes their
   * `experiment_results` rows and the experiment rows in one transaction —
   * mirroring `deleteExperiment` — so hitting `maxBatches`/`maxRows` or the
   * abort signal between batches never leaves a run hollow (parent kept,
   * results gone). NULL `completedAt` (still running) is excluded by the
   * `< cutoff` predicate. Bounds count whole experiments, not rows.
   */
  async prune(policies: Record<string, TableRetentionPolicy>, options?: PruneOptions): Promise<PruneResult[]> {
    const policy = policies['experiments'];
    if (!policy || options?.signal?.aborted) {
      return policy
        ? [
            { domain: 'experiments', table: TABLE_EXPERIMENT_RESULTS, deleted: 0, done: false },
            { domain: 'experiments', table: TABLE_EXPERIMENTS, deleted: 0, done: false },
          ]
        : [];
    }

    await this.ensureRetentionIndexes(policies);

    // `completedAt` is a naive TIMESTAMP holding UTC ISO strings, so bind the
    // cutoff as a UTC ISO string too — a Date would be serialized with the
    // session's local offset and compared against the wrong wall time.
    const rawCutoff = cutoffFor(policy, 'timestamp');
    const cutoff = rawCutoff instanceof Date ? rawCutoff.toISOString() : rawCutoff;
    const batchSize = policy.batchSize ?? DEFAULT_PRUNE_BATCH_SIZE;

    let childDeleted = 0;
    const parent = await runBatchedDelete({
      deleteBatch: async limit => {
        const { parents, children } = await this.#db.pruneUnitsBatch({
          parentTable: TABLE_EXPERIMENTS,
          parentKey: 'id',
          parentColumn: 'completedAt',
          childTable: TABLE_EXPERIMENT_RESULTS,
          childForeignKey: 'experimentId',
          cutoff,
          limit,
        });
        childDeleted += children;
        return parents;
      },
      batchSize,
      options,
    });

    return [
      { domain: 'experiments', table: TABLE_EXPERIMENT_RESULTS, deleted: childDeleted, done: parent.done },
      { domain: 'experiments', table: TABLE_EXPERIMENTS, deleted: parent.deleted, done: parent.done },
    ];
  }

  getDefaultIndexDefinitions(): CreateIndexOptions[] {
    return [
      { name: 'idx_experiments_datasetid', table: TABLE_EXPERIMENTS, columns: ['datasetId'] },
      {
        name: 'idx_experiments_grouping',
        table: TABLE_EXPERIMENTS,
        columns: ['experimentSetId', 'comparisonId', 'variantId', 'trialIndex'],
      },
      { name: 'idx_experiment_results_experimentid', table: TABLE_EXPERIMENT_RESULTS, columns: ['experimentId'] },
      // The natural key includes `attempt` so external runners can record
      // repeated trials as separate rows (retry convergence happens per attempt).
      {
        name: 'idx_experiment_results_exp_item_attempt',
        table: TABLE_EXPERIMENT_RESULTS,
        columns: ['experimentId', 'itemId', 'attempt'],
        unique: true,
      },
      // Tenancy: leading-tenant indexes for multi-tenant scans (parity with datasets domain).
      {
        name: 'idx_experiments_org_project',
        table: TABLE_EXPERIMENTS,
        columns: ['organizationId', 'projectId'],
      },
      {
        name: 'idx_experiment_results_org_project',
        table: TABLE_EXPERIMENT_RESULTS,
        columns: ['organizationId', 'projectId'],
      },
      // Tags JSONB GIN index — backs the `"tags" @> ...::jsonb` containment filter.
      {
        name: 'idx_experiment_results_tags_gin',
        table: TABLE_EXPERIMENT_RESULTS,
        columns: ['tags'],
        method: 'gin',
      },
    ];
  }

  async createDefaultIndexes(): Promise<void> {
    if (this.#skipDefaultIndexes) return;
    // Legacy unique index without `attempt` — superseded by idx_experiment_results_exp_item_attempt.
    // dropIndex is snapshot-aware, so converged inits stay DDL- and probe-free.
    try {
      await this.#db.dropIndex('idx_experiment_results_exp_item');
    } catch (error) {
      this.logger?.warn?.('Failed to drop legacy index idx_experiment_results_exp_item:', error);
    }
    for (const indexDef of this.getDefaultIndexDefinitions()) {
      try {
        await this.#db.createIndex(indexDef);
      } catch (error) {
        this.logger?.warn?.(`Failed to create default index ${indexDef.name}:`, error);
      }
    }
  }

  async createCustomIndexes(): Promise<void> {
    if (!this.#indexes || this.#indexes.length === 0) return;
    for (const indexDef of this.#indexes) {
      try {
        await this.#db.createIndex(indexDef);
      } catch (error) {
        this.logger?.warn?.(`Failed to create custom index ${indexDef.name}:`, error);
      }
    }
  }

  // --- Row transformers ---

  private transformExperimentRow(row: Record<string, any>): Experiment {
    return {
      id: row.id as string,
      name: (row.name as string) ?? undefined,
      description: (row.description as string) ?? undefined,
      metadata: row.metadata ? safelyParseJSON(row.metadata) : undefined,
      provenance: row.provenance ? safelyParseJSON(row.provenance) : null,
      runnerAttestation: row.runnerAttestation ? safelyParseJSON(row.runnerAttestation) : null,
      experimentSetId: (row.experimentSetId as string | null) ?? null,
      comparisonId: (row.comparisonId as string | null) ?? null,
      variantId: (row.variantId as string | null) ?? null,
      trialIndex: row.trialIndex != null ? (row.trialIndex as number) : null,
      datasetId: (row.datasetId as string | null) ?? null,
      datasetVersion: row.datasetVersion != null ? (row.datasetVersion as number) : null,
      agentVersion: (row.agentVersion as string | null) ?? null,
      organizationId: (row.organizationId as string | null) ?? null,
      projectId: (row.projectId as string | null) ?? null,
      targetType: (row.targetType as Experiment['targetType']) ?? null,
      targetId: (row.targetId as string | null) ?? null,
      scorerIds: row.scorerIds ? safelyParseJSON(row.scorerIds) : null,
      scorerVersions: row.scorerVersions ? safelyParseJSON(row.scorerVersions) : null,
      status: row.status as Experiment['status'],
      totalItems: row.totalItems as number,
      succeededCount: row.succeededCount as number,
      failedCount: row.failedCount as number,
      skippedCount: (row.skippedCount as number) ?? 0,
      startedAt: row.startedAt ? ensureDate(row.startedAtZ || row.startedAt)! : null,
      completedAt: row.completedAt ? ensureDate(row.completedAtZ || row.completedAt)! : null,
      createdAt: ensureDate(row.createdAtZ || row.createdAt)!,
      updatedAt: ensureDate(row.updatedAtZ || row.updatedAt)!,
    };
  }

  private transformExperimentResultRow(row: Record<string, any>): ExperimentResult {
    return {
      id: row.id as string,
      experimentId: row.experimentId as string,
      itemId: row.itemId as string,
      itemDatasetVersion: row.itemDatasetVersion != null ? (row.itemDatasetVersion as number) : null,
      organizationId: (row.organizationId as string | null) ?? null,
      projectId: (row.projectId as string | null) ?? null,
      input: row.input === null ? null : safelyParseJSON(row.input),
      output: row.output ? safelyParseJSON(row.output) : null,
      groundTruth: row.groundTruth ? safelyParseJSON(row.groundTruth) : null,
      metadata: row.metadata ? safelyParseJSON(row.metadata) : null,
      error: row.error ? safelyParseJSON(row.error) : null,
      startedAt: ensureDate(row.startedAtZ || row.startedAt)!,
      completedAt: ensureDate(row.completedAtZ || row.completedAt)!,
      retryCount: row.retryCount as number,
      attempt: row.attempt != null ? (row.attempt as number) : 0,
      traceId: (row.traceId as string | null) ?? null,
      status: (row.status as ExperimentResult['status']) ?? null,
      tags: row.tags ? safelyParseJSON(row.tags) : null,
      comment: (row.comment as string | null) ?? null,
      toolMockReport: row.toolMockReport ? safelyParseJSON(row.toolMockReport) : null,
      createdAt: ensureDate(row.createdAtZ || row.createdAt)!,
    };
  }

  // --- Experiment CRUD ---

  async createExperiment(input: CreateExperimentInput): Promise<Experiment> {
    try {
      const id = input.id ?? crypto.randomUUID();
      const now = new Date();
      const nowIso = now.toISOString();

      await this.#db.insert({
        tableName: TABLE_EXPERIMENTS,
        record: {
          id,
          name: input.name ?? null,
          description: input.description ?? null,
          metadata: input.metadata ?? null,
          provenance: input.provenance ?? null,
          runnerAttestation: input.runnerAttestation ?? null,
          experimentSetId: input.experimentSetId ?? null,
          comparisonId: input.comparisonId ?? null,
          variantId: input.variantId ?? null,
          trialIndex: input.trialIndex ?? null,
          datasetId: input.datasetId ?? null,
          datasetVersion: input.datasetVersion ?? null,
          agentVersion: input.agentVersion ?? null,
          organizationId: input.organizationId ?? null,
          projectId: input.projectId ?? null,
          targetType: input.targetType ?? null,
          targetId: input.targetId ?? null,
          scorerIds: input.scorerIds ?? null,
          scorerVersions: input.scorerVersions ?? null,
          status: 'pending',
          totalItems: input.totalItems,
          succeededCount: 0,
          failedCount: 0,
          skippedCount: 0,
          startedAt: null,
          completedAt: null,
          createdAt: nowIso,
          updatedAt: nowIso,
          startedAtZ: null,
          completedAtZ: null,
          createdAtZ: nowIso,
          updatedAtZ: nowIso,
        },
      });

      return {
        id,
        name: input.name,
        description: input.description,
        metadata: input.metadata,
        provenance: input.provenance ?? null,
        runnerAttestation: input.runnerAttestation ?? null,
        experimentSetId: input.experimentSetId ?? null,
        comparisonId: input.comparisonId ?? null,
        variantId: input.variantId ?? null,
        trialIndex: input.trialIndex ?? null,
        datasetId: input.datasetId ?? null,
        datasetVersion: input.datasetVersion ?? null,
        agentVersion: input.agentVersion ?? null,
        organizationId: input.organizationId ?? null,
        projectId: input.projectId ?? null,
        targetType: input.targetType ?? null,
        targetId: input.targetId ?? null,
        scorerIds: input.scorerIds ?? null,
        scorerVersions: input.scorerVersions ?? null,
        status: 'pending',
        totalItems: input.totalItems,
        succeededCount: 0,
        failedCount: 0,
        skippedCount: 0,
        startedAt: null,
        completedAt: null,
        createdAt: now,
        updatedAt: now,
      };
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'CREATE_EXPERIMENT', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
        },
        error,
      );
    }
  }

  async updateExperiment(input: UpdateExperimentInput): Promise<Experiment> {
    try {
      const tableName = getTableName({ indexName: TABLE_EXPERIMENTS, schemaName: getSchemaName(this.#schema) });
      const now = new Date().toISOString();
      const setClauses: string[] = ['"updatedAt" = $1', '"updatedAtZ" = $2'];
      const values: any[] = [now, now];
      let paramIndex = 3;

      if (input.name !== undefined) {
        setClauses.push(`"name" = $${paramIndex++}`);
        values.push(input.name);
      }
      if (input.description !== undefined) {
        setClauses.push(`"description" = $${paramIndex++}`);
        values.push(input.description);
      }
      if (input.metadata !== undefined) {
        setClauses.push(`"metadata" = $${paramIndex++}`);
        values.push(toPgJson(input.metadata));
      }
      if (input.status !== undefined) {
        setClauses.push(`"status" = $${paramIndex++}`);
        values.push(input.status);
      }
      if (input.succeededCount !== undefined) {
        setClauses.push(`"succeededCount" = $${paramIndex++}`);
        values.push(input.succeededCount);
      }
      if (input.failedCount !== undefined) {
        setClauses.push(`"failedCount" = $${paramIndex++}`);
        values.push(input.failedCount);
      }
      if (input.totalItems !== undefined) {
        setClauses.push(`"totalItems" = $${paramIndex++}`);
        values.push(input.totalItems);
      }
      if (input.skippedCount !== undefined) {
        setClauses.push(`"skippedCount" = $${paramIndex++}`);
        values.push(input.skippedCount);
      }
      if (input.startedAt !== undefined) {
        const iso = input.startedAt?.toISOString() ?? null;
        setClauses.push(`"startedAt" = $${paramIndex++}`, `"startedAtZ" = $${paramIndex++}`);
        values.push(iso, iso);
      }
      if (input.completedAt !== undefined) {
        const iso = input.completedAt?.toISOString() ?? null;
        setClauses.push(`"completedAt" = $${paramIndex++}`, `"completedAtZ" = $${paramIndex++}`);
        values.push(iso, iso);
      }

      values.push(input.id);
      // Writer client, so the returned row is never a lagging replica's.
      const updated = await this.#db.client.oneOrNone(
        `UPDATE ${tableName} SET ${setClauses.join(', ')} WHERE "id" = $${paramIndex} RETURNING ${EXPERIMENT_COLUMNS}`,
        values,
      );
      if (!updated) {
        throw new MastraError({
          id: createStorageErrorId('PG', 'UPDATE_EXPERIMENT', 'NOT_FOUND'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.USER,
          details: { experimentId: input.id },
        });
      }
      return this.transformExperimentRow(updated);
    } catch (error) {
      if (error instanceof MastraError) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'UPDATE_EXPERIMENT', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
        },
        error,
      );
    }
  }

  async getExperimentById({
    id,
    filters,
  }: {
    id: string;
    filters?: ExperimentTenancyFilters;
  }): Promise<Experiment | null> {
    try {
      const tableName = getTableName({ indexName: TABLE_EXPERIMENTS, schemaName: getSchemaName(this.#schema) });
      const { conditions, params } = tenancyWhere(filters, 2);
      const whereSql = ['"id" = $1', ...conditions].join(' AND ');
      const result = await this.#db.readClient.oneOrNone(
        `SELECT ${EXPERIMENT_COLUMNS} FROM ${tableName} WHERE ${whereSql}`,
        [id, ...params],
      );
      return result ? this.transformExperimentRow(result) : null;
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'GET_EXPERIMENT', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
        },
        error,
      );
    }
  }

  async listExperiments(args: ListExperimentsInput): Promise<ListExperimentsOutput> {
    try {
      const orderBy = resolveListOrderBy(args.orderBy, ['createdAt', 'status'], {
        field: 'createdAt',
        direction: 'DESC',
      });
      const { page, perPage: perPageInput } = args.pagination;
      const tableName = getTableName({ indexName: TABLE_EXPERIMENTS, schemaName: getSchemaName(this.#schema) });

      // Build WHERE
      const conditions: string[] = [];
      const queryParams: any[] = [];
      let paramIndex = 1;

      if (args.datasetId) {
        conditions.push(`"datasetId" = $${paramIndex++}`);
        queryParams.push(args.datasetId);
      }
      if (args.targetType) {
        conditions.push(`"targetType" = $${paramIndex++}`);
        queryParams.push(args.targetType);
      }
      if (args.targetId) {
        conditions.push(`"targetId" = $${paramIndex++}`);
        queryParams.push(args.targetId);
      }
      if (args.agentVersion) {
        conditions.push(`"agentVersion" = $${paramIndex++}`);
        queryParams.push(args.agentVersion);
      }
      if (args.status) {
        conditions.push(`"status" = $${paramIndex++}`);
        queryParams.push(args.status);
      }
      if (args.experimentSetId !== undefined) {
        conditions.push(`"experimentSetId" = $${paramIndex++}`);
        queryParams.push(args.experimentSetId);
      }
      if (args.comparisonId !== undefined) {
        conditions.push(`"comparisonId" = $${paramIndex++}`);
        queryParams.push(args.comparisonId);
      }
      if (args.variantId !== undefined) {
        conditions.push(`"variantId" = $${paramIndex++}`);
        queryParams.push(args.variantId);
      }
      if (args.trialIndex !== undefined) {
        conditions.push(`"trialIndex" = $${paramIndex++}`);
        queryParams.push(args.trialIndex);
      }
      if (args.filters) {
        const { organizationId, projectId } = args.filters;
        if (organizationId !== undefined) {
          conditions.push(`"organizationId" = $${paramIndex++}`);
          queryParams.push(organizationId);
        }
        if (projectId !== undefined) {
          conditions.push(`"projectId" = $${paramIndex++}`);
          queryParams.push(projectId);
        }
      }

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

      // Count
      const countResult = await this.#db.readClient.one(
        `SELECT COUNT(*) as count FROM ${tableName} ${whereClause}`,
        queryParams,
      );
      const total = parseInt(countResult.count, 10);

      if (total === 0) {
        return { experiments: [], pagination: { total: 0, page, perPage: perPageInput, hasMore: false } };
      }

      const perPage = normalizePerPage(perPageInput, 100);
      const { offset, perPage: perPageForResponse } = calculatePagination(page, perPageInput, perPage);
      const limitValue = perPageInput === false ? total : perPage;

      const rows = await this.#db.readClient.manyOrNone(
        `SELECT ${EXPERIMENT_COLUMNS} FROM ${tableName} ${whereClause} ORDER BY "${orderBy.field}" ${orderBy.direction}, "id" ASC LIMIT $${paramIndex} OFFSET $${paramIndex + 1}`,
        [...queryParams, limitValue, offset],
      );

      return {
        experiments: (rows || []).map(row => this.transformExperimentRow(row)),
        pagination: {
          total,
          page,
          perPage: perPageForResponse,
          hasMore: perPageInput === false ? false : offset + perPage < total,
        },
      };
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'LIST_EXPERIMENTS', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
        },
        error,
      );
    }
  }

  async deleteExperiment({ id, filters }: { id: string; filters?: ExperimentTenancyFilters }): Promise<void> {
    try {
      const resultsTable = getTableName({
        indexName: TABLE_EXPERIMENT_RESULTS,
        schemaName: getSchemaName(this.#schema),
      });
      const experimentsTable = getTableName({ indexName: TABLE_EXPERIMENTS, schemaName: getSchemaName(this.#schema) });

      // Tenancy gate + cascade run in a single transaction with SELECT ... FOR UPDATE,
      // so a concurrent delete/recreate cannot let a scoped delete hit another tenant's row.
      // Silent no-op on tenancy mismatch (does not throw).
      const { conditions, params } = tenancyWhere(filters, 2);
      const gateSql = `SELECT "id" FROM ${experimentsTable} WHERE ${['"id" = $1', ...conditions].join(' AND ')} FOR UPDATE`;

      await this.#db.client.tx(async t => {
        const parent = await t.oneOrNone(gateSql, [id, ...params]);
        if (!parent) return;
        await t.none(`DELETE FROM ${resultsTable} WHERE "experimentId" = $1`, [id]);
        await t.none(`DELETE FROM ${experimentsTable} WHERE "id" = $1`, [id]);
      });
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'DELETE_EXPERIMENT', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
        },
        error,
      );
    }
  }

  // --- Experiment results ---

  /**
   * Takes the result write's lock on the experiment's dataset row and returns the dataset id, or
   * `null` when the experiment or its dataset is gone.
   *
   * `purgeItem` holds the same row `FOR UPDATE` while it scrubs an item and its results, so a result
   * write and a purge of its dataset never overlap: a write that locked first commits before the
   * purge scrubs, and the purge then scrubs its row too; a write that waited for a purge reads the
   * purge marker afterwards, in its own write statement (see {@link purgedItemCte}), and stores a
   * scrubbed row. `FOR SHARE` keeps result writes from waiting for one another. It conflicts with
   * `FOR UPDATE` and `FOR NO KEY UPDATE` both, so it keeps holding if purge's lock is ever weakened.
   */
  async #lockDatasetForResultWrite(t: TxClient, experimentId: string): Promise<string | null> {
    const datasetsTable = getTableName({ indexName: TABLE_DATASETS, schemaName: getSchemaName(this.#schema) });
    const experimentsTable = getTableName({ indexName: TABLE_EXPERIMENTS, schemaName: getSchemaName(this.#schema) });
    const row = await t.oneOrNone<{ id: string }>(
      `SELECT d."id" FROM ${datasetsTable} d
       JOIN ${experimentsTable} e ON e."datasetId" = d."id"
       WHERE e."id" = $1
       FOR SHARE OF d`,
      [experimentId],
    );
    return row?.id ?? null;
  }

  #itemsTable(): string {
    return getTableName({ indexName: TABLE_DATASET_ITEMS, schemaName: getSchemaName(this.#schema) });
  }

  /**
   * Runs a result write in its own transaction. `withDatasets` is false while the schema has no
   * dataset tables: the write then takes no dataset lock and uses {@link noPurgedItemCte}. The first
   * write that finds them missing fails on a statement, so the server rolls it back and nothing was
   * written; it runs again after a check for the tables. Writes keep checking for them until they
   * exist, so dataset storage initialized later on the same schema gets the purge lock and check.
   */
  async #resultWrite<T>(write: (t: TxClient, withDatasets: boolean) => Promise<T>): Promise<T> {
    if (!this.#datasetTablesMissing) {
      try {
        return await this.#db.client.tx(t => write(t, true), RESULT_WRITE_TX);
      } catch (error) {
        if (!isMissingDatasetTable(error)) throw error;
        this.#datasetTablesMissing = true;
      }
    }
    return this.#db.client.tx(async t => {
      const datasetsTable = getTableName({ indexName: TABLE_DATASETS, schemaName: getSchemaName(this.#schema) });
      const { present } = await t.one<{ present: boolean }>(
        'SELECT to_regclass($1) IS NOT NULL AND to_regclass($2) IS NOT NULL AS present',
        [datasetsTable, this.#itemsTable()],
      );
      this.#datasetTablesMissing = !present;
      return write(t, present);
    }, RESULT_WRITE_TX);
  }

  #purgedCte(withDatasets: boolean, itemIdParam: string, datasetIdParam: string): string {
    return withDatasets
      ? purgedItemCte(this.#itemsTable(), itemIdParam, datasetIdParam)
      : noPurgedItemCte(itemIdParam, datasetIdParam);
  }

  /**
   * Serializes upserts of one natural key until commit. Without it, two first upserts of the same
   * result both find no row and both insert, and one fails on the unique index. The key lookup that
   * follows is a separate statement, so it sees the row a writer that held the lock committed.
   */
  #lockResultKey(t: TxClient, tableName: string, experimentId: string, itemId: string, attempt: number) {
    return t.none('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      JSON.stringify([tableName, experimentId, itemId, attempt]),
    ]);
  }

  async addExperimentResult(input: AddExperimentResultInput): Promise<ExperimentResult> {
    try {
      const id = input.id ?? crypto.randomUUID();
      const resultsTable = getTableName({
        indexName: TABLE_EXPERIMENT_RESULTS,
        schemaName: getSchemaName(this.#schema),
      });
      const payload = resultPayload(input);

      const row = await this.#resultWrite(async (t, withDatasets) => {
        const datasetId = withDatasets ? await this.#lockDatasetForResultWrite(t, input.experimentId) : null;
        const nowIso = new Date().toISOString();
        const insert = () =>
          t.one<Record<string, any>>(
            `${this.#purgedCte(withDatasets, '$3', '$24')}
                INSERT INTO ${resultsTable} (
                  "id", "experimentId", "itemId", "itemDatasetVersion", "organizationId", "projectId",
                  "input", "output", "groundTruth", "metadata", "error", "startedAt", "completedAt",
                  "retryCount", "attempt", "traceId", "status", "tags", "toolMockReport", "createdAt",
                  "startedAtZ", "completedAtZ", "createdAtZ"
                ) VALUES ($1, $2, $3, $4, $5, $6,
                  ${unlessPurged('$7', `'null'::jsonb`)}, ${unlessPurged('$8')}, ${unlessPurged('$9')},
                  COALESCE((SELECT "metadata" FROM purged), $10::jsonb), ${unlessPurged('$11')},
                  $12, $13, $14, $15, $16, $17, ${unlessPurged('$18')}, ${unlessPurged('$19')}, $20,
                  $21, $22, $23)
                RETURNING ${EXPERIMENT_RESULT_COLUMNS}`,
            [
              id,
              input.experimentId,
              input.itemId,
              input.itemDatasetVersion ?? null,
              input.organizationId ?? null,
              input.projectId ?? null,
              payload.input,
              payload.output,
              payload.groundTruth,
              payload.metadata,
              payload.error,
              input.startedAt.toISOString(),
              input.completedAt.toISOString(),
              input.retryCount,
              input.attempt ?? 0,
              input.traceId ?? null,
              input.status ?? null,
              payload.tags,
              payload.toolMockReport,
              nowIso,
              input.startedAt.toISOString(),
              input.completedAt.toISOString(),
              nowIso,
              datasetId,
            ],
          );
        const [inserted] = await runFlight(t, () => [insert()] as const, { commit: true });
        return inserted;
      });

      return this.transformExperimentResultRow(row);
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'ADD_EXPERIMENT_RESULT', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
        },
        error,
      );
    }
  }

  async upsertExperimentResult(input: UpsertExperimentResultInput): Promise<ExperimentResult> {
    try {
      const tableName = getTableName({ indexName: TABLE_EXPERIMENT_RESULTS, schemaName: getSchemaName(this.#schema) });
      const attempt = input.attempt ?? 0;
      const payload = resultPayload(input);

      const row = await this.#resultWrite(async (t, withDatasets) => {
        // The key lock makes concurrent upserts of one result take turns, so a
        // later one finds the row an earlier one inserted and updates it.
        // Note: COALESCE("attempt", 0) is an expression predicate, so the
        // planner narrows on the ("experimentId", "itemId") index prefix and
        // filters the attempt term — bounded cost since one item has few
        // attempts. Once legacy NULL attempts are backfilled to 0 and the
        // column is NOT NULL DEFAULT 0, this can become "attempt" = $3 for a
        // full index match.
        const [datasetId, , existing] = await runFlight(
          t,
          () =>
            [
              withDatasets ? this.#lockDatasetForResultWrite(t, input.experimentId) : Promise.resolve(null),
              this.#lockResultKey(t, tableName, input.experimentId, input.itemId, attempt),
              t.oneOrNone<{ id: string }>(
                `SELECT "id" FROM ${tableName} WHERE "experimentId" = $1 AND "itemId" = $2 AND COALESCE("attempt", 0) = $3 FOR UPDATE`,
                [input.experimentId, input.itemId, attempt],
              ),
            ] as const,
        );
        const nowIso = new Date().toISOString();

        if (!existing) {
          const [inserted] = await runFlight(
            t,
            () =>
              [
                t.one<Record<string, any>>(
                  `${this.#purgedCte(withDatasets, '$3', '$24')}
                  INSERT INTO ${tableName} (
                    "id", "experimentId", "itemId", "itemDatasetVersion", "organizationId", "projectId",
                    "input", "output", "groundTruth", "metadata", "error", "startedAt", "completedAt",
                    "retryCount", "attempt", "traceId", "status", "tags", "toolMockReport", "createdAt",
                    "startedAtZ", "completedAtZ", "createdAtZ"
                  ) VALUES ($1, $2, $3, $4, $5, $6,
                    ${unlessPurged('$7', `'null'::jsonb`)}, ${unlessPurged('$8')}, ${unlessPurged('$9')},
                    COALESCE((SELECT "metadata" FROM purged), $10::jsonb), ${unlessPurged('$11')},
                    $12, $13, $14, $15, $16, $17, ${unlessPurged('$18')}, ${unlessPurged('$19')}, $20,
                    $21, $22, $23)
                  RETURNING ${EXPERIMENT_RESULT_COLUMNS}`,
                  [
                    crypto.randomUUID(),
                    input.experimentId,
                    input.itemId,
                    input.itemDatasetVersion ?? null,
                    input.organizationId ?? null,
                    input.projectId ?? null,
                    payload.input,
                    payload.output,
                    payload.groundTruth,
                    payload.metadata,
                    payload.error,
                    input.startedAt.toISOString(),
                    input.completedAt.toISOString(),
                    input.retryCount,
                    attempt,
                    input.traceId ?? null,
                    input.status ?? null,
                    payload.tags,
                    payload.toolMockReport,
                    nowIso,
                    input.startedAt.toISOString(),
                    input.completedAt.toISOString(),
                    nowIso,
                    datasetId,
                  ],
                ),
              ] as const,
            { commit: true },
          );
          return inserted;
        }

        // Last write wins on the natural key; keep row id + createdAt stable.
        const [updated] = await runFlight(
          t,
          () =>
            [
              t.one<Record<string, any>>(
                `${this.#purgedCte(withDatasets, '$20', '$21')}
                UPDATE ${tableName} SET
                  "itemDatasetVersion" = $2, "organizationId" = $3, "projectId" = $4,
                  "input" = ${unlessPurged('$5', `'null'::jsonb`)}, "output" = ${unlessPurged('$6')},
                  "groundTruth" = ${unlessPurged('$7')}, "metadata" = COALESCE((SELECT "metadata" FROM purged), $8::jsonb),
                  "error" = ${unlessPurged('$9')},
                  "startedAt" = $10, "completedAt" = $11, "retryCount" = $12, "attempt" = $13,
                  "traceId" = $14, "status" = $15, "tags" = ${unlessPurged('$16')},
                  "toolMockReport" = ${unlessPurged('$17')},
                  "startedAtZ" = $18, "completedAtZ" = $19
                WHERE "id" = $1 RETURNING ${EXPERIMENT_RESULT_COLUMNS}`,
                [
                  existing.id,
                  input.itemDatasetVersion ?? null,
                  input.organizationId ?? null,
                  input.projectId ?? null,
                  payload.input,
                  payload.output,
                  payload.groundTruth,
                  payload.metadata,
                  payload.error,
                  input.startedAt.toISOString(),
                  input.completedAt.toISOString(),
                  input.retryCount,
                  attempt,
                  input.traceId ?? null,
                  input.status ?? null,
                  payload.tags,
                  payload.toolMockReport,
                  input.startedAt.toISOString(),
                  input.completedAt.toISOString(),
                  input.itemId,
                  datasetId,
                ],
              ),
            ] as const,
          { commit: true },
        );
        return updated;
      });

      return this.transformExperimentResultRow(row);
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'UPSERT_EXPERIMENT_RESULT', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
        },
        error,
      );
    }
  }

  async updateExperimentResult(input: UpdateExperimentResultInput): Promise<ExperimentResult> {
    try {
      const tableName = getTableName({ indexName: TABLE_EXPERIMENT_RESULTS, schemaName: getSchemaName(this.#schema) });
      const experimentsTable = getTableName({ indexName: TABLE_EXPERIMENTS, schemaName: getSchemaName(this.#schema) });

      const row = await this.#resultWrite(async (t, withDatasets) => {
        // Joins the experiment so a result whose experiment is gone is not found.
        const owner = await t.oneOrNone<{ experimentId: string; itemId: string; datasetId: string | null }>(
          `SELECT r."experimentId", r."itemId", e."datasetId"
           FROM ${tableName} r
           JOIN ${experimentsTable} e ON e."id" = r."experimentId"
           WHERE r."id" = $1${input.experimentId !== undefined ? ' AND r."experimentId" = $2' : ''}`,
          input.experimentId !== undefined ? [input.id, input.experimentId] : [input.id],
        );
        if (!owner) return null;

        const datasetId =
          withDatasets && owner.datasetId !== null
            ? await this.#lockDatasetForResultWrite(t, owner.experimentId)
            : null;

        return t.oneOrNone(
          `${this.#purgedCte(withDatasets, '$9', '$10')}
           UPDATE ${tableName}
           SET "status" = CASE WHEN $2 THEN $3 ELSE "status" END,
               "tags" = CASE WHEN EXISTS (SELECT 1 FROM purged) THEN NULL WHEN $4 THEN $5::jsonb ELSE "tags" END,
               "comment" = CASE WHEN EXISTS (SELECT 1 FROM purged) THEN NULL WHEN $6 THEN $7 ELSE "comment" END
           WHERE "id" = $1 AND "experimentId" = $8
           RETURNING ${EXPERIMENT_RESULT_COLUMNS}`,
          [
            input.id,
            input.status !== undefined,
            input.status ?? null,
            input.tags !== undefined,
            input.tags === undefined ? null : toPgJson(input.tags),
            input.comment !== undefined,
            input.comment ?? null,
            owner.experimentId,
            owner.itemId,
            datasetId,
          ],
        );
      });

      if (!row) {
        throw new MastraError({
          id: createStorageErrorId('PG', 'UPDATE_EXPERIMENT_RESULT', 'NOT_FOUND'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.USER,
          details: { resultId: input.id },
        });
      }

      return this.transformExperimentResultRow(row);
    } catch (error) {
      if (error instanceof MastraError) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'UPDATE_EXPERIMENT_RESULT', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
        },
        error,
      );
    }
  }

  async getExperimentResultById(args: {
    id: string;
    filters?: ExperimentTenancyFilters;
  }): Promise<ExperimentResult | null> {
    return this.#getExperimentResultById(this.#db.readClient, args);
  }

  /**
   * Same lookup against an explicit client. Mutation paths pass the writer so a
   * lagging read replica cannot yield stale or missing rows mid-update.
   */
  async #getExperimentResultById(
    client: DbClient,
    { id, filters }: { id: string; filters?: ExperimentTenancyFilters },
  ): Promise<ExperimentResult | null> {
    try {
      const tableName = getTableName({ indexName: TABLE_EXPERIMENT_RESULTS, schemaName: getSchemaName(this.#schema) });
      const { conditions, params } = tenancyWhere(filters, 2);
      const whereSql = ['"id" = $1', ...conditions].join(' AND ');
      const result = await client.oneOrNone(`SELECT ${EXPERIMENT_RESULT_COLUMNS} FROM ${tableName} WHERE ${whereSql}`, [
        id,
        ...params,
      ]);
      return result ? this.transformExperimentResultRow(result) : null;
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'GET_EXPERIMENT_RESULT', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
        },
        error,
      );
    }
  }

  async listExperimentResults(args: ListExperimentResultsInput): Promise<ListExperimentResultsOutput> {
    try {
      const orderBy = resolveListOrderBy(args.orderBy, ['startedAt', 'createdAt'], {
        field: 'startedAt',
        direction: 'ASC',
      });
      const { page, perPage: perPageInput } = args.pagination;
      const tableName = getTableName({ indexName: TABLE_EXPERIMENT_RESULTS, schemaName: getSchemaName(this.#schema) });

      const conditions: string[] = ['"experimentId" = $1'];
      const queryParams: any[] = [args.experimentId];
      let paramIndex = 2;

      if (args.traceId) {
        conditions.push(`"traceId" = $${paramIndex++}`);
        queryParams.push(args.traceId);
      }
      if (args.status) {
        conditions.push(`"status" = $${paramIndex++}`);
        queryParams.push(args.status);
      }
      // All requested tags must be present (AND semantics)
      for (const tag of args.tags ?? []) {
        conditions.push(`"tags" @> $${paramIndex++}::jsonb`);
        queryParams.push(toPgJson([tag]));
      }
      if (args.filters) {
        const { organizationId, projectId } = args.filters;
        if (organizationId !== undefined) {
          conditions.push(`"organizationId" = $${paramIndex++}`);
          queryParams.push(organizationId);
        }
        if (projectId !== undefined) {
          conditions.push(`"projectId" = $${paramIndex++}`);
          queryParams.push(projectId);
        }
      }

      const whereClause = `WHERE ${conditions.join(' AND ')}`;

      const countResult = await this.#db.readClient.one(
        `SELECT COUNT(*) as count FROM ${tableName} ${whereClause}`,
        queryParams,
      );
      const total = parseInt(countResult.count, 10);

      if (total === 0) {
        return { results: [], pagination: { total: 0, page, perPage: perPageInput, hasMore: false } };
      }

      const perPage = normalizePerPage(perPageInput, 100);
      const { offset, perPage: perPageForResponse } = calculatePagination(page, perPageInput, perPage);
      const limitValue = perPageInput === false ? total : perPage;

      const rows = await this.#db.readClient.manyOrNone(
        `SELECT ${EXPERIMENT_RESULT_COLUMNS} FROM ${tableName} ${whereClause} ORDER BY "${orderBy.field}" ${orderBy.direction}, "id" ASC LIMIT $${paramIndex} OFFSET $${paramIndex + 1}`,
        [...queryParams, limitValue, offset],
      );

      return {
        results: (rows || []).map(row => this.transformExperimentResultRow(row)),
        pagination: {
          total,
          page,
          perPage: perPageForResponse,
          hasMore: perPageInput === false ? false : offset + perPage < total,
        },
      };
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'LIST_EXPERIMENT_RESULTS', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
        },
        error,
      );
    }
  }

  async deleteExperimentResults({
    experimentId,
    filters,
  }: {
    experimentId: string;
    filters?: ExperimentTenancyFilters;
  }): Promise<void> {
    try {
      const tableName = getTableName({ indexName: TABLE_EXPERIMENT_RESULTS, schemaName: getSchemaName(this.#schema) });
      const experimentsTable = getTableName({ indexName: TABLE_EXPERIMENTS, schemaName: getSchemaName(this.#schema) });

      // Atomic gate + cascade under SELECT ... FOR UPDATE. Silent no-op on
      // tenancy mismatch.
      if (filters?.organizationId !== undefined || filters?.projectId !== undefined) {
        const { conditions, params } = tenancyWhere(filters, 2);
        const gateSql = `SELECT "id" FROM ${experimentsTable} WHERE ${['"id" = $1', ...conditions].join(' AND ')} FOR UPDATE`;

        await this.#db.client.tx(async t => {
          const parent = await t.oneOrNone(gateSql, [experimentId, ...params]);
          if (!parent) return;
          await t.none(`DELETE FROM ${tableName} WHERE "experimentId" = $1`, [experimentId]);
        });
        return;
      }

      await this.#db.client.none(`DELETE FROM ${tableName} WHERE "experimentId" = $1`, [experimentId]);
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'DELETE_EXPERIMENT_RESULTS', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
        },
        error,
      );
    }
  }

  // --- Aggregation ---

  async getReviewSummary(): Promise<ExperimentReviewCounts[]> {
    try {
      const tableName = getTableName({ indexName: TABLE_EXPERIMENT_RESULTS, schemaName: getSchemaName(this.#schema) });
      const rows = await this.#db.readClient.manyOrNone(
        `SELECT
          "experimentId",
          COUNT(*)::int as total,
          SUM(CASE WHEN status = 'needs-review' THEN 1 ELSE 0 END)::int as "needsReview",
          SUM(CASE WHEN status = 'reviewed' THEN 1 ELSE 0 END)::int as reviewed,
          SUM(CASE WHEN status = 'complete' THEN 1 ELSE 0 END)::int as complete
        FROM ${tableName}
        GROUP BY "experimentId"`,
      );

      return (rows || []).map(row => ({
        experimentId: row.experimentId as string,
        total: Number(row.total ?? 0),
        needsReview: Number(row.needsReview ?? 0),
        reviewed: Number(row.reviewed ?? 0),
        complete: Number(row.complete ?? 0),
      }));
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'GET_REVIEW_SUMMARY', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
        },
        error,
      );
    }
  }

  // --- Clear ---

  async dangerouslyClearAll(): Promise<void> {
    await this.#db.clearTable({ tableName: TABLE_EXPERIMENT_RESULTS });
    await this.#db.clearTable({ tableName: TABLE_EXPERIMENTS });
  }
}
