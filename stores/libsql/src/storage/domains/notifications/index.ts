import { NotificationsStorage, TABLE_CONFIGS, TABLE_NOTIFICATIONS, TABLE_SCHEMAS } from '@mastra/core/storage';
import type {
  CreateNotificationInput,
  ListDueNotificationsInput,
  ListNotificationsInput,
  NotificationPriority,
  NotificationRecord,
  NotificationSignalAttributes,
  NotificationStatus,
  UpdateNotificationInput,
  PruneOptions,
  PruneResult,
  RetentionTablesDescriptor,
  TableRetentionPolicy,
} from '@mastra/core/storage';

import { LibSQLDB, resolveClient } from '../../db';
import type { LibSQLDomainConfig } from '../../db';
import type { SqliteClient as Client, SqliteInValue as InValue } from '../../db/client';
import { buildSelectColumns, prepareUpdateStatement } from '../../db/utils';
import { withClientWriteLock } from '../../db/write-lock';
import { runPrune, resolveTargets } from '../../retention';

/** Ids per UPDATE statement — keeps bind parameters well under SQLite's per-statement limit. */
const BULK_ID_BATCH_SIZE = 500;

const statusTimestamp = (status: NotificationStatus, now: Date) => {
  if (status === 'delivered') return { deliveredAt: now };
  if (status === 'seen') return { seenAt: now };
  if (status === 'dismissed') return { dismissedAt: now };
  if (status === 'archived') return { archivedAt: now };
  if (status === 'discarded') return { discardedAt: now };
  return {};
};

function parseJson<T>(value: unknown): T | undefined {
  if (value == null) return undefined;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as T;
    } catch {
      return value as T;
    }
  }
  return value as T;
}

function parseDate(value: unknown): Date | undefined {
  return value == null ? undefined : new Date(String(value));
}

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
    payload: parseJson(row.payload),
    resourceId: row.resourceId == null ? undefined : String(row.resourceId),
    agentId: row.agentId == null ? undefined : String(row.agentId),
    sourceId: row.sourceId == null ? undefined : String(row.sourceId),
    dedupeKey: row.dedupeKey == null ? undefined : String(row.dedupeKey),
    coalesceKey: row.coalesceKey == null ? undefined : String(row.coalesceKey),
    coalescedCount: Number(row.coalescedCount ?? 1),
    attributes: parseJson<NotificationSignalAttributes>(row.attributes),
    createdAt: new Date(String(row.createdAt)),
    updatedAt: new Date(String(row.updatedAt)),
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
    metadata: parseJson<Record<string, unknown>>(row.metadata),
  };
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

function addArrayFilter<T extends string>(conditions: string[], args: InValue[], column: string, value?: T | T[]) {
  if (!value) return;
  const values = Array.isArray(value) ? value : [value];
  conditions.push(`"${column}" IN (${values.map(() => '?').join(', ')})`);
  args.push(...values);
}

export class NotificationsLibSQL extends NotificationsStorage {
  /** The notification feed grows unbounded. Single table, anchored on `createdAt`. */
  static override readonly retentionTables: RetentionTablesDescriptor = {
    notifications: { table: TABLE_NOTIFICATIONS, column: 'createdAt', indexed: true },
  };

  #db: LibSQLDB;
  #client: Client;
  // Set once an insert-if-absent fails for lack of the key, so the warning is logged once.
  #uniqueKeyMissing = false;

