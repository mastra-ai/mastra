import { StorageDomain } from '../storage/domains/base';
import type {
  ClaimNotificationScheduleInput,
  CreateNotificationInput,
  ListDueNotificationsInput,
  ListNotificationsInput,
  NotificationRecord,
  NotificationSchedule,
  NotificationStatus,
  UpdateNotificationInput,
  UpdateNotificationsStatusInput,
} from './types';

export abstract class NotificationsStorage extends StorageDomain {
  constructor() {
    super({ component: 'STORAGE', name: 'NOTIFICATIONS' });
  }

  abstract createNotification(input: CreateNotificationInput): Promise<NotificationRecord>;
  abstract listNotifications(input: ListNotificationsInput): Promise<NotificationRecord[]>;
  abstract listDueNotifications(input: ListDueNotificationsInput): Promise<NotificationRecord[]>;
  abstract getNotification(input: { threadId: string; id: string }): Promise<NotificationRecord | null>;
  abstract updateNotification(input: UpdateNotificationInput): Promise<NotificationRecord>;

  /**
   * Set the same status on many notifications of one thread.
   * Returns each updated record once — duplicate ids are collapsed and ids that do not
   * exist are skipped. Implementations must accept arbitrarily long id lists (batching
   * internally where the backend limits bind parameters).
   * Adapters should override this with a native bulk update — the default issues one
   * `updateNotification` per id (omitting any that fail) so existing adapters keep working.
   */
  async updateNotificationsStatus(input: UpdateNotificationsStatusInput): Promise<NotificationRecord[]> {
    const ids = uniqueNotificationIds(input.ids);
    const updated: NotificationRecord[] = [];
    // Bounded waves so a long id list cannot open one write per id against the adapter at once.
    for (let offset = 0; offset < ids.length; offset += FALLBACK_UPDATE_CONCURRENCY) {
      const results = await Promise.allSettled(
        ids
          .slice(offset, offset + FALLBACK_UPDATE_CONCURRENCY)
          .map(id => this.updateNotification({ threadId: input.threadId, id, status: input.status })),
      );
      for (const result of results) {
        if (result.status === 'fulfilled') updated.push(result.value);
      }
    }
    return updated;
  }

  /**
   * Insert the notification only if no row exists for `(threadId, id)`. `created` is true for
   * the one call that wrote the row; every other call gets the stored row with `created: false`.
   * A `failed` row is set back to `pending` with the caller's content, agent, resource, due times
   * and delivery reason, and its delivery history (attempts, errors, `deliveredAt`,
   * `deliveredSignalId`, `summarySignalId`) is cleared; `createdAt` stays. The call whose update
   * matched gets `created: true`. Never coalesces: `dedupeKey` and `coalesceKey` are ignored and
   * not stored, so a later `createNotification` cannot fold into the row either.
   *
   * Adapters should override this with an atomic insert-if-absent. This default, kept so
   * adapters published before it keep working, reads and then creates, so two calls that race
   * can both create. It also never revives a `failed` row, because `updateNotification` cannot
   * replace its content or clear its error fields.
   */
  async createNotificationOnce(
    input: CreateNotificationInput & { id: string },
  ): Promise<{ record: NotificationRecord; created: boolean }> {
    const existing = await this.getNotification({ threadId: input.threadId, id: input.id });
    if (existing) return { record: existing, created: false };
    const { dedupeKey: _dedupeKey, coalesceKey: _coalesceKey, ...uncoalesced } = input;
    try {
      return { record: await this.createNotification(uncoalesced), created: true };
    } catch (error) {
      // A store with a unique key rejects the loser of a race; the winner's row is the answer.
      const raced = await this.getNotification({ threadId: input.threadId, id: input.id });
      if (raced) return { record: raced, created: false };
      throw error;
    }
  }

