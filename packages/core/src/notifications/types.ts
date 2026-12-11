import type { AgentExecutionOptions } from '../agent/agent.types';

export type NotificationPriority = 'low' | 'medium' | 'high' | 'urgent';

export type NotificationStatus = 'pending' | 'delivered' | 'seen' | 'dismissed' | 'archived' | 'discarded' | 'failed';

export type NotificationSignalAttributes = Record<string, string | number | boolean | null | undefined>;

export type NotificationSignalMetadata = {
  signal: 'notification';
  recordId: string;
  source: string;
  kind: string;
  priority: NotificationPriority;
  status: NotificationStatus;
  coalescedCount?: number;
  deliveredAt?: string;
  seenAt?: string;
};

export type NotificationSummarySignalMetadata = {
  signal: 'summary';
  pending: number;
  groups: Array<{ source: string; count: number }>;
  byPriority: Partial<Record<NotificationPriority, number>>;
  notificationIds: string[];
  priority?: NotificationPriority;
};

export type NotificationRecord = {
  id: string;
  threadId: string;
  source: string;
  kind: string;
  priority: NotificationPriority;
  status: NotificationStatus;
  summary: string;
  payload?: unknown;
  resourceId?: string;
  agentId?: string;
  sourceId?: string;
  dedupeKey?: string;
  coalesceKey?: string;
  coalescedCount?: number;
  attributes?: NotificationSignalAttributes;
  createdAt: Date;
  updatedAt: Date;
  deliveredAt?: Date;
  seenAt?: Date;
  dismissedAt?: Date;
  archivedAt?: Date;
  discardedAt?: Date;
  deliverAt?: Date;
  summaryAt?: Date;
  deliveryReason?: string;
  deliveryAttempts?: number;
  lastDeliveryAttemptAt?: Date;
  lastDeliveryError?: string;
  deliveredSignalId?: string;
  summarySignalId?: string;
  metadata?: Record<string, unknown>;
};

export type SendNotificationSignalInput = {
  source: string;
  kind: string;
  summary: string;
  priority?: NotificationPriority;
  payload?: unknown;
  sourceId?: string;
  dedupeKey?: string;
  coalesceKey?: string;
  /**
   * Stores one record per thread for this key. While that record is in any status other than
   * `failed`, a later send with the same key is not stored or delivered again and returns the
   * stored record with `duplicate: true`. A send whose record ended `failed` replaces its content
   * and handles it again, on a store that implements `createNotificationOnce`; an adapter
   * published before that method returns the `failed` record as a duplicate. Unique per thread,
   * so namespace it (for example `billing:invoice-paid:<invoice id>`). Cannot be combined with
   * `dedupeKey` or `coalesceKey`.
   * The delivery policy runs for every send, including one that turns out to be a duplicate, so
   * any side effect of the policy happens for duplicates too.
   */
  idempotencyKey?: string;
  attributes?: NotificationSignalAttributes;
  metadata?: Record<string, unknown>;
};

// The store never receives `idempotencyKey`: core turns it into the record id.
export type CreateNotificationInput = Omit<SendNotificationSignalInput, 'idempotencyKey'> & {
  id?: string;
  threadId: string;
  resourceId?: string;
  agentId?: string;
  deliverAt?: Date;
  summaryAt?: Date;
  deliveryReason?: string;
  createdAt?: Date;
};

export type ListNotificationsInput = {
  threadId: string;
  status?: NotificationStatus | NotificationStatus[];
  priority?: NotificationPriority | NotificationPriority[];
  source?: string;
  resourceId?: string;
  agentId?: string;
  search?: string;
  limit?: number;
  /** Defaults to newest: updatedAt/ID descending. Oldest uses createdAt/ID ascending. IDs use binary ordering. */
  order?: 'oldest' | 'newest';
  /** Continue strictly after this boundary. Its order must match the requested order (default newest), or the read throws. */
  cursor?: { order: 'oldest'; createdAt: Date; id: string } | { order: 'newest'; updatedAt: Date; id: string };
};

export type ListDueNotificationsInput = {
  now: Date;
  limit?: number;
  agentId?: string;
  resourceId?: string;
};

export type UpdateNotificationInput = {
  id: string;
  threadId: string;
  status?: NotificationStatus;
  summary?: string;
  payload?: unknown;
  attributes?: NotificationSignalAttributes;
  metadata?: Record<string, unknown>;
  deliverAt?: Date | null;
  summaryAt?: Date | null;
  deliveryReason?: string;
  deliveryAttempts?: number;
  lastDeliveryAttemptAt?: Date;
  lastDeliveryError?: string;
  deliveredSignalId?: string;
  summarySignalId?: string;
};

/** The due times of a notification. `null` means the row has no such time. */
export type NotificationSchedule = {
  deliverAt: Date | null;
  summaryAt: Date | null;
};

export type ClaimNotificationScheduleInput = {
  threadId: string;
  id: string;
  /** The schedule the caller read. The claim matches only a `pending` row that still has it. */
  expected: NotificationSchedule;
  /** The schedule the row gets when the claim matches. */
  next: NotificationSchedule;
};

export type UpdateNotificationsStatusInput = {
  threadId: string;
  ids: string[];
  status: NotificationStatus;
};

export type NotificationSummary = {
  threadId: string;
  resourceId?: string;
  agentId?: string;
  pending: number;
  bySource: Record<string, number>;
  byPriority: Partial<Record<NotificationPriority, number>>;
  notificationIds: string[];
};

export type NotificationDeliveryThreadState = 'active' | 'idle';

export type NotificationDeliveryAction = 'deliver' | 'queue' | 'defer' | 'summarize' | 'persist' | 'discard';

export type NotificationDeliveryDecision = {
  action: NotificationDeliveryAction;
  deliverAt?: Date;
  summaryAt?: Date;
  reason?: string;
  /**
   * Stream options attached to the delivery when it wakes an idle thread.
   * Resolved by the delivery policy at delivery time, so a deferred or
   * summarized notification dispatched long after the original send still
   * carries the request context (e.g. model selection) the woken thread
   * needs to start a run.
   */
  streamOptions?: AgentExecutionOptions<unknown>;
  /**
   * Delivery time only: leave the notification pending, without counting a
   * delivery attempt, so another process's dispatcher delivers it. For a
   * process that shares the notification store but cannot run the target
   * thread itself. Ignored when the notification is first sent.
   */
  hold?: boolean;
};
