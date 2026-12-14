import { createHash } from 'node:crypto';

/**
 * Record id for a notification sent with `idempotencyKey`. The store enforces one row per
 * `(threadId, id)`, so every process that sends the same key on a thread targets one row.
 */
export function notificationIdForIdempotencyKey(idempotencyKey: string): string {
  return `idem-${createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 32)}`;
}
