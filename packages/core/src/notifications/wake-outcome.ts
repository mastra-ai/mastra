import type { SendAgentSignalAccepted } from '../agent/types';
import type { Mastra } from '../mastra';
import { resolveDeliveryFailureUpdate } from './delivery-policy';
import type { NotificationsStorage } from './storage';
import type { NotificationRecord } from './types';

/**
 * A notification is marked `delivered` as soon as the run it woke is accepted,
 * which is before the model has read it. If that run fails before any model
 * step finishes, the model never saw the notification and nothing would start
 * another run for it. Watch the woken run and, in that case, put the
 * notification back in the dispatch queue as a failed attempt.
 *
 * A canceled run is left delivered. A user Stop can't be told apart from other
 * aborts (shutdown, lease loss), and a Stop must not start a new run. The
 * saved signal stays in the thread for the next turn.
 * The retry's signal ID comes from its content: an unchanged retry overwrites the
 * copy saved by the failed wake, and a same-key update made while the record was
 * queued is sent as a new signal so the model sees the new text.
 *
 * Only a `wake` carries the run's output. A signal that joined an active run or
 * was acknowledged by a remote owner (`deliver`) can't be observed here.
 */
export function requeueNotificationIfWakeFails({
  mastra,
  storage,
  record,
  signalId,
  accepted,
}: {
  mastra?: Mastra;
  storage: NotificationsStorage;
  /** The record returned by the delivery write, so it comes from the writer. */
  record: NotificationRecord;
  signalId: string;
  accepted: SendAgentSignalAccepted<any>;
}): void {
  if (accepted.action !== 'wake' || typeof accepted.output?._waitUntilFinished !== 'function') return;
  const output = accepted.output;

  void (async () => {
    await output._waitUntilFinished();
    if (output.status !== 'failed') return;
    // A finished model step may already have acted on the notification;
    // delivering it again could repeat those actions.
    if (output._hasFinishedModelStep()) return;

    // Back off if the record was since read through the inbox or redelivered.
    // The delivery write already happened, so a `pending` or missing record here
    // is a lagging read replica, not a newer state: fall back to the record that
    // write returned rather than dropping the retry.
    const reread = await storage.getNotification({ threadId: record.threadId, id: record.id });
    if (reread && reread.status !== 'pending') {
      if (reread.status !== 'delivered' || reread.deliveredSignalId !== signalId) return;
    }

    // This check and the write below aren't atomic, so an inbox read, dismiss or
    // archive landing in between is overwritten. The worst case is one extra
    // delivery (or a `failed` status on the last attempt), the same outcomes the
    // dispatcher's own read-then-write gap already allows when it marks a
    // notification delivered. A lagging read replica can widen that gap.
    const now = new Date();
    const failure = resolveDeliveryFailureUpdate(record);
    const lastDeliveryError = output.error?.message ?? 'Woken run failed before the model read the notification';
    const updated = await storage.updateNotification({
      id: record.id,
      threadId: record.threadId,
      ...(failure.status === 'failed' ? {} : { status: 'pending' as const, deliverAt: now }),
      ...failure,
      lastDeliveryAttemptAt: now,
      lastDeliveryError,
    });
    if (updated.status === 'pending') await mastra?.__ensureNotificationDispatchReady();
  })().catch(error => {
    mastra?.getLogger()?.warn(`Failed to requeue notification ${record.id} after its woken run ended early`, { error });
  });
}
