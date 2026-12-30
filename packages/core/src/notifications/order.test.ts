import { describe, expect, it } from 'vitest';
import type { z } from 'zod/v4';
import { InMemoryNotificationsStorage } from './storage';
import { createNotificationInboxTool } from './tool';

async function fixture() {
  const storage = new InMemoryNotificationsStorage();
  for (const [id, date] of [
    ['old', '2025-12-31'],
    ['a', '2026-01-01'],
    ['Z', '2026-01-01'],
    ['-', '2026-01-01'],
    ['b', '2026-01-01'],
  ]) {
    await storage.createNotification({
      id,
      threadId: 'order',
      source: 'test',
      kind: 'update',
      priority: 'low',
      summary: 'matching',
      createdAt: new Date(date!),
    });
  }
  await storage.updateNotification({ threadId: 'order', id: 'old', summary: 'matching updated' });
  return { storage, tool: createNotificationInboxTool({ storage }) };
}

describe('notification page order', () => {
  it('defaults storage reads to newest update order with a limit', async () => {
    const { storage } = await fixture();
    expect((await storage.listNotifications({ threadId: 'order', limit: 2 })).map(n => n.id)).toEqual(['old', 'b']);
  });
  it('defaults inbox tool reads to oldest creation order with a limit', async () => {
    const { tool } = await fixture();
    expect(await tool.execute!({ action: 'read', threadId: 'order', limit: 2 }, {})).toMatchObject({
      notifications: [{ id: 'old' }, { id: '-' }],
      nextCursor: { order: 'oldest', createdAt: '2026-01-01T00:00:00.000Z', id: '-' },
    });
  });
  it('returns order-tagged newest cursors and preserves update order', async () => {
    const { tool } = await fixture();
    expect(await tool.execute!({ action: 'read', threadId: 'order', order: 'newest', limit: 2 }, {})).toMatchObject({
      notifications: [{ id: 'old' }, { id: 'b' }],
      nextCursor: { order: 'newest', id: 'b', updatedAt: '2026-01-01T00:00:00.000Z' },
    });
  });
  it('exhausts oldest all-status search without revisiting acknowledged rows', async () => {
    const { tool } = await fixture();
    const first = await tool.execute!({ action: 'search', threadId: 'order', query: 'matching', limit: 2 }, {});
    expect(first).toMatchObject({
      notifications: [{ id: 'old' }, { id: '-' }],
      nextCursor: { order: 'oldest', createdAt: '2026-01-01T00:00:00.000Z', id: '-' },
    });
    if (!first || !('nextCursor' in first)) throw new Error('Expected page');
    const second = await tool.execute!(
      { action: 'search', threadId: 'order', query: 'matching', limit: 2, cursor: first.nextCursor! },
      {},
    );
    expect(second).toMatchObject({ notifications: [{ id: 'Z' }, { id: 'a' }] });
    if (!second || !('nextCursor' in second)) throw new Error('Expected page');
    expect(
      await tool.execute!(
        { action: 'search', threadId: 'order', query: 'matching', limit: 2, cursor: second.nextCursor! },
        {},
      ),
    ).toMatchObject({ notifications: [{ id: 'b' }], nextCursor: null, hasMore: false });
  });
  it('rejects cross-order cursors before acknowledging a page', async () => {
    const { storage, tool } = await fixture();
    for (const order of ['oldest', 'newest', undefined] as const) {
      const cursor =
        order === 'newest'
          ? { order: 'oldest' as const, createdAt: '2026-01-01T00:00:00.000Z', id: 'a' }
          : { order: 'newest' as const, updatedAt: '2026-01-01T00:00:00.000Z', id: 'a' };
      for (const action of ['list', 'read', 'markSeen', 'dismiss', 'archive'] as const) {
        expect(
          (tool.inputSchema as z.ZodType).safeParse({ action, id: 'a', threadId: 'order', order, cursor }).success,
        ).toBe(false);
      }
    }
    expect((await storage.listNotifications({ threadId: 'order' })).every(n => n.status === 'pending')).toBe(true);
  });
});
