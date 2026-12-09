import type { NotificationsStorage } from '@mastra/core/storage';
import { expect, it } from 'vitest';

/** Runs against each adapter's initialized, empty notification store. */
export function createNotificationPaginationTests(getStore: () => NotificationsStorage) {
  it('pages search results with binary ID ties after acknowledgement and new arrivals', async () => {
    const store = getStore();
    const createdAt = new Date('2026-01-01T00:00:00.000Z');
    for (const id of ['a', 'Z', '-', 'b']) {
      await store.createNotification({
        id,
        threadId: 'pagination',
        source: 'test',
        kind: 'test',
        priority: 'low',
        summary: 'matching update',
        createdAt,
      });
    }
    await store.createNotification({
      id: 'Y',
      threadId: 'pagination',
      source: 'test',
      kind: 'test',
      priority: 'low',
      summary: 'unrelated',
      createdAt,
    });
    await store.createNotification({
      id: 'z-older',
      threadId: 'pagination',
      source: 'test',
      kind: 'test',
      priority: 'low',
      summary: 'matching older',
      createdAt: new Date(createdAt.getTime() - 1000),
    });
    const first = await store.listNotifications({ threadId: 'pagination', search: 'matching', limit: 2 });
    expect(first.map(record => record.id)).toEqual(['b', 'a']);
    const cursor = { updatedAt: first[1]!.updatedAt, id: first[1]!.id };
    await store.updateNotificationsStatus({
      threadId: 'pagination',
      ids: first.map(record => record.id),
      status: 'seen',
    });
    await store.createNotification({
      id: 'new',
      threadId: 'pagination',
      source: 'test',
      kind: 'test',
      priority: 'urgent',
      summary: 'matching arrival',
    });
    const second = await store.listNotifications({ threadId: 'pagination', search: 'matching', limit: 2, cursor });
    expect(second.map(record => record.id)).toEqual(['Z', '-']);
    expect(second.every(record => record.status === 'pending')).toBe(true);
    const third = await store.listNotifications({
      threadId: 'pagination',
      search: 'matching',
      limit: 2,
      cursor: { updatedAt: second[1]!.updatedAt, id: second[1]!.id },
    });
    expect(third.map(record => record.id)).toEqual(['z-older']);
    expect(
      await store.listNotifications({
        threadId: 'pagination',
        search: 'matching',
        limit: 2,
        cursor: { updatedAt: third[0]!.updatedAt, id: third[0]!.id },
      }),
    ).toEqual([]);
  });
}
