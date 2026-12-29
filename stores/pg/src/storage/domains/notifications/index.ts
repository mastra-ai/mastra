import { ErrorCategory, ErrorDomain, MastraError } from '@mastra/core/error';
import {
  createStorageErrorId,
  NotificationsStorage,
  TABLE_CONFIGS,
  TABLE_NOTIFICATIONS,
  TABLE_SCHEMAS,
} from '@mastra/core/storage';
import type {
  CreateIndexOptions,
  CreateNotificationInput,
  ListDueNotificationsInput,
  ListNotificationsInput,
  NotificationPriority,
  NotificationRecord,
  NotificationSignalAttributes,
  NotificationStatus,
  UpdateNotificationInput,
  TABLE_NAMES,
  PruneOptions,
  PruneResult,
  RetentionTablesDescriptor,
  TableRetentionPolicy,
} from '@mastra/core/storage';
import { parseSqlIdentifier } from '@mastra/core/utils';

import { schemaNamePrefix } from '../../../shared/schema-name';
import type { TxClient } from '../../client';
import { PgDB, resolvePgConfig, generateTableSQL, generateIndexSQL } from '../../db';
import type { PgDomainConfig } from '../../db';
import { normalizeDefaultIndexNames } from '../../db/constraint-utils';
import { toPgJson } from '../../db/sanitize-json';
import { runPrune, resolveTargets } from '../../retention';
import { getSchemaName, getTableName, parseJsonResilient } from '../utils';

const COMPOSITE_PRIMARY_KEY = TABLE_CONFIGS[TABLE_NOTIFICATIONS]!.compositePrimaryKey!;

const statusTimestamp = (status: NotificationStatus, now: Date) => {
  if (status === 'delivered') return { deliveredAt: now };
  if (status === 'seen') return { seenAt: now };
  if (status === 'dismissed') return { dismissedAt: now };
  if (status === 'archived') return { archivedAt: now };
  if (status === 'discarded') return { discardedAt: now };
  return {};
};

const parseDate = (value: unknown): Date | undefined => {
  if (value == null) return undefined;
  return value instanceof Date ? value : new Date(String(value));
};

const cloneValue = <T>(value: T | undefined): T | undefined =>
  value === undefined ? undefined : structuredClone(value);

function rowToNotification(row: Record<string, unknown>): NotificationRecord {
  return {
    id: String(row.id),
    threadId: String(row.threadId),
    source: String(row.source),
    kind: String(row.kind),
    priority: String(row.priority) as NotificationPriority,
    status: String(row.status) as NotificationStatus,
    summary: String(row.summary),
    payload: parseJsonResilient(row.payload),
    resourceId: row.resourceId == null ? undefined : String(row.resourceId),
    agentId: row.agentId == null ? undefined : String(row.agentId),
    sourceId: row.sourceId == null ? undefined : String(row.sourceId),
    dedupeKey: row.dedupeKey == null ? undefined : String(row.dedupeKey),
    coalesceKey: row.coalesceKey == null ? undefined : String(row.coalesceKey),
    coalescedCount: Number(row.coalescedCount ?? 1),
    attributes: parseJsonResilient(row.attributes) as NotificationSignalAttributes | undefined,
    createdAt: parseDate(row.createdAt) ?? new Date(),
    updatedAt: parseDate(row.updatedAt) ?? new Date(),
    deliveredAt: parseDate(row.deliveredAt),
    seenAt: parseDate(row.seenAt),
    dismissedAt: parseDate(row.dismissedAt),
    archivedAt: parseDate(row.archivedAt),
    discardedAt: parseDate(row.discardedAt),
    deliverAt: parseDate(row.deliverAt),
    summaryAt: parseDate(row.summaryAt),
    deliveryReason: row.deliveryReason == null ? undefined : String(row.deliveryReason),
    deliveryAttempts: Number(row.deliveryAttempts ?? 0),
    lastDeliveryAttemptAt: parseDate(row.lastDeliveryAttemptAt),
    lastDeliveryError: row.lastDeliveryError == null ? undefined : String(row.lastDeliveryError),
    deliveredSignalId: row.deliveredSignalId == null ? undefined : String(row.deliveredSignalId),
    summarySignalId: row.summarySignalId == null ? undefined : String(row.summarySignalId),
    metadata: parseJsonResilient(row.metadata) as Record<string, unknown> | undefined,
  };
}

