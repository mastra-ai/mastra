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
  record: Pick<NotificationRecord, 'id' | 'threadId'>;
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

    const current = await storage.getNotification({ threadId: record.threadId, id: record.id });
    // Only undo the delivery this wake made: leave records that were since
    // read through the inbox or redelivered alone.
    if (current?.status !== 'delivered' || current.deliveredSignalId !== signalId) return;

    const now = new Date();
    const failure = resolveDeliveryFailureUpdate(current);
    const lastDeliveryError = output.error?.message ?? 'Woken run failed before the model read the notification';
    if (storage.supportsConditionalUpdate) {
      // The status and signal ID are checked again as part of the write, so an
      // inbox read that lands after the check above is never overwritten.
      const updated = await storage.updateNotification({
        id: current.id,
        threadId: current.threadId,
        ...(failure.status === 'failed' ? {} : { status: 'pending' as const, deliverAt: now }),
        ...failure,
        lastDeliveryAttemptAt: now,
        lastDeliveryError,
        ifMatch: { status: 'delivered', deliveredSignalId: signalId },
      });
      if (updated.status === 'pending') await mastra?.__ensureNotificationDispatchReady();
      return;
    }
    if (failure.status === 'failed') {
      // Out of attempts. Without a conditional write, record the attempt but
      // leave the status alone: an inbox read that lands after the check above
      // must stay `seen` rather than be overwritten with `failed`.
      await storage.updateNotification({
        id: current.id,
        threadId: current.threadId,
        deliveryAttempts: failure.deliveryAttempts,
        lastDeliveryAttemptAt: now,
        lastDeliveryError,
      });
      return;
    }
    // Without a conditional write, a concurrent inbox read can be overwritten
    // here; the cost is one redundant resend of a notification already read.
    await storage.updateNotification({
      id: current.id,
      threadId: current.threadId,
      status: 'pending',
      deliverAt: now,
      ...failure,
      lastDeliveryAttemptAt: now,
      lastDeliveryError,
    });
    await mastra?.__ensureNotificationDispatchReady();
  })().catch(error => {
    mastra?.getLogger()?.warn(`Failed to requeue notification ${record.id} after its woken run ended early`, { error });
  });
}