  /**
   * Replace the schedule of a `pending` row only if its `deliverAt` and `summaryAt` still equal
   * `expected` (`null` equals a missing time). Returns the updated row, or `null` when the row is
   * gone, no longer `pending`, or was rescheduled since the caller read it. A sender and the
   * dispatcher, or two dispatchers, claim a due row this way before they send it, so only the
   * one whose claim matched sends.
   *
   * Adapters should override this with one conditional update. This default, kept so adapters
   * published before it keep working, reads, compares and then updates, so two calls that race
   * can both succeed.
   */
  async claimNotificationSchedule(input: ClaimNotificationScheduleInput): Promise<NotificationRecord | null> {
    const current = await this.getNotification({ threadId: input.threadId, id: input.id });
    if (!current || !scheduleMatches(current, input.expected)) return null;
    return this.updateNotification({
      threadId: input.threadId,
      id: input.id,
      deliverAt: input.next.deliverAt,
      summaryAt: input.next.summaryAt,
    });
  }
}

const sameTime = (stored: Date | undefined, expected: Date | null): boolean =>
  stored === undefined ? expected === null : expected !== null && stored.getTime() === expected.getTime();

/** Whether a row is `pending` and still has the schedule a claim expects. */
function scheduleMatches(record: NotificationRecord, expected: NotificationSchedule): boolean {
  return (
    record.status === 'pending' &&
    sameTime(record.deliverAt, expected.deliverAt) &&
    sameTime(record.summaryAt, expected.summaryAt)
  );
}

const FALLBACK_UPDATE_CONCURRENCY = 20;

/** Collapse duplicate ids so bulk updates touch and return each record once. */
function uniqueNotificationIds(ids: string[]): string[] {
  return Array.from(new Set(ids));
}

const cloneDate = (value?: Date) => (value ? new Date(value) : undefined);
const notificationKey = (threadId: string, id: string) => `${threadId}\0${id}`;
const cloneValue = <T>(value: T | undefined): T | undefined =>
  value === undefined ? undefined : structuredClone(value);

const cloneRecord = (record: NotificationRecord): NotificationRecord => ({
  ...record,
  createdAt: new Date(record.createdAt),
  updatedAt: new Date(record.updatedAt),
  deliveredAt: cloneDate(record.deliveredAt),
  seenAt: cloneDate(record.seenAt),
  dismissedAt: cloneDate(record.dismissedAt),
  archivedAt: cloneDate(record.archivedAt),
  discardedAt: cloneDate(record.discardedAt),
  deliverAt: cloneDate(record.deliverAt),
  summaryAt: cloneDate(record.summaryAt),
  lastDeliveryAttemptAt: cloneDate(record.lastDeliveryAttemptAt),
  payload: cloneValue(record.payload),
  attributes: cloneValue(record.attributes),
  metadata: cloneValue(record.metadata),
});

const statusTimestamp = (status: NotificationStatus, now: Date) => {
  if (status === 'delivered') return { deliveredAt: now };
  if (status === 'seen') return { seenAt: now };
  if (status === 'dismissed') return { dismissedAt: now };
  if (status === 'archived') return { archivedAt: now };
  if (status === 'discarded') return { discardedAt: now };
  return {};
};

const valueMatches = <T extends string>(value: T, filter?: T | T[]) => {
  if (!filter) return true;
  return Array.isArray(filter) ? filter.includes(value) : value === filter;
};

const dueTime = (record: NotificationRecord): number => {
  const deliverAt = record.deliverAt?.getTime();
  const summaryAt = record.summaryAt?.getTime();
  if (deliverAt !== undefined && summaryAt !== undefined) return Math.min(deliverAt, summaryAt);
  return deliverAt ?? summaryAt ?? Number.POSITIVE_INFINITY;
};

export class InMemoryNotificationsStorage extends NotificationsStorage {
  #notifications = new Map<string, NotificationRecord>();