/** Whether `error`, or an error in its `cause` chain, carries the given Postgres SQLSTATE. */
function hasSqlState(error: unknown, code: string): boolean {
  const seen = new Set<unknown>();
  while (typeof error === 'object' && error !== null && !seen.has(error)) {
    seen.add(error);
    if ((error as { code?: unknown }).code === code) return true;
    error = (error as { cause?: unknown }).cause;
  }
  return false;
}

function addArrayFilter<T extends string>(conditions: string[], args: unknown[], column: string, value?: T | T[]) {
  if (!value) return;
  const values = Array.isArray(value) ? value : [value];
  const start = args.length + 1;
  conditions.push(`"${column}" IN (${values.map((_, index) => `$${start + index}`).join(', ')})`);
  args.push(...values);
}

/**
 * The row a new notification starts as. `createNotification` and `createNotificationOnce` both
 * insert it, so a field added here reaches both.
 */
function buildNotificationRecord(input: CreateNotificationInput, id: string): NotificationRecord {
  const now = input.createdAt ?? new Date();
  return {
    id,
    threadId: input.threadId,
    source: input.source,
    kind: input.kind,
    priority: input.priority ?? 'medium',
    status: 'pending',
    summary: input.summary,
    payload: cloneValue(input.payload),
    resourceId: input.resourceId,
    agentId: input.agentId,
    sourceId: input.sourceId,
    dedupeKey: input.dedupeKey,
    coalesceKey: input.coalesceKey,
    coalescedCount: 1,
    attributes: cloneValue(input.attributes),
    createdAt: now,
    updatedAt: now,
    deliverAt: input.deliverAt,
    summaryAt: input.summaryAt,
    deliveryReason: input.deliveryReason,
    deliveryAttempts: 0,
    metadata: cloneValue(input.metadata),
  };
}

function normalizeRecordForInsert(record: NotificationRecord): Record<string, unknown> {
  return {
    ...record,
    payload: record.payload ?? null,
    attributes: record.attributes ?? null,
    metadata: record.metadata ?? null,
    resourceId: record.resourceId ?? null,
    agentId: record.agentId ?? null,
    sourceId: record.sourceId ?? null,
    dedupeKey: record.dedupeKey ?? null,
    coalesceKey: record.coalesceKey ?? null,
    deliveredAt: record.deliveredAt ?? null,
    seenAt: record.seenAt ?? null,
    dismissedAt: record.dismissedAt ?? null,
    archivedAt: record.archivedAt ?? null,
    discardedAt: record.discardedAt ?? null,
    deliverAt: record.deliverAt ?? null,
    summaryAt: record.summaryAt ?? null,
    deliveryReason: record.deliveryReason ?? null,
    lastDeliveryAttemptAt: record.lastDeliveryAttemptAt ?? null,
    lastDeliveryError: record.lastDeliveryError ?? null,
    deliveredSignalId: record.deliveredSignalId ?? null,
    summarySignalId: record.summarySignalId ?? null,
  };
}

export class NotificationsPG extends NotificationsStorage {
  #db: PgDB;
  #schema: string;
  #skipDefaultIndexes?: boolean;
  #indexes?: CreateIndexOptions[];
  // Set once an insert-if-absent fails for lack of the key, so the warning is logged once.
  #primaryKeyMissing = false;

  static readonly MANAGED_TABLES = [TABLE_NOTIFICATIONS] as const;

  /**
   * Notifications are an append-only event feed that grows unbounded. Single
   * table, anchored on the timezone-aware `createdAtZ` mirror column.
   */
  static override readonly retentionTables: RetentionTablesDescriptor = {
    notifications: { table: TABLE_NOTIFICATIONS, column: 'createdAtZ', indexed: true },
  };

