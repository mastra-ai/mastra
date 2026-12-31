import type { NotificationRecord } from '@mastra/core/notifications';

/**
 * Notification `metadata` key for the earliest time a sender wants the
 * notification delivered, as an ISO string. A send has no `deliverAt` input,
 * so a sender that must not be delivered yet (a rate-limited Factory message)
 * asks through metadata, and the code agent's delivery policy defers it.
 */
export const NOTIFICATION_NOT_BEFORE_METADATA_KEY = 'mastracodeNotBefore';

/** The not-before time a record's metadata asks for, or undefined when it names none or an unreadable one. */
export function readNotificationNotBefore(metadata: NotificationRecord['metadata']): Date | undefined {
  const stored = metadata?.[NOTIFICATION_NOT_BEFORE_METADATA_KEY];
  if (typeof stored !== 'string') return undefined;
  const at = new Date(stored);
  return Number.isNaN(at.getTime()) ? undefined : at;
}
