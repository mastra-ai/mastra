import { createHash } from 'node:crypto';

/**
 * How far ahead a keyed send sets `deliverAt` on the row it inserts. Without a due time the
 * row of a sender that dies between the insert and the send is never picked up; with it the
 * dispatcher delivers that row once the guard passes. A sender that finishes clears the guard on
 * the rows it leaves `pending`. `delivered` and `discarded` rows keep it, since they are never due,
 * and a send that throws leaves it in place so the dispatcher delivers the row.
 */
export const NOTIFICATION_IDEMPOTENCY_GUARD_MS = 2 * 60 * 1000;

/**
 * Record id for a notification sent with `idempotencyKey`. The store enforces one row per
 * `(threadId, id)`, so every process that sends the same key on a thread targets one row.
 */
export function notificationIdForIdempotencyKey(idempotencyKey: string): string {
  return `idem-${createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 32)}`;
}
