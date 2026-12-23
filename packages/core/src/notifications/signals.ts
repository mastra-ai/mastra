import { createHash } from 'node:crypto';

import { createSignal } from '../agent/signals';
import type { AgentSignalAttributes, CreatedAgentSignal } from '../agent/signals';
import { stripNotificationRoutingRequirement } from './routing';
import type {
  NotificationPriority,
  NotificationRecord,
  NotificationSignalMetadata,
  NotificationSummary,
  NotificationSummarySignalMetadata,
} from './types';

export function notificationSignalAttributes(notification: NotificationRecord): AgentSignalAttributes {
  return {
    ...notification.attributes,
    id: notification.id,
    source: notification.source,
    type: notification.kind,
    kind: notification.kind,
    priority: notification.priority,
    status: notification.status,
    ...(notification.coalescedCount && notification.coalescedCount > 1
      ? { coalescedCount: notification.coalescedCount }
      : {}),
  };
}

export function notificationSummaryContents(summary: NotificationSummary): string {
  const sources = Object.entries(summary.bySource)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([source, count]) => `${source}: ${count}`)
    .join(', ');
  return sources || 'No pending notifications';
}

const priorityOrder: NotificationPriority[] = ['low', 'medium', 'high', 'urgent'];

function highestPriority(byPriority: Partial<Record<NotificationPriority, number>>): NotificationPriority | undefined {
  for (let i = priorityOrder.length - 1; i >= 0; i -= 1) {
    const priority = priorityOrder[i];
    if (priority && (byPriority[priority] ?? 0) > 0) return priority;
  }
  return undefined;
}

export function notificationSignalMetadata(notification: NotificationRecord): NotificationSignalMetadata {
  return {
    signal: 'notification',
    recordId: notification.id,
    source: notification.source,
    kind: notification.kind,
    priority: notification.priority,
    status: notification.status,
    ...(notification.coalescedCount && notification.coalescedCount > 1
      ? { coalescedCount: notification.coalescedCount }
      : {}),
    ...(notification.deliveredAt ? { deliveredAt: notification.deliveredAt.toISOString() } : {}),
    ...(notification.seenAt ? { seenAt: notification.seenAt.toISOString() } : {}),
  };
}

export function notificationSummarySignalMetadata(summary: NotificationSummary): NotificationSummarySignalMetadata {
  const priority = highestPriority(summary.byPriority);
  return {
    signal: 'summary',
    pending: summary.pending,
    groups: Object.entries(summary.bySource)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([source, count]) => ({ source, count })),
    byPriority: summary.byPriority,
    notificationIds: summary.notificationIds,
    ...(priority ? { priority } : {}),
  };
}

// The ID depends only on the thread and what the model reads (record IDs are
// unique per thread, not globally). A retry with unchanged content
// reuses it, so the saved copy is overwritten instead of repeated; a same-key
// update that changed the content gets a new ID, so the model sees the new text.
// Attributes are hashed in key order and without empty values because stores may
// return them reordered, and some (MongoDB) read an `undefined` back as `null`;
// neither is rendered to the model.
function notificationSignalId(notification: NotificationRecord, attributes: AgentSignalAttributes): string {
  const sortedAttributes = Object.entries(attributes)
    .filter(([, value]) => value !== undefined && value !== null)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const hex = createHash('sha256')
    .update(JSON.stringify([notification.resourceId, notification.threadId, notification.summary, sortedAttributes]))
    .digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${((parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16)}${hex.slice(18, 20)}-${hex.slice(20, 32)}`;
}

export function createNotificationSignal(notification: NotificationRecord): CreatedAgentSignal {
  const attributes = notificationSignalAttributes(notification);
  return createSignal({
    id: notificationSignalId(notification, attributes),
    type: 'notification',
    tagName: 'notification',
    contents: notification.summary,
    attributes,
    // The routing requirement is Core's own bookkeeping, not part of the signal
    // the recipient reads.
    metadata: {
      ...stripNotificationRoutingRequirement(notification.metadata),
      notification: notificationSignalMetadata(notification),
    },
  });
}

export function createNotificationSummarySignal(summary: NotificationSummary, id?: string): CreatedAgentSignal {
  const notification = notificationSummarySignalMetadata(summary);
  return createSignal({
    id,
    type: 'notification',
    tagName: 'notification-summary',
    contents: notificationSummaryContents(summary),
    attributes: {
      pending: summary.pending,
      ...(notification.priority ? { priority: notification.priority } : {}),
    },
    metadata: { notification, notificationSummary: summary, notificationIds: summary.notificationIds },
  });
}

export function summarizeNotifications(notifications: NotificationRecord[]): NotificationSummary {
  const pendingNotifications = notifications.filter(notification => notification.status === 'pending');
  const first = pendingNotifications[0] ?? notifications[0];
  // Seed the grouping maps with null-prototype objects so source names that collide with
  // Object.prototype members (e.g. "__proto__", "constructor", "toString") are counted as
  // plain own numeric properties instead of resolving inherited lookups.
  const bySource: Record<string, number> = Object.create(null);
  const byPriority: Partial<Record<NotificationPriority, number>> = Object.create(null);
  return pendingNotifications.reduce<NotificationSummary>(
    (summary, notification) => {
      summary.pending += 1;
      summary.bySource[notification.source] = (summary.bySource[notification.source] ?? 0) + 1;
      summary.byPriority[notification.priority] = (summary.byPriority[notification.priority] ?? 0) + 1;
      summary.notificationIds.push(notification.id);
      return summary;
    },
    {
      threadId: first?.threadId ?? '',
      resourceId: first?.resourceId,
      agentId: first?.agentId,
      pending: 0,
      bySource,
      byPriority,
      notificationIds: [],
    },
  );
}
