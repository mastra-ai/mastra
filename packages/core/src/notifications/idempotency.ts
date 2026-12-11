import { createHash } from 'node:crypto';

import type {
  NotificationDeliveryDecision,
  NotificationPriority,
  NotificationRecord,
  NotificationSchedule,
} from './types';

/**
 * How far ahead a keyed send sets the due time of a row whose delivery decision makes the sender
 * send right away (`deliverAt` for `deliver` and `queue`, `summaryAt` for a summary emitted now).
 * Without it the row of a sender that dies between the insert and the send is never picked up;
 * with it the dispatcher finishes that send once the guard passes. A sender that finishes clears
 * the guard on the rows it leaves `pending`. `delivered` rows keep it, since they are never due,
 * and a send that throws leaves it in place so the dispatcher delivers the row.
 *
 * It is also how long a claim on a due row lasts (`claimNotificationSchedule`). A sender or
 * dispatcher that takes longer than this to send can see the row sent again, and one that dies
 * after sending and before its `delivered` write sends the row again once the claim expires.
 */
export const NOTIFICATION_IDEMPOTENCY_GUARD_MS = 2 * 60 * 1000;

/**
 * Record id for a notification sent with `idempotencyKey`. The store enforces one row per
 * `(threadId, id)`, so every process that sends the same key on a thread targets one row.
 */
export function notificationIdForIdempotencyKey(idempotencyKey: string): string {
  return `idem-${createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 32)}`;
}

/**
 * Whether a `summarize` decision emits its summary during the send itself. The send path uses it
 * to pick the branch, and a keyed send to pick the times its row is inserted with, so both agree.
 */
export function emitsNotificationSummaryNow(
  decision: NotificationDeliveryDecision,
  priority: NotificationPriority,
  now: Date,
): boolean {
  return Boolean(
    decision.action === 'summarize' &&
    decision.summaryAt &&
    decision.summaryAt.getTime() <= now.getTime() &&
    (priority === 'medium' || (priority === 'high' && decision.deliverAt)),
  );
}

/**
 * The schedule a sender claims a keyed row with before acting on it, or `undefined` when the row
 * needs no claim. Every guard, and every time that is already due, moves to a fresh guard: the
 * dispatcher could act on those, so the sender must take them first, and the fresh guard covers
 * the time its branch takes. A later time a decision chose stays, since no dispatcher acts on it,
 * except a `deliverAt` behind a summary the sender is about to send: one that would come due
 * before the fresh guard is held at that guard, so no dispatch pass sends the full notification
 * while the summary is in flight. The sender puts it back once the summary is handled.
 */
export function claimedKeyedSchedule(
  record: Pick<NotificationRecord, 'deliverAt' | 'summaryAt'>,
  deliverAtIsGuard: boolean,
  summaryAtIsGuard: boolean,
  now: Date,
): NotificationSchedule | undefined {
  const fresh = new Date(now.getTime() + NOTIFICATION_IDEMPOTENCY_GUARD_MS);
  let claims = false;
  const next = (value: Date | undefined, isGuard: boolean): Date | null => {
    if (!value) return null;
    if (!isGuard && value.getTime() > now.getTime()) return value;
    claims = true;
    return fresh;
  };
  const holdsBehindSummary =
    summaryAtIsGuard && record.deliverAt !== undefined && record.deliverAt.getTime() < fresh.getTime();
  const schedule = {
    deliverAt: next(record.deliverAt, deliverAtIsGuard || holdsBehindSummary),
    summaryAt: next(record.summaryAt, summaryAtIsGuard),
  };
  return claims ? schedule : undefined;
}

/**
 * Due times a keyed row is inserted with, chosen from the delivery decision already made, so a
 * sender that dies after the insert leaves a row the dispatcher finishes as that decision said.
 * Work the sender does right away gets the guard, and a later schedule is stored as decided.
 * `persist` and `discard` store no time, and the send path writes the rest. A failed policy
 * (no decision) is due at `now`, the time the send path would write one step later, so a sender
 * that dies in between does not leave a row that is never due and blocks the key.
 */
export function keyedNotificationDueTimes(
  decision: NotificationDeliveryDecision | undefined,
  priority: NotificationPriority,
  now: Date,
): { deliverAt?: Date; summaryAt?: Date } {
  if (!decision) return { deliverAt: now };
  if (decision.action === 'persist' || decision.action === 'discard') return {};
  const guard = new Date(Date.now() + NOTIFICATION_IDEMPOTENCY_GUARD_MS);
  if (decision.action === 'deliver' || decision.action === 'queue') return { deliverAt: guard };
  if (emitsNotificationSummaryNow(decision, priority, now)) {
    // The full delivery waits for the first summary: due no earlier than the summary guard, so a
    // dispatch pass or a dead sender's row sends the summary first. The send restores the
    // decision's `deliverAt` once the summary is handled.
    if (!decision.deliverAt) return { summaryAt: guard };
    return {
      summaryAt: guard,
      deliverAt: decision.deliverAt.getTime() > guard.getTime() ? decision.deliverAt : guard,
    };
  }
  return {
    ...(decision.deliverAt ? { deliverAt: decision.deliverAt } : {}),
    ...(decision.summaryAt ? { summaryAt: decision.summaryAt } : {}),
  };
}