  constructor(config: PgDomainConfig) {
    super();
    const { client, readClient, schemaName, skipDefaultIndexes, indexes } = resolvePgConfig(config);
    this.#db = new PgDB({ client, readClient, schemaName, skipDefaultIndexes });
    this.#schema = schemaName || 'public';
    this.#skipDefaultIndexes = skipDefaultIndexes;
    this.#indexes = indexes?.filter(idx => (NotificationsPG.MANAGED_TABLES as readonly string[]).includes(idx.table));
  }

  async init(): Promise<void> {
    await this.#db.createTable({
      tableName: TABLE_NOTIFICATIONS,
      schema: TABLE_SCHEMAS[TABLE_NOTIFICATIONS],
      compositePrimaryKey: COMPOSITE_PRIMARY_KEY,
    });
    await this.ensurePrimaryKey();
    await this.createDefaultIndexes();
    await this.createCustomIndexes();
  }

  async #hasPrimaryKey(): Promise<boolean> {
    const row = await this.#db.client.oneOrNone<{ exists: boolean }>(
      `SELECT EXISTS (
        SELECT 1 FROM pg_index i
        JOIN pg_class c ON c.oid = i.indrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relname = $1 AND n.nspname = $2 AND i.indisprimary
      ) AS exists`,
      [TABLE_NOTIFICATIONS, this.#schema],
    );
    return !!row?.exists;
  }

  /**
   * Tables created before the composite primary key was declared have no key at
   * all, which allows duplicate ids and leaves the table without a replica
   * identity (UPDATE/DELETE fail under logical replication). `createTable` is a
   * no-op for existing tables, so add the key here. If duplicate rows already
   * exist, or the role does not own the table, the key cannot be added; warn with
   * remediation instead of blocking init.
   */
  private async ensurePrimaryKey(): Promise<void> {
    if (await this.#hasPrimaryKey()) return;

    const tableName = getTableName({ indexName: TABLE_NOTIFICATIONS, schemaName: getSchemaName(this.#schema) });
    const keyColumns = COMPOSITE_PRIMARY_KEY.map(column => `"${parseSqlIdentifier(column, 'column name')}"`).join(', ');

    const remediation = `ALTER TABLE ${tableName} ADD PRIMARY KEY (${keyColumns});`;

    const duplicate = await this.#db.client.oneOrNone(
      `SELECT 1 FROM ${tableName} GROUP BY ${keyColumns} HAVING count(*) > 1 LIMIT 1`,
    );
    if (duplicate) {
      this.logger?.warn?.(
        `${tableName} contains duplicate (${keyColumns}) rows, so its PRIMARY KEY could not be added. ` +
          `Remove the duplicates, then run: ${remediation}`,
      );
      return;
    }

    try {
      await this.#db.client.none(`ALTER TABLE ${tableName} ADD PRIMARY KEY (${keyColumns})`);
      this.logger?.info?.(`Added PRIMARY KEY (${keyColumns}) to ${tableName}`);
    } catch (error) {
      // Another process may have added the key concurrently.
      if (await this.#hasPrimaryKey()) return;
      // Least-privilege roles that don't own the table can still use it; only the owner can add the key.
      if ((error as { code?: string })?.code === '42501') {
        this.logger?.warn?.(
          `Insufficient privilege to add PRIMARY KEY (${keyColumns}) to ${tableName}. ` +
            `Ask the table owner to run: ${remediation}`,
        );
        return;
      }
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'ADD_NOTIFICATIONS_PRIMARY_KEY', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { tableName },
        },
        error,
      );
    }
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
    const prefix = this.#schema && this.#schema !== 'public' ? `${schemaNamePrefix(this.#schema)}_` : '';
    for (const [key, entry] of Object.entries(NotificationsPG.retentionTables)) {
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

  /** Delete notifications older than the `notifications` policy's `maxAge`, batched. */
  async prune(policies: Record<string, TableRetentionPolicy>, options?: PruneOptions): Promise<PruneResult[]> {
    await this.ensureRetentionIndexes(policies);
    const targets = resolveTargets({
      policies,
      descriptor: NotificationsPG.retentionTables,
      order: ['notifications'],
    });
    return runPrune({ db: this.#db, domain: 'notifications', targets, options });
  }

  static getDefaultIndexDefs(schemaPrefix: string): CreateIndexOptions[] {
    return normalizeDefaultIndexNames([
      {
        name: `${schemaPrefix}idx_notifications_thread_status_updated`,
        table: TABLE_NOTIFICATIONS,
        columns: ['threadId', 'status', 'updatedAt'],
      },
      {
        name: `${schemaPrefix}idx_notifications_coalescing`,
        table: TABLE_NOTIFICATIONS,
        columns: ['threadId', 'source', 'kind', 'status', 'agentId', 'resourceId', 'dedupeKey', 'coalesceKey'],
      },
      {
        name: `${schemaPrefix}idx_notifications_due`,
        table: TABLE_NOTIFICATIONS,
        columns: ['status', 'deliverAt', 'summaryAt'],
      },
    ]);
  }

  static getExportDDL(schemaName?: string): string[] {
    const statements: string[] = [];
    const parsedSchema = schemaName ? schemaNamePrefix(schemaName) : '';
    const schemaPrefix = parsedSchema && parsedSchema !== 'public' ? `${parsedSchema}_` : '';

    statements.push(
      generateTableSQL({
        tableName: TABLE_NOTIFICATIONS,
        schema: TABLE_SCHEMAS[TABLE_NOTIFICATIONS],
        schemaName,
        compositePrimaryKey: COMPOSITE_PRIMARY_KEY,
        includeAllConstraints: true,
      }),
    );

    for (const idx of NotificationsPG.getDefaultIndexDefs(schemaPrefix)) {
      statements.push(generateIndexSQL(idx, schemaName));
    }

    return statements;
  }

  getDefaultIndexDefinitions(): CreateIndexOptions[] {
    const schemaPrefix = this.#schema !== 'public' ? `${schemaNamePrefix(this.#schema)}_` : '';
    return NotificationsPG.getDefaultIndexDefs(schemaPrefix);
  }

  async createDefaultIndexes(): Promise<void> {
    if (this.#skipDefaultIndexes) return;
    for (const indexDef of this.getDefaultIndexDefinitions()) {
      try {
        await this.#db.createIndex(indexDef);
      } catch (error) {
        this.logger?.warn?.(`Failed to create index ${indexDef.name}:`, error);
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

  async dangerouslyClearAll(): Promise<void> {
    await this.#db.clearTable({ tableName: TABLE_NOTIFICATIONS });
  }

  private async updateNotificationRow(
    threadId: string,
    id: string,
    data: Record<string, unknown>,
    client: Pick<TxClient, 'none'> = this.#db.client,
  ): Promise<void> {
    const entries = Object.entries(data).filter(([, value]) => value !== undefined);
    if (entries.length === 0) return;

    const schemaName = getSchemaName(this.#schema);
    const tableName = getTableName({ indexName: TABLE_NOTIFICATIONS, schemaName });
    const setColumns = entries.map(([key], index) => `"${parseSqlIdentifier(key, 'column name')}" = $${index + 1}`);
    const values = entries.map(([key, value]) => {
      const columnSchema = TABLE_SCHEMAS[TABLE_NOTIFICATIONS][key];
      if (columnSchema?.type === 'jsonb' && value !== null) return toPgJson(value);
      return value;
    });

    await client.none(
      `UPDATE ${tableName} SET ${setColumns.join(', ')} WHERE "threadId" = $${values.length + 1} AND "id" = $${values.length + 2}`,
      [...values, threadId, id],
    );
  }

  async createNotification(input: CreateNotificationInput): Promise<NotificationRecord> {
    if (!input.dedupeKey && !input.coalesceKey) return this.#insertOrCoalesce(input, this.#db.client);

    // Concurrent creates in one scope take turns, so each sees the record the previous one left.
    const tableName = getTableName({ indexName: TABLE_NOTIFICATIONS, schemaName: getSchemaName(this.#schema) });
    const scope = [input.threadId, input.source, input.kind, input.agentId ?? null, input.resourceId ?? null];
    return this.#db.client.tx(async tx => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `${tableName}:${JSON.stringify(scope)}`,
      ]);
      return this.#insertOrCoalesce(input, tx);
    });
  }

  async #insertOrCoalesce(
    input: CreateNotificationInput,
    client: Pick<TxClient, 'none' | 'oneOrNone'>,
  ): Promise<NotificationRecord> {
    const existing = await this.findCoalescable(input, client);
    if (existing) {
      const now = new Date();
      const attributes = input.attributes
        ? { ...cloneValue(existing.attributes), ...cloneValue(input.attributes) }
        : cloneValue(existing.attributes);
      const metadata = input.metadata
        ? { ...cloneValue(existing.metadata), ...cloneValue(input.metadata) }
        : cloneValue(existing.metadata);
      await this.updateNotificationRow(
        existing.threadId,
        existing.id,
        {
          summary: input.summary,
          payload: cloneValue(input.payload ?? existing.payload) ?? null,
          priority: input.priority ?? existing.priority,
          attributes: attributes ?? null,
          updatedAt: now,
          deliverAt: input.deliverAt ?? existing.deliverAt ?? null,
          summaryAt: input.summaryAt ?? existing.summaryAt ?? null,
          deliveryReason: input.deliveryReason ?? existing.deliveryReason ?? null,
          coalescedCount: (existing.coalescedCount ?? 1) + 1,
          metadata: metadata ?? null,
        },
        client,
      );
      const updated = await this.#getNotification(client, { threadId: existing.threadId, id: existing.id });
      if (!updated) throw new Error(`Notification ${existing.id} was not found for thread ${existing.threadId}`);
      return updated;
    }

    const record = buildNotificationRecord(input, input.id ?? globalThis.crypto.randomUUID());

    await this.#db.insert({ tableName: TABLE_NOTIFICATIONS, record: normalizeRecordForInsert(record) }, client);
    return record;
  }

  async listNotifications(input: ListNotificationsInput): Promise<NotificationRecord[]> {
    const order = input.order ?? 'newest';
    if (input.cursor && input.cursor.order !== order)
      throw new Error('Notification cursor order must match request order');
    const field = order === 'oldest' ? 'createdAt' : 'updatedAt';
    const direction = order === 'oldest' ? 'ASC' : 'DESC';
    const comparison = order === 'oldest' ? '>' : '<';
    const conditions = ['"threadId" = $1'];
    const args: unknown[] = [input.threadId];

    addArrayFilter(conditions, args, 'status', input.status);
    addArrayFilter(conditions, args, 'priority', input.priority);

    if (input.source) {
      args.push(input.source);
      conditions.push(`"source" = $${args.length}`);
    }
    if (input.resourceId) {
      args.push(input.resourceId);
      conditions.push(`"resourceId" = $${args.length}`);
    }
    if (input.agentId) {
      args.push(input.agentId);
      conditions.push(`"agentId" = $${args.length}`);
    }
    if (input.search) {
      const search = `%${input.search.toLowerCase()}%`;
      args.push(search, search);
      conditions.push(`(LOWER("summary") LIKE $${args.length - 1} OR LOWER("kind") LIKE $${args.length})`);
    }

    if (input.cursor) {
      args.push(input.cursor.order === 'oldest' ? input.cursor.createdAt : input.cursor.updatedAt, input.cursor.id);
      conditions.push(
        `("${field}" ${comparison} $${args.length - 1} OR ("${field}" = $${args.length - 1} AND "id" COLLATE "C" ${comparison} $${args.length}))`,
      );
    }
    const limit = input.limit ? ` LIMIT $${args.length + 1}` : '';
    if (input.limit) args.push(input.limit);

    const schemaName = getSchemaName(this.#schema);
    const tableName = getTableName({ indexName: TABLE_NOTIFICATIONS, schemaName });
    const rows = await this.#db.readClient.manyOrNone(
      `SELECT * FROM ${tableName} WHERE ${conditions.join(' AND ')} ORDER BY "${field}" ${direction}, "id" COLLATE "C" ${direction}${limit}`,
      args,
    );

    return rows.map(row => rowToNotification(row));
  }

  async listDueNotifications(input: ListDueNotificationsInput): Promise<NotificationRecord[]> {
    const conditions = [
      '"status" = $1',
      '(("deliverAt" IS NOT NULL AND "deliverAt" <= $2) OR ("summaryAt" IS NOT NULL AND "summaryAt" <= $3))',
    ];
    const args: unknown[] = ['pending', input.now, input.now];

    if (input.agentId) {
      args.push(input.agentId);
      conditions.push(`"agentId" = $${args.length}`);
    }
    if (input.resourceId) {
      args.push(input.resourceId);
      conditions.push(`"resourceId" = $${args.length}`);
    }

    const limit = input.limit ? ` LIMIT $${args.length + 1}` : '';
    if (input.limit) args.push(input.limit);

    const schemaName = getSchemaName(this.#schema);
    const tableName = getTableName({ indexName: TABLE_NOTIFICATIONS, schemaName });
    const rows = await this.#db.readClient.manyOrNone(
      `SELECT * FROM ${tableName} WHERE ${conditions.join(' AND ')} ORDER BY CASE WHEN "deliverAt" IS NULL THEN "summaryAt" WHEN "summaryAt" IS NULL THEN "deliverAt" WHEN "deliverAt" <= "summaryAt" THEN "deliverAt" ELSE "summaryAt" END ASC, "updatedAt" ASC${limit}`,
      args,
    );

    return rows.map(row => rowToNotification(row));
  }

  async getNotification(input: { threadId: string; id: string }): Promise<NotificationRecord | null> {
    return this.#getNotification(this.#db.readClient, input);
  }

  /**
   * Same lookup against an explicit client. Mutation paths pass the writer so a
   * lagging read replica cannot yield stale or missing rows mid-update.
   */
  async #getNotification(
    client: Pick<TxClient, 'oneOrNone'>,
    input: { threadId: string; id: string },
  ): Promise<NotificationRecord | null> {
    const schemaName = getSchemaName(this.#schema);
    const tableName = getTableName({ indexName: TABLE_NOTIFICATIONS, schemaName });
    const row = await client.oneOrNone(`SELECT * FROM ${tableName} WHERE "threadId" = $1 AND "id" = $2 LIMIT 1`, [
      input.threadId,
      input.id,
    ]);
    return row ? rowToNotification(row) : null;
  }

  async updateNotification(input: UpdateNotificationInput): Promise<NotificationRecord> {
    const existing = await this.#getNotification(this.#db.client, { threadId: input.threadId, id: input.id });
    if (!existing) {
      throw new Error(`Notification ${input.id} was not found for thread ${input.threadId}`);
    }

    const now = new Date();
    await this.updateNotificationRow(input.threadId, input.id, {
      ...(input.status ? { status: input.status, ...statusTimestamp(input.status, now) } : {}),
      ...(input.summary !== undefined ? { summary: input.summary } : {}),
      ...(input.payload !== undefined ? { payload: cloneValue(input.payload) } : {}),
      ...(input.attributes !== undefined ? { attributes: cloneValue(input.attributes) } : {}),
      ...(input.metadata !== undefined ? { metadata: cloneValue(input.metadata) } : {}),
      ...(input.deliverAt !== undefined ? { deliverAt: input.deliverAt } : {}),
      ...(input.summaryAt !== undefined ? { summaryAt: input.summaryAt } : {}),
      ...(input.deliveryReason !== undefined ? { deliveryReason: input.deliveryReason } : {}),
      ...(input.deliveryAttempts !== undefined ? { deliveryAttempts: input.deliveryAttempts } : {}),
      ...(input.lastDeliveryAttemptAt !== undefined ? { lastDeliveryAttemptAt: input.lastDeliveryAttemptAt } : {}),
      ...(input.lastDeliveryError !== undefined ? { lastDeliveryError: input.lastDeliveryError } : {}),
      ...(input.deliveredSignalId !== undefined ? { deliveredSignalId: input.deliveredSignalId } : {}),
      ...(input.summarySignalId !== undefined ? { summarySignalId: input.summarySignalId } : {}),
      updatedAt: now,
    });

    const updated = await this.#getNotification(this.#db.client, { threadId: input.threadId, id: input.id });
    if (!updated) throw new Error(`Notification ${input.id} was not found for thread ${input.threadId}`);
    return updated;
  }

  // One conditional write, so only one of overlapping dispatches clears a due summary.
  override async claimNotificationSummary(input: { threadId: string; id: string; now: Date }): Promise<boolean> {
    const tableName = getTableName({ indexName: TABLE_NOTIFICATIONS, schemaName: getSchemaName(this.#schema) });
    const result = await this.#db.client.query(
      `UPDATE ${tableName} SET "summaryAt" = NULL, "updatedAt" = $1 WHERE "threadId" = $2 AND "id" = $3 AND "status" = 'pending' AND "summaryAt" IS NOT NULL AND "summaryAt" <= $4`,
      [new Date(), input.threadId, input.id, input.now],
    );
    return (result.rowCount ?? 0) > 0;
  }

  // Inlined instead of importing `UpdateNotificationsStatusInput` so this adapter's `.d.ts` stays valid
  // against older @mastra/core versions that predate the bulk method.
  override async updateNotificationsStatus(input: {
    threadId: string;
    ids: string[];
    status: NotificationStatus;
  }): Promise<NotificationRecord[]> {
    const ids = Array.from(new Set(input.ids));
    if (ids.length === 0) return [];

    const now = new Date();
    const assignments: Record<string, unknown> = {
      status: input.status,
      ...statusTimestamp(input.status, now),
      updatedAt: now,
    };
    const columns = Object.keys(assignments);
    const setClause = columns
      .map((column, index) => `"${parseSqlIdentifier(column, 'column name')}" = $${index + 1}`)
      .join(', ');

    const schemaName = getSchemaName(this.#schema);
    const tableName = getTableName({ indexName: TABLE_NOTIFICATIONS, schemaName });
    // Bind the id list as one array parameter so the statement's parameter count is
    // independent of how many ids are passed.
    const rows = await this.#db.client.manyOrNone(
      `UPDATE ${tableName} SET ${setClause} WHERE "threadId" = $${columns.length + 1} AND "id" = ANY($${columns.length + 2}::text[]) RETURNING *`,
      [...Object.values(assignments), input.threadId, ids],
    );
    return rows.map(rowToNotification);
  }

  /**
   * Inserts with `ON CONFLICT ("threadId", "id") DO NOTHING`, so racing calls across processes
   * create one row. A conflict on a `failed` row revives it with one conditional update; any
   * other row is returned as stored. Falls back to read-then-create, with one warning, when the
   * table lacks its primary key (a table created before the key existed that could not be
   * migrated).
   *
   * The result type is inlined so this adapter's `.d.ts` stays valid against older
   * @mastra/core versions that predate the method.
   */
  override async createNotificationOnce(
    input: CreateNotificationInput & { id: string },
  ): Promise<{ record: NotificationRecord; created: boolean }> {
    if (this.#primaryKeyMissing) return this.#createNotificationOnceWithoutKey(input);

    // A row pruned between the conflict and the read is gone, so the insert is tried once more.
    for (let attempt = 0; attempt < 2; attempt++) {
      // Not stored, so a later `createNotification` with the same keys cannot fold into this row.
      const record = buildNotificationRecord({ ...input, dedupeKey: undefined, coalesceKey: undefined }, input.id);

      let inserted: boolean;
      try {
        inserted = await this.#db.insertIfAbsent({
          tableName: TABLE_NOTIFICATIONS,
          record: normalizeRecordForInsert(record),
          conflictColumns: COMPOSITE_PRIMARY_KEY,
        });
      } catch (error) {
        if (!hasSqlState(error, '42P10')) throw error;
        this.#primaryKeyMissing = true;
        this.logger?.warn?.(
          `${TABLE_NOTIFICATIONS} has no PRIMARY KEY on ("threadId", "id"), so notifications sent with an ` +
            `idempotencyKey are not guaranteed to be stored once when senders race. Add the key to enforce it.`,
        );
        return this.#createNotificationOnceWithoutKey(input);
      }
      if (inserted) return { record, created: true };

      const revived = await this.#reviveFailedNotification(input);
      if (revived) return { record: revived, created: true };

      const existing = await this.#getNotification(this.#db.client, { threadId: input.threadId, id: input.id });
      if (existing) return { record: existing, created: false };
    }
    throw new Error(`Notification ${input.id} could not be created for thread ${input.threadId}`);
  }

  /**
   * Read-then-create for a table without the primary key, like the base-class default but reading
   * on the writer: a lagging read replica would miss a row just stored, so even sends in sequence
   * could both insert. Racing sends can still both insert, and a `failed` row is not revived.
   */
  async #createNotificationOnceWithoutKey(
    input: CreateNotificationInput & { id: string },
  ): Promise<{ record: NotificationRecord; created: boolean }> {
    const existing = await this.#getNotification(this.#db.client, { threadId: input.threadId, id: input.id });
    if (existing) return { record: existing, created: false };
    const { dedupeKey: _dedupeKey, coalesceKey: _coalesceKey, ...uncoalesced } = input;
    return { record: await this.createNotification(uncoalesced), created: true };
  }

  /**
   * Set a `failed` row back to `pending` with the caller's content. The status condition makes
   * one of several racing callers win; the others get no row back.
   */
  async #reviveFailedNotification(
    input: CreateNotificationInput & { id: string },
  ): Promise<NotificationRecord | undefined> {
    const assignments: Record<string, unknown> = {
      source: input.source,
      kind: input.kind,
      summary: input.summary,
      priority: input.priority ?? 'medium',
      payload: input.payload ?? null,
      sourceId: input.sourceId ?? null,
      attributes: input.attributes ?? null,
      metadata: input.metadata ?? null,
      deliverAt: input.deliverAt ?? null,
      status: 'pending',
      deliveryAttempts: 0,
      lastDeliveryError: null,
      lastDeliveryAttemptAt: null,
      deliveredAt: null,
      summaryAt: input.summaryAt ?? null,
      summarySignalId: null,
      agentId: input.agentId ?? null,
      resourceId: input.resourceId ?? null,
      deliveryReason: input.deliveryReason ?? null,
      deliveredSignalId: null,
      coalescedCount: 1,
      // A revived row is a keyed row now, which never coalesces.
      dedupeKey: null,
      coalesceKey: null,
      updatedAt: new Date(),
    };
    const columns = Object.keys(assignments);
    const setClause = columns
      .map((column, index) => `"${parseSqlIdentifier(column, 'column name')}" = $${index + 1}`)
      .join(', ');
    const values = columns.map(column => {
      const value = assignments[column];
      return TABLE_SCHEMAS[TABLE_NOTIFICATIONS][column]?.type === 'jsonb' && value !== null ? toPgJson(value) : value;
    });

    const tableName = getTableName({ indexName: TABLE_NOTIFICATIONS, schemaName: getSchemaName(this.#schema) });
    const row = await this.#db.client.oneOrNone(
      `UPDATE ${tableName} SET ${setClause} WHERE "threadId" = $${columns.length + 1} AND "id" = $${columns.length + 2} AND "status" = 'failed' RETURNING *`,
      [...values, input.threadId, input.id],
    );
    return row ? rowToNotification(row) : undefined;
  }

  private async findCoalescable(
    input: CreateNotificationInput,
    client: Pick<TxClient, 'oneOrNone'>,
  ): Promise<NotificationRecord | undefined> {
    if (!input.dedupeKey && !input.coalesceKey) return undefined;

    const schemaName = getSchemaName(this.#schema);
    const tableName = getTableName({ indexName: TABLE_NOTIFICATIONS, schemaName });
    // Locks the row so it cannot be delivered or dismissed between this read and the update.
    const row = await client.oneOrNone(
      `SELECT * FROM ${tableName} WHERE "threadId" = $1 AND "source" = $2 AND "kind" = $3 AND "status" = $4 AND (("agentId" = $5::text) OR ("agentId" IS NULL AND $5::text IS NULL)) AND (("resourceId" = $6::text) OR ("resourceId" IS NULL AND $6::text IS NULL)) AND (($7::text IS NOT NULL AND "dedupeKey" = $7::text) OR ($8::text IS NOT NULL AND "coalesceKey" = $8::text)) ORDER BY "updatedAt" DESC LIMIT 1 FOR UPDATE`,
      [
        input.threadId,
        input.source,
        input.kind,
        'pending',
        input.agentId ?? null,
        input.resourceId ?? null,
        input.dedupeKey ?? null,
        input.coalesceKey ?? null,
      ],
    );

    return row ? rowToNotification(row) : undefined;
  }
}
