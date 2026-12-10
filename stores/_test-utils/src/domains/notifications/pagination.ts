import type { NotificationsStorage } from '@mastra/core/storage';
import { expect, it } from 'vitest';

/** Runs against each adapter's initialized, empty notification store. */
export function createNotificationPaginationTests(getStore: () => NotificationsStorage) {
  it.each([undefined, 'oldest', 'newest'] as const)(
    'pages %s order with binary ties and distinct creation/update dates',
    async order => {
      const store = getStore();
      const threadId = 'order-pages';
      for (const [id, date] of [
        ['old', '2025-12-31'],
        ['a', '2026-01-01'],
        ['Z', '2026-01-01'],
        ['-', '2026-01-01'],
        ['b', '2026-01-01'],
        ['Y', '2026-01-01'],
      ]) {
        await store.createNotification({
          id,
          threadId,
          source: 'test',
          kind: 'test',
          priority: 'low',
          summary: id === 'Y' ? 'unrelated' : 'matching',
          createdAt: new Date(date!),
        });
      }
      await store.updateNotification({ threadId, id: 'old', summary: 'matching updated' });
      const expected = order !== 'oldest' ? ['old', 'b', 'a', 'Z', '-'] : ['old', '-', 'Z', 'a', 'b'];
      let cursor: Parameters<NotificationsStorage['listNotifications']>[0]['cursor'];
      const ids: string[] = [];
      for (let page = 0; page < 4; page++) {
        const records = await store.listNotifications({ threadId, order, search: 'matching', limit: 2, cursor });
        ids.push(...records.map(record => record.id));
        const last = records.at(-1);
        if (!last) break;
        cursor =
          order !== 'oldest'
            ? { order: 'newest', updatedAt: last.updatedAt, id: last.id }
            : { order: 'oldest', createdAt: last.createdAt, id: last.id };
        await store.updateNotificationsStatus({ threadId, ids: records.map(record => record.id), status: 'seen' });
      }
      expect(ids).toEqual(expected);
    },
  );

  it.each([undefined, 'oldest', 'newest'] as const)('rejects incompatible cursor order for %s reads', async order => {
    const store = getStore();
    const cursor =
      order !== 'oldest'
        ? { order: 'oldest' as const, createdAt: new Date('2026-01-01'), id: 'a' }
        : { order: 'newest' as const, updatedAt: new Date('2026-01-01'), id: 'a' };
    await expect(store.listNotifications({ threadId: 'order-pages', order, cursor })).rejects.toThrow(/order/i);
  });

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
    const first = await store.listNotifications({
      order: 'newest',
      threadId: 'pagination',
      search: 'matching',
      limit: 2,
    });
    expect(first.map(record => record.id)).toEqual(['b', 'a']);
    const cursor = { order: 'newest' as const, updatedAt: first[1]!.updatedAt, id: first[1]!.id };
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
    const second = await store.listNotifications({
      order: 'newest',
      threadId: 'pagination',
      search: 'matching',
      limit: 2,
      cursor,
    });
    expect(second.map(record => record.id)).toEqual(['Z', '-']);
    expect(second.every(record => record.status === 'pending')).toBe(true);
    const third = await store.listNotifications({
      order: 'newest',
      threadId: 'pagination',
      search: 'matching',
      limit: 2,
      cursor: { order: 'newest', updatedAt: second[1]!.updatedAt, id: second[1]!.id },
    });
    expect(third.map(record => record.id)).toEqual(['z-older']);
    expect(
      await store.listNotifications({
        order: 'newest',
        threadId: 'pagination',
        search: 'matching',
        limit: 2,
        cursor: { order: 'newest', updatedAt: third[0]!.updatedAt, id: third[0]!.id },
      }),
    ).toEqual([]);
  });
}