  constructor(config: LibSQLDomainConfig) {
    super();
    const client = resolveClient(config);
    this.#client = client;
    this.#db = new LibSQLDB({
      client,
      maxRetries: config.maxRetries,
      initialBackoffMs: config.initialBackoffMs,
      getLogger: () => this.logger,
    });
  }

  async init(): Promise<void> {
    await this.#db.createTable({
      tableName: TABLE_NOTIFICATIONS,
      schema: TABLE_SCHEMAS[TABLE_NOTIFICATIONS],
      compositePrimaryKey: TABLE_CONFIGS[TABLE_NOTIFICATIONS]?.compositePrimaryKey,
    });

    await this.ensureUniqueKey();

    await this.#client.batch(
      [
        {
          sql: `CREATE INDEX IF NOT EXISTS idx_notifications_thread_status_updated ON "${TABLE_NOTIFICATIONS}" ("threadId", "status", "updatedAt")`,
          args: [],
        },
        {
          sql: `CREATE INDEX IF NOT EXISTS idx_notifications_coalescing ON "${TABLE_NOTIFICATIONS}" ("threadId", "source", "kind", "status", "agentId", "resourceId", "dedupeKey", "coalesceKey")`,
          args: [],
        },
        {
          sql: `CREATE INDEX IF NOT EXISTS idx_notifications_due ON "${TABLE_NOTIFICATIONS}" ("status", "deliverAt", "summaryAt")`,
          args: [],
        },
      ],
      'write',
    );
  }

  /**
   * Tables created before the composite primary key was declared have no key.
   * SQLite cannot add a primary key in place, so enforce the same uniqueness with
   * a unique index. Tables that already have the key are skipped, since SQLite
   * would otherwise maintain a redundant second index. If duplicate rows exist
   * the index cannot be built; warn instead of blocking init.
   */
  private async ensureUniqueKey(): Promise<void> {
    const columns = await this.#client.execute(`PRAGMA table_info("${TABLE_NOTIFICATIONS}")`);
    if (columns.rows.some(row => Number(row.pk) > 0)) return;

    try {
      await this.#client.execute(
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_thread_id_unique ON "${TABLE_NOTIFICATIONS}" ("threadId", "id")`,
      );
    } catch (error) {
      this.logger?.warn?.(
        `Could not enforce unique ("threadId", "id") on ${TABLE_NOTIFICATIONS}; remove duplicate rows and restart to add it.`,
        error,
      );
    }
  }

  async dangerouslyClearAll(): Promise<void> {
    await this.#db.deleteData({ tableName: TABLE_NOTIFICATIONS });
  }

  /** Delete notifications older than the `notifications` policy's `maxAge`, batched. */
  async prune(policies: Record<string, TableRetentionPolicy>, options?: PruneOptions): Promise<PruneResult[]> {
    const targets = resolveTargets({
      policies,
      descriptor: NotificationsLibSQL.retentionTables,
      order: ['notifications'],
    });
    return runPrune({ db: this.#db, domain: 'notifications', targets, options, logger: this.logger });
  }

  async createNotification(input: CreateNotificationInput): Promise<NotificationRecord> {
    const existing = await this.findCoalescable(input);
    if (existing) {
      const now = new Date();
      const attributes = input.attributes
        ? { ...cloneValue(existing.attributes), ...cloneValue(input.attributes) }
        : cloneValue(existing.attributes);
      const metadata = input.metadata
        ? { ...cloneValue(existing.metadata), ...cloneValue(input.metadata) }
        : cloneValue(existing.metadata);
      await this.#db.update({
        tableName: TABLE_NOTIFICATIONS,
        keys: { threadId: existing.threadId, id: existing.id },
        data: {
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
      });
      const updated = await this.getNotification({ threadId: existing.threadId, id: existing.id });
      if (!updated) throw new Error(`Notification ${existing.id} was not found for thread ${existing.threadId}`);
      return updated;
    }

    const record = buildNotificationRecord(input, input.id ?? globalThis.crypto.randomUUID());

    await this.#db.insert({
      tableName: TABLE_NOTIFICATIONS,
      record: {
        ...record,
        payload: record.payload ?? null,
        attributes: record.attributes ?? null,
        metadata: record.metadata ?? null,
        resourceId: record.resourceId ?? null,
        agentId: record.agentId ?? null,
        sourceId: record.sourceId ?? null,
        dedupeKey: record.dedupeKey ?? null,
        coalesceKey: record.coalesceKey ?? null,
        deliverAt: record.deliverAt ?? null,
        summaryAt: record.summaryAt ?? null,
        deliveryReason: record.deliveryReason ?? null,
        deliveryAttempts: record.deliveryAttempts ?? 0,
      },
    });

    return record;
  }

  async listNotifications(input: ListNotificationsInput): Promise<NotificationRecord[]> {
    const order = input.order ?? 'newest';
    if (input.cursor && input.cursor.order !== order)
      throw new Error('Notification cursor order must match request order');
    const field = order === 'oldest' ? 'createdAt' : 'updatedAt';
    const direction = order === 'oldest' ? 'ASC' : 'DESC';
    const comparison = order === 'oldest' ? '>' : '<';
    const conditions = ['"threadId" = ?'];
    const args: InValue[] = [input.threadId];

    addArrayFilter(conditions, args, 'status', input.status);
    addArrayFilter(conditions, args, 'priority', input.priority);

    if (input.source) {
      conditions.push('"source" = ?');
      args.push(input.source);
    }
    if (input.resourceId) {
      conditions.push('"resourceId" = ?');
      args.push(input.resourceId);
    }
    if (input.agentId) {
      conditions.push('"agentId" = ?');
      args.push(input.agentId);
    }
    if (input.search) {
      conditions.push('(LOWER("summary") LIKE ? OR LOWER("kind") LIKE ?)');
      const search = `%${input.search.toLowerCase()}%`;
      args.push(search, search);
    }

    if (input.cursor) {
      const timestamp = (
        input.cursor.order === 'oldest' ? input.cursor.createdAt : input.cursor.updatedAt
      ).toISOString();
      conditions.push(`("${field}" ${comparison} ? OR ("${field}" = ? AND "id" COLLATE BINARY ${comparison} ?))`);
      args.push(timestamp, timestamp, input.cursor.id);
    }
    const limit = input.limit ? ' LIMIT ?' : '';
    if (input.limit) args.push(input.limit);

    const result = await this.#client.execute({
      sql: `SELECT ${buildSelectColumns(TABLE_NOTIFICATIONS)} FROM "${TABLE_NOTIFICATIONS}" WHERE ${conditions.join(' AND ')} ORDER BY "${field}" ${direction}, "id" COLLATE BINARY ${direction}${limit}`,
      args,
    });

    return (result.rows ?? []).map(row => rowToNotification(row as Record<string, unknown>));
  }

  async listDueNotifications(input: ListDueNotificationsInput): Promise<NotificationRecord[]> {
    const now = input.now.toISOString();
    const conditions = [
      '"status" = ?',
      '(("deliverAt" IS NOT NULL AND "deliverAt" <= ?) OR ("summaryAt" IS NOT NULL AND "summaryAt" <= ?))',
    ];
    const args: InValue[] = ['pending', now, now];

    if (input.agentId) {
      conditions.push('"agentId" = ?');
      args.push(input.agentId);
    }
    if (input.resourceId) {
      conditions.push('"resourceId" = ?');
      args.push(input.resourceId);
    }

    const limit = input.limit ? ' LIMIT ?' : '';
    if (input.limit) args.push(input.limit);

    const result = await this.#client.execute({
      sql: `SELECT ${buildSelectColumns(TABLE_NOTIFICATIONS)} FROM "${TABLE_NOTIFICATIONS}" WHERE ${conditions.join(' AND ')} ORDER BY CASE WHEN "deliverAt" IS NULL THEN "summaryAt" WHEN "summaryAt" IS NULL THEN "deliverAt" WHEN "deliverAt" <= "summaryAt" THEN "deliverAt" ELSE "summaryAt" END ASC, "updatedAt" ASC${limit}`,
      args,
    });

    return (result.rows ?? []).map(row => rowToNotification(row as Record<string, unknown>));
  }

  async getNotification(input: { threadId: string; id: string }): Promise<NotificationRecord | null> {
    const result = await this.#client.execute({
      sql: `SELECT ${buildSelectColumns(TABLE_NOTIFICATIONS)} FROM "${TABLE_NOTIFICATIONS}" WHERE "threadId" = ? AND "id" = ? LIMIT 1`,
      args: [input.threadId, input.id],
    });
    const row = result.rows?.[0];
    return row ? rowToNotification(row as Record<string, unknown>) : null;
  }

  async updateNotification(input: UpdateNotificationInput): Promise<NotificationRecord> {
    const existing = await this.getNotification({ threadId: input.threadId, id: input.id });
    if (!existing) {
      throw new Error(`Notification ${input.id} was not found for thread ${input.threadId}`);
    }

    const now = new Date();
    await this.#db.update({
      tableName: TABLE_NOTIFICATIONS,
      keys: { threadId: input.threadId, id: input.id },
      data: {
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
      },
    });

    const updated = await this.getNotification({ threadId: input.threadId, id: input.id });
    if (!updated) throw new Error(`Notification ${input.id} was not found for thread ${input.threadId}`);
    return updated;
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
    const assignments: Record<string, string> = { status: input.status, updatedAt: now.toISOString() };
    for (const [column, value] of Object.entries(statusTimestamp(input.status, now))) {
      assignments[column] = value.toISOString();
    }
    const setClause = Object.keys(assignments)
      .map(column => `"${column}" = ?`)
      .join(', ');

    const updated: NotificationRecord[] = [];
    // SQLite caps bind parameters per statement (999 on older builds); batch the id list.
    for (let offset = 0; offset < ids.length; offset += BULK_ID_BATCH_SIZE) {
      const batch = ids.slice(offset, offset + BULK_ID_BATCH_SIZE);
      const result = await this.#db.executeWriteOperationWithRetry(
        () =>
          withClientWriteLock(this.#client, () =>
            this.#client.execute({
              sql: `UPDATE "${TABLE_NOTIFICATIONS}" SET ${setClause} WHERE "threadId" = ? AND "id" IN (${batch.map(() => '?').join(', ')}) RETURNING ${buildSelectColumns(TABLE_NOTIFICATIONS)}`,
              args: [...Object.values(assignments), input.threadId, ...batch],
            }),
          ),
        `bulk update notification status in table ${TABLE_NOTIFICATIONS}`,
      );
      for (const row of result.rows ?? []) {
        updated.push(rowToNotification(row as Record<string, unknown>));
      }
    }
    return updated;
  }

  /**
   * Inserts with `ON CONFLICT("threadId", "id") DO NOTHING`, so racing calls create one row; the
   * `INSERT OR REPLACE` that `createNotification` uses would overwrite the winner. A conflict on
   * a `failed` row revives it with one conditional update; any other row is returned as stored.
   * Falls back to the base-class default, with one warning, when the table has no unique key on
   * those columns (old rows with duplicates kept `ensureUniqueKey` from adding it).
   *
   * The result type is inlined so this adapter's `.d.ts` stays valid against older
   * @mastra/core versions that predate the method.
   */
  override async createNotificationOnce(
    input: CreateNotificationInput & { id: string },
  ): Promise<{ record: NotificationRecord; created: boolean }> {
    if (this.#uniqueKeyMissing) return super.createNotificationOnce(input);

    // A row pruned between the conflict and the read is gone, so the insert is tried once more.
    for (let attempt = 0; attempt < 2; attempt++) {
      // Not stored, so a later `createNotification` with the same keys cannot fold into this row.
      const record = buildNotificationRecord({ ...input, dedupeKey: undefined, coalesceKey: undefined }, input.id);

      let inserted: boolean;
      try {
        inserted = await this.#db.insertIfAbsent({
          tableName: TABLE_NOTIFICATIONS,
          record,
          conflictColumns: ['threadId', 'id'],
        });
      } catch (error) {
        if (!/ON CONFLICT clause does not match/i.test(String((error as Error)?.message ?? error))) throw error;
        this.#uniqueKeyMissing = true;
        this.logger?.warn?.(
          `${TABLE_NOTIFICATIONS} has no unique key on ("threadId", "id"), so notifications sent with an ` +
            `idempotencyKey are not guaranteed to be stored once when senders race. Remove duplicate rows and restart to add it.`,
        );
        return super.createNotificationOnce(input);
      }
      if (inserted) return { record, created: true };

      const revived = await this.#reviveFailedNotification(input);
      if (revived) return { record: revived, created: true };

      const existing = await this.getNotification({ threadId: input.threadId, id: input.id });
      if (existing) return { record: existing, created: false };
    }
    throw new Error(`Notification ${input.id} could not be created for thread ${input.threadId}`);
  }

  /**
   * Set a `failed` row back to `pending` with the caller's content. The status condition makes
   * one of several racing callers win; the others get no row back. The winner reads the row with
   * `getNotification` instead of mapping a `RETURNING` row, because the Turso client keeps the
   * quotes in the names of unaliased `RETURNING` columns (`"id"` instead of `id`).
   */
  async #reviveFailedNotification(
    input: CreateNotificationInput & { id: string },
  ): Promise<NotificationRecord | undefined> {
    const statement = prepareUpdateStatement({
      tableName: TABLE_NOTIFICATIONS,
      updates: {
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
        updatedAt: new Date(),
      },
      keys: { threadId: input.threadId, id: input.id, status: 'failed' },
    });
    const result = await this.#db.executeWriteOperationWithRetry(
      () => withClientWriteLock(this.#client, () => this.#client.execute(statement)),
      `revive failed notification in table ${TABLE_NOTIFICATIONS}`,
    );
    if (result.rowsAffected === 0) return undefined;
    return (await this.getNotification({ threadId: input.threadId, id: input.id })) ?? undefined;
  }

  /**
   * One conditional `UPDATE` under the write lock: it matches only a `pending` row whose due
   * times are still the expected ones (`IS`, so `NULL` matches `NULL`). Times are compared as the
   * ISO strings every write path stores. The row is read back with `getNotification` instead of
   * `RETURNING`, because the Turso client keeps the quotes in unaliased `RETURNING` column names.
   *
   * Input and result types are inlined so this adapter's `.d.ts` stays valid against older
   * @mastra/core versions that predate the method.
   */
  override async claimNotificationSchedule(input: {
    threadId: string;
    id: string;
    expected: { deliverAt: Date | null; summaryAt: Date | null };
    next: { deliverAt: Date | null; summaryAt: Date | null };
  }): Promise<NotificationRecord | null> {
    const iso = (value: Date | null) => (value ? value.toISOString() : null);
    const result = await this.#db.executeWriteOperationWithRetry(
      () =>
        withClientWriteLock(this.#client, () =>
          this.#client.execute({
            sql: `UPDATE "${TABLE_NOTIFICATIONS}" SET "deliverAt" = ?, "summaryAt" = ?, "updatedAt" = ? WHERE "threadId" = ? AND "id" = ? AND "status" = 'pending' AND "deliverAt" IS ? AND "summaryAt" IS ?`,
            args: [
              iso(input.next.deliverAt),
              iso(input.next.summaryAt),
              new Date().toISOString(),
              input.threadId,
              input.id,
              iso(input.expected.deliverAt),
              iso(input.expected.summaryAt),
            ],
          }),
        ),
      `claim notification schedule in table ${TABLE_NOTIFICATIONS}`,
    );
    if (result.rowsAffected === 0) return null;
    return this.getNotification({ threadId: input.threadId, id: input.id });
  }

  private async findCoalescable(input: CreateNotificationInput): Promise<NotificationRecord | undefined> {
    if (!input.dedupeKey && !input.coalesceKey) return undefined;

    const agentId = input.agentId ?? null;
    const resourceId = input.resourceId ?? null;
    const dedupeKey = input.dedupeKey ?? null;
    const coalesceKey = input.coalesceKey ?? null;

    const result = await this.#client.execute({
      sql: `SELECT ${buildSelectColumns(TABLE_NOTIFICATIONS)} FROM "${TABLE_NOTIFICATIONS}" WHERE "threadId" = ? AND "source" = ? AND "kind" = ? AND "status" = ? AND (("agentId" = ?) OR ("agentId" IS NULL AND ? IS NULL)) AND (("resourceId" = ?) OR ("resourceId" IS NULL AND ? IS NULL)) AND ((? IS NOT NULL AND "dedupeKey" = ?) OR (? IS NOT NULL AND "coalesceKey" = ?)) ORDER BY "updatedAt" DESC LIMIT 1`,
      args: [
        input.threadId,
        input.source,
        input.kind,
        'pending',
        agentId,
        agentId,
        resourceId,
        resourceId,
        dedupeKey,
        dedupeKey,
        coalesceKey,
        coalesceKey,
      ],
    });

    const row = result.rows?.[0];
    return row ? rowToNotification(row as Record<string, unknown>) : undefined;
  }
}