  async createNotification(input: CreateNotificationInput): Promise<NotificationRecord> {
    const existing = this.findCoalescable(input);
    if (existing) {
      const now = new Date();
      const next: NotificationRecord = {
        ...existing,
        summary: input.summary,
        payload: cloneValue(input.payload ?? existing.payload),
        priority: input.priority ?? existing.priority,
        attributes: input.attributes
          ? { ...cloneValue(existing.attributes), ...cloneValue(input.attributes) }
          : cloneValue(existing.attributes),
        updatedAt: now,
        deliverAt: input.deliverAt ?? existing.deliverAt,
        summaryAt: input.summaryAt ?? existing.summaryAt,
        deliveryReason: input.deliveryReason ?? existing.deliveryReason,
        coalescedCount: (existing.coalescedCount ?? 1) + 1,
        metadata: input.metadata
          ? { ...cloneValue(existing.metadata), ...cloneValue(input.metadata) }
          : cloneValue(existing.metadata),
      };
      this.#notifications.set(notificationKey(next.threadId, next.id), next);
      return cloneRecord(next);
    }

    const now = input.createdAt ?? new Date();
    const record: NotificationRecord = {
      id: input.id ?? globalThis.crypto.randomUUID(),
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
    this.#notifications.set(notificationKey(record.threadId, record.id), record);
    return cloneRecord(record);
  }

  async listNotifications(input: ListNotificationsInput): Promise<NotificationRecord[]> {
    const order = input.order ?? 'newest';
    if (input.cursor && input.cursor.order !== order)
      throw new Error('Notification cursor order must match request order');
    const field = order === 'oldest' ? 'createdAt' : 'updatedAt';
    const direction = order === 'oldest' ? 1 : -1;
    const search = input.search?.toLowerCase();
    const results = [...this.#notifications.values()]
      .filter(record => record.threadId === input.threadId)
      .filter(record => valueMatches(record.status, input.status))
      .filter(record => valueMatches(record.priority, input.priority))
      .filter(record => !input.source || record.source === input.source)
      .filter(record => !input.resourceId || record.resourceId === input.resourceId)
      .filter(record => !input.agentId || record.agentId === input.agentId)
      .filter(
        record =>
          !search ||
          record.summary.toLowerCase().includes(search) ||
          record.kind.toLowerCase().includes(search) ||
          record.source.toLowerCase().includes(search),
      )
      .filter(record => {
        if (!input.cursor) return true;
        const boundary = input.cursor.order === 'oldest' ? input.cursor.createdAt : input.cursor.updatedAt;
        const delta = record[field].getTime() - boundary.getTime();
        return direction * (delta || Buffer.compare(Buffer.from(record.id), Buffer.from(input.cursor.id))) > 0;
      })
      .sort(
        (a, b) =>
          direction * (a[field].getTime() - b[field].getTime() || Buffer.compare(Buffer.from(a.id), Buffer.from(b.id))),
      );
    return results.slice(0, input.limit ?? results.length).map(cloneRecord);
  }

  async listDueNotifications(input: ListDueNotificationsInput): Promise<NotificationRecord[]> {
    const now = input.now.getTime();
    const results = [...this.#notifications.values()]
      .filter(record => record.status === 'pending')
      .filter(record => !input.agentId || record.agentId === input.agentId)
      .filter(record => !input.resourceId || record.resourceId === input.resourceId)
      .filter(record => dueTime(record) <= now)
      .sort((a, b) => dueTime(a) - dueTime(b) || a.updatedAt.getTime() - b.updatedAt.getTime());
    return results.slice(0, input.limit ?? results.length).map(cloneRecord);
  }

  async getNotification(input: { threadId: string; id: string }): Promise<NotificationRecord | null> {
    const record = this.#notifications.get(notificationKey(input.threadId, input.id));
    if (!record) return null;
    return cloneRecord(record);
  }

  async updateNotification(input: UpdateNotificationInput): Promise<NotificationRecord> {
    const existing = this.#notifications.get(notificationKey(input.threadId, input.id));
    if (!existing) {
      throw new Error(`Notification ${input.id} was not found for thread ${input.threadId}`);
    }
    const now = new Date();
    const next: NotificationRecord = {
      ...existing,
      ...(input.status ? { status: input.status, ...statusTimestamp(input.status, now) } : {}),
      ...(input.summary !== undefined ? { summary: input.summary } : {}),
      ...(input.payload !== undefined ? { payload: cloneValue(input.payload) } : {}),
      ...(input.attributes !== undefined ? { attributes: cloneValue(input.attributes) } : {}),
      ...(input.metadata !== undefined ? { metadata: cloneValue(input.metadata) } : {}),
      ...(input.deliverAt !== undefined ? { deliverAt: input.deliverAt ?? undefined } : {}),
      ...(input.summaryAt !== undefined ? { summaryAt: input.summaryAt ?? undefined } : {}),
      ...(input.deliveryReason !== undefined ? { deliveryReason: input.deliveryReason } : {}),
      ...(input.deliveryAttempts !== undefined ? { deliveryAttempts: input.deliveryAttempts } : {}),
      ...(input.lastDeliveryAttemptAt !== undefined ? { lastDeliveryAttemptAt: input.lastDeliveryAttemptAt } : {}),
      ...(input.lastDeliveryError !== undefined ? { lastDeliveryError: input.lastDeliveryError } : {}),
      ...(input.deliveredSignalId !== undefined ? { deliveredSignalId: input.deliveredSignalId } : {}),
      ...(input.summarySignalId !== undefined ? { summarySignalId: input.summarySignalId } : {}),
      updatedAt: now,
    };
    this.#notifications.set(notificationKey(next.threadId, next.id), next);
    return cloneRecord(next);
  }

  override async updateNotificationsStatus(input: UpdateNotificationsStatusInput): Promise<NotificationRecord[]> {
    const now = new Date();
    const updated: NotificationRecord[] = [];
    for (const id of uniqueNotificationIds(input.ids)) {
      const existing = this.#notifications.get(notificationKey(input.threadId, id));
      if (!existing) continue;
      const next: NotificationRecord = {
        ...existing,
        status: input.status,
        ...statusTimestamp(input.status, now),
        updatedAt: now,
      };
      this.#notifications.set(notificationKey(next.threadId, next.id), next);
      updated.push(cloneRecord(next));
    }
    return updated;
  }

  /**
   * Check and write happen in one synchronous step, so concurrent calls in this process cannot
   * both create the row.
   */
  override async createNotificationOnce(
    input: CreateNotificationInput & { id: string },
  ): Promise<{ record: NotificationRecord; created: boolean }> {
    const key = notificationKey(input.threadId, input.id);
    const existing = this.#notifications.get(key);
    if (!existing) {
      const { dedupeKey: _dedupeKey, coalesceKey: _coalesceKey, ...uncoalesced } = input;
      return { record: await this.createNotification(uncoalesced), created: true };
    }
    if (existing.status !== 'failed') return { record: cloneRecord(existing), created: false };
    const revived: NotificationRecord = {
      ...existing,
      source: input.source,
      kind: input.kind,
      summary: input.summary,
      priority: input.priority ?? 'medium',
      payload: cloneValue(input.payload),
      sourceId: input.sourceId,
      attributes: cloneValue(input.attributes),
      metadata: cloneValue(input.metadata),
      deliverAt: input.deliverAt,
      status: 'pending',
      deliveryAttempts: 0,
      lastDeliveryError: undefined,
      lastDeliveryAttemptAt: undefined,
      deliveredAt: undefined,
      summaryAt: input.summaryAt,
      summarySignalId: undefined,
      agentId: input.agentId,
      resourceId: input.resourceId,
      deliveryReason: input.deliveryReason,
      deliveredSignalId: undefined,
      updatedAt: new Date(),
    };
    this.#notifications.set(key, revived);
    return { record: cloneRecord(revived), created: true };
  }

  /** Compare and set in one synchronous step, so concurrent claims in this process match once. */
  override async claimNotificationSchedule(input: ClaimNotificationScheduleInput): Promise<NotificationRecord | null> {
    const key = notificationKey(input.threadId, input.id);
    const existing = this.#notifications.get(key);
    if (!existing || !scheduleMatches(existing, input.expected)) return null;
    const claimed: NotificationRecord = {
      ...existing,
      deliverAt: input.next.deliverAt ?? undefined,
      summaryAt: input.next.summaryAt ?? undefined,
      updatedAt: new Date(),
    };
    this.#notifications.set(key, claimed);
    return cloneRecord(claimed);
  }

  async dangerouslyClearAll(): Promise<void> {
    this.#notifications.clear();
  }

  private findCoalescable(input: CreateNotificationInput): NotificationRecord | undefined {
    if (!input.dedupeKey && !input.coalesceKey) return undefined;
    return [...this.#notifications.values()].find(record => {
      if (
        record.threadId !== input.threadId ||
        record.source !== input.source ||
        record.kind !== input.kind ||
        record.status !== 'pending'
      )
        return false;
      if (record.agentId !== input.agentId || record.resourceId !== input.resourceId) return false;
      return Boolean(
        (input.dedupeKey && record.dedupeKey === input.dedupeKey) ||
        (input.coalesceKey && record.coalesceKey === input.coalesceKey),
      );
    });
  }
}
