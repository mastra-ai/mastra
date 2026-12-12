import { randomUUID } from 'node:crypto';
import type { MastraStorage, NotificationsStorage } from '@mastra/core/storage';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

export interface NotificationsTestOptions {
  storage: MastraStorage;
  /** A second instance on the same database, standing in for another process. */
  peerStorage?: MastraStorage;
}

const notificationInput = (threadId: string, id: string, summary = 'Build finished') => ({
  id,
  threadId,
  resourceId: 'notifications-resource',
  agentId: 'notifications-agent',
  source: 'ci',
  kind: 'build',
  summary,
  priority: 'medium' as const,
});

export function createNotificationsTests({ storage, peerStorage }: NotificationsTestOptions) {
  let notifications: NotificationsStorage | undefined;
  let peerNotifications: NotificationsStorage | undefined;

  beforeAll(async () => {
    // Domain optional: adapters without notifications skip the suite.
    notifications = await storage.getStore('notifications');
    peerNotifications = (await peerStorage?.getStore('notifications')) ?? notifications;
  });

  describe('Notifications createNotificationOnce', () => {
    // createTestSuite's afterAll does not clear notifications.
    beforeEach(async () => {
      await notifications?.dangerouslyClearAll();
    });

    it('stores one row when twenty senders race on one id', async () => {
      if (!notifications || !peerNotifications) return;
      const threadId = `thread-${randomUUID()}`;
      const stores = [notifications, peerNotifications];

      const results = await Promise.all(
        Array.from({ length: 20 }, (_, index) =>
          stores[index % 2]!.createNotificationOnce(notificationInput(threadId, 'idem-race', `attempt ${index}`)),
        ),
      );

      expect(results.filter(result => result.created)).toHaveLength(1);
      expect(new Set(results.map(result => result.record.id))).toEqual(new Set(['idem-race']));
      const rows = await notifications.listNotifications({ threadId });
      expect(rows).toHaveLength(1);
      expect(rows[0]!.summary).toBe(results.find(result => result.created)!.record.summary);
    });

    it('stores the same id once per thread', async () => {
      if (!notifications) return;
      const threadA = `thread-${randomUUID()}`;
      const threadB = `thread-${randomUUID()}`;

      const first = await notifications.createNotificationOnce(notificationInput(threadA, 'idem-shared'));
      const second = await notifications.createNotificationOnce(notificationInput(threadB, 'idem-shared'));

      expect([first.created, second.created]).toEqual([true, true]);
      expect(await notifications.listNotifications({ threadId: threadA })).toHaveLength(1);
      expect(await notifications.listNotifications({ threadId: threadB })).toHaveLength(1);
    });

    it.each(['delivered', 'seen', 'dismissed', 'archived', 'discarded'] as const)(
      'leaves a %s row as it was',
      async status => {
        if (!notifications) return;
        const threadId = `thread-${randomUUID()}`;
        await notifications.createNotificationOnce(notificationInput(threadId, 'idem-settled', 'First report'));
        const before = await notifications.updateNotification({ threadId, id: 'idem-settled', status });

        const result = await notifications.createNotificationOnce(
          notificationInput(threadId, 'idem-settled', 'Second report'),
        );

        expect(result.created).toBe(false);
        expect(result.record.status).toBe(status);
        expect(result.record.summary).toBe('First report');
        const after = await notifications.getNotification({ threadId, id: 'idem-settled' });
        expect(after?.status).toBe(status);
        expect(after?.summary).toBe('First report');
        expect(after?.updatedAt.getTime()).toBe(before.updatedAt.getTime());
      },
    );

    it('sends a failed row again with the new content, once across racing senders', async () => {
      if (!notifications || !peerNotifications) return;
      const threadId = `thread-${randomUUID()}`;
      const createdAt = new Date('2026-01-02T03:04:05.000Z');
      await notifications.createNotificationOnce({
        ...notificationInput(threadId, 'idem-failed', 'First report'),
        createdAt,
      });
      // A wake that stored the signal and then failed leaves delivery traces on a failed row.
      await notifications.updateNotification({
        threadId,
        id: 'idem-failed',
        status: 'delivered',
        deliveredSignalId: 'signal-1',
      });
      const failNotification = () =>
        notifications!.updateNotification({
          threadId,
          id: 'idem-failed',
          status: 'failed',
          deliveryAttempts: 5,
          lastDeliveryAttemptAt: new Date(),
          lastDeliveryError: 'thread unavailable',
          summaryAt: new Date(),
          summarySignalId: 'summary-1',
          deliveryReason: 'idle-medium',
        });
      const failed = await failNotification();
      expect(failed.deliveredAt).toBeInstanceOf(Date);

      const deliverAt = new Date('2030-01-02T03:04:05.000Z');
      const revived = await notifications.createNotificationOnce({
        ...notificationInput(threadId, 'idem-failed', 'Second report'),
        // Another sender: a deferred delivery must resolve its agent, and a dispatch pass scoped
        // to its resource must find the row.
        agentId: 'notifications-agent-2',
        resourceId: 'notifications-resource-2',
        source: 'ci-retry',
        kind: 'deploy',
        priority: 'high',
        payload: { attempt: 2 },
        sourceId: 'build-2',
        attributes: { attempt: 2 },
        metadata: { origin: 'retry' },
        deliverAt,
      });

      expect(revived.created).toBe(true);
      const stored = await notifications.getNotification({ threadId, id: 'idem-failed' });
      for (const record of [revived.record, stored]) {
        expect(record).toMatchObject({
          status: 'pending',
          source: 'ci-retry',
          summary: 'Second report',
          kind: 'deploy',
          priority: 'high',
          payload: { attempt: 2 },
          sourceId: 'build-2',
          attributes: { attempt: 2 },
          metadata: { origin: 'retry' },
          deliveryAttempts: 0,
          agentId: 'notifications-agent-2',
          resourceId: 'notifications-resource-2',
        });
        // A failed wake leaves its signal id behind; kept, it would make the inbox mark the new
        // content seen without sending it.
        expect(record?.deliveredSignalId).toBeUndefined();
        expect(record?.deliveryReason).toBeUndefined();
        expect(record?.deliverAt?.getTime()).toBe(deliverAt.getTime());
        expect(record?.lastDeliveryError).toBeUndefined();
        expect(record?.lastDeliveryAttemptAt).toBeUndefined();
        expect(record?.deliveredAt).toBeUndefined();
        expect(record?.summaryAt).toBeUndefined();
        expect(record?.summarySignalId).toBeUndefined();
        expect(record?.createdAt.getTime()).toBe(createdAt.getTime());
      }

      await failNotification();
      const stores = [notifications, peerNotifications];
      const racing = await Promise.all(
        Array.from({ length: 10 }, (_, index) =>
          stores[index % 2]!.createNotificationOnce(notificationInput(threadId, 'idem-failed', `retry ${index}`)),
        ),
      );
      expect(racing.filter(result => result.created)).toHaveLength(1);
      expect(await notifications.listNotifications({ threadId })).toHaveLength(1);
    });

    // A revive takes the caller's due times, `summaryAt` included.
    it('gives a revived failed row the summaryAt it was sent with', async () => {
      if (!notifications) return;
      const threadId = `thread-${randomUUID()}`;
      await notifications.createNotificationOnce(notificationInput(threadId, 'idem-summary', 'First report'));
      await notifications.updateNotification({ threadId, id: 'idem-summary', status: 'failed', summaryAt: new Date() });
      const summaryAt = new Date('2030-05-06T07:08:09.000Z');

      const revived = await notifications.createNotificationOnce({
        ...notificationInput(threadId, 'idem-summary', 'Second report'),
        summaryAt,
      });

      expect(revived.created).toBe(true);
      const stored = await notifications.getNotification({ threadId, id: 'idem-summary' });
      expect(revived.record.summaryAt?.getTime()).toBe(summaryAt.getTime());
      expect(stored?.summaryAt?.getTime()).toBe(summaryAt.getTime());
    });

    // A row first stored by `createNotification` with a `dedupeKey` loses it when a keyed send
    // revives it, so a later ordinary notification cannot fold into the revived row.
    it('clears the coalescing keys and count of a failed row it revives', async () => {
      if (!notifications) return;
      const threadId = `thread-${randomUUID()}`;
      await notifications.createNotification({
        ...notificationInput(threadId, 'idem-coalesced', 'First report'),
        dedupeKey: 'build-3',
        coalesceKey: 'builds',
      });
      const coalesced = await notifications.createNotification({
        ...notificationInput(threadId, 'idem-coalesced-again', 'First report, again'),
        dedupeKey: 'build-3',
      });
      expect(coalesced).toMatchObject({ id: 'idem-coalesced', coalescedCount: 2 });
      await notifications.updateNotification({ threadId, id: 'idem-coalesced', status: 'failed' });

      const revived = await notifications.createNotificationOnce(
        notificationInput(threadId, 'idem-coalesced', 'Second report'),
      );

      expect(revived.created).toBe(true);
      const stored = await notifications.getNotification({ threadId, id: 'idem-coalesced' });
      for (const record of [revived.record, stored]) {
        expect(record?.dedupeKey).toBeUndefined();
        expect(record?.coalesceKey).toBeUndefined();
        // The new content was stored once, whatever the failed row had folded in.
        expect(record?.coalescedCount ?? 1).toBe(1);
      }
    });

    it('does not fold into a pending row that shares its dedupeKey', async () => {
      if (!notifications) return;
      const threadId = `thread-${randomUUID()}`;
      const deduped = await notifications.createNotification({
        ...notificationInput(threadId, 'plain-row', 'Deduped report'),
        dedupeKey: 'build-1',
      });

      const result = await notifications.createNotificationOnce({
        ...notificationInput(threadId, 'idem-dedupe', 'Keyed report'),
        dedupeKey: 'build-1',
      });

      expect(result.created).toBe(true);
      expect(result.record.id).toBe('idem-dedupe');
      const original = await notifications.getNotification({ threadId, id: deduped.id });
      expect(original?.summary).toBe('Deduped report');
      expect(original?.coalescedCount ?? 1).toBe(1);
      expect(await notifications.listNotifications({ threadId })).toHaveLength(2);
    });

    it('stores no dedupeKey a later ordinary notification could fold into', async () => {
      if (!notifications) return;
      const threadId = `thread-${randomUUID()}`;
      const keyed = await notifications.createNotificationOnce({
        ...notificationInput(threadId, 'idem-first', 'Keyed report'),
        dedupeKey: 'build-2',
      });

      const ordinary = await notifications.createNotification({
        ...notificationInput(threadId, 'plain-later', 'Ordinary report'),
        dedupeKey: 'build-2',
      });

      expect(ordinary.id).not.toBe(keyed.record.id);
      const stored = await notifications.getNotification({ threadId, id: 'idem-first' });
      expect(stored?.summary).toBe('Keyed report');
      expect(stored?.dedupeKey).toBeUndefined();
      expect(await notifications.listNotifications({ threadId })).toHaveLength(2);
    });

    it('stores the createdAt it was given', async () => {
      if (!notifications) return;
      const threadId = `thread-${randomUUID()}`;
      const createdAt = new Date('2025-06-07T08:09:10.000Z');

      await notifications.createNotificationOnce({ ...notificationInput(threadId, 'idem-created-at'), createdAt });

      const stored = await notifications.getNotification({ threadId, id: 'idem-created-at' });
      expect(stored?.createdAt.getTime()).toBe(createdAt.getTime());
    });
  });
}
