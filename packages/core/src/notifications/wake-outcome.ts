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

    // Without a conditional write, an inbox read, dismiss or archive landing
    // before the write below would be overwritten. Leave such stores as they
    // were before this retry existed.
    if (!storage.supportsConditionalUpdate) return;

    const now = new Date();
    const failure = resolveDeliveryFailureUpdate(record);
    const lastDeliveryError = output.error?.message ?? 'Woken run failed before the model read the notification';
    // `record` is what the delivery write returned, so it comes from the writer
    // rather than a possibly lagging read replica. The write only applies while
    // this wake's delivery is still current: a record since read through the
    // inbox or redelivered under another signal is left alone.
    const updated = await storage.updateNotification({
      id: record.id,
      threadId: record.threadId,
      ...(failure.status === 'failed' ? {} : { status: 'pending' as const, deliverAt: now }),
      ...failure,
      lastDeliveryAttemptAt: now,
      lastDeliveryError,
      ifMatch: { status: 'delivered', deliveredSignalId: signalId },
    });
    if (updated.status === 'pending') await mastra?.__ensureNotificationDispatchReady();
  })().catch(error => {
    mastra?.getLogger()?.warn(`Failed to requeue notification ${record.id} after its woken run ended early`, { error });
  });
}
