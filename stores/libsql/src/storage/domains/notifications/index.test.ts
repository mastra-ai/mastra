import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createNotificationPaginationTests, createNotificationsTests } from '@internal/storage-test-utils';
import type { Client } from '@libsql/client';
import { createClient } from '@libsql/client';
import { noopLogger } from '@mastra/core/logger';
import { TABLE_NOTIFICATIONS, TABLE_SCHEMAS } from '@mastra/core/storage';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { LibSQLDB } from '../../db';
import { LibSQLStore } from '../../index';
import { NotificationsLibSQL } from './index';

const TEST_DB_URL = 'file::memory:?cache=shared';

const createTestClient = () => createClient({ url: TEST_DB_URL });

describe('NotificationsLibSQL', () => {
  let client: Client;
  let store: NotificationsLibSQL;

  createNotificationPaginationTests(() => store);

  beforeEach(async () => {
    client = createTestClient();
    store = new NotificationsLibSQL({ client, maxRetries: 1, initialBackoffMs: 10 });
    await store.init();
    await store.dangerouslyClearAll();
  });

  afterEach(() => {
    client.close();
  });

  it('creates, gets, and lists notifications with JSON fields and dates', async () => {
    const createdAt = new Date('2026-01-01T00:00:00.000Z');
    const deliverAt = new Date('2026-01-01T00:05:00.000Z');
    const summaryAt = new Date('2026-01-01T00:10:00.000Z');

    const created = await store.createNotification({
      id: 'n1',
      threadId: 'thread-1',
      resourceId: 'resource-1',
      agentId: 'agent-1',
      source: 'mastracode',
      kind: 'manual',
      priority: 'high',
      summary: 'Review the deployment',
      payload: { nested: { ok: true }, count: 2 },
      sourceId: 'source-1',
      dedupeKey: 'dedupe-1',
      coalesceKey: 'coalesce-1',
      attributes: { route: '/notify', important: true, count: 2 },
      metadata: { origin: { command: 'notify' } },
      deliverAt,
      summaryAt,
      deliveryReason: 'test-reason',
      createdAt,
    });

    expect(created.id).toBe('n1');
    expect(created.createdAt.toISOString()).toBe(createdAt.toISOString());
    expect(created.deliverAt?.toISOString()).toBe(deliverAt.toISOString());
    expect(created.summaryAt?.toISOString()).toBe(summaryAt.toISOString());
    expect(created.payload).toEqual({ nested: { ok: true }, count: 2 });
    expect(created.attributes).toEqual({ route: '/notify', important: true, count: 2 });
    expect(created.metadata).toEqual({ origin: { command: 'notify' } });

    const fetched = await store.getNotification({ threadId: 'thread-1', id: 'n1' });
    expect(fetched).toMatchObject({
      id: 'n1',
      threadId: 'thread-1',
      source: 'mastracode',
      kind: 'manual',
      priority: 'high',
      status: 'pending',
      resourceId: 'resource-1',
      agentId: 'agent-1',
      sourceId: 'source-1',
      dedupeKey: 'dedupe-1',
      coalesceKey: 'coalesce-1',
      coalescedCount: 1,
      deliveryReason: 'test-reason',
    });
    expect(fetched?.payload).toEqual({ nested: { ok: true }, count: 2 });
    expect(fetched?.createdAt).toBeInstanceOf(Date);

    const listed = await store.listNotifications({ threadId: 'thread-1' });
    expect(listed.map(record => record.id)).toEqual(['n1']);
  });

  it('filters notifications by status, priority, source, resource, agent, search, and limit', async () => {
    await store.createNotification({
      id: 'n1',
      threadId: 'thread-1',
      resourceId: 'resource-1',
      agentId: 'agent-1',
      source: 'mastracode',
      kind: 'manual',
      priority: 'high',
      summary: 'Release blocker',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    });
    await store.createNotification({
      id: 'n2',
      threadId: 'thread-1',
      resourceId: 'resource-2',
      agentId: 'agent-1',
      source: 'github',
      kind: 'pull-request',
      priority: 'low',
      summary: 'Pull request comment',
      createdAt: new Date('2026-01-01T00:01:00.000Z'),
    });
    await store.createNotification({
      id: 'n3',
      threadId: 'thread-1',
      resourceId: 'resource-1',
      agentId: 'agent-2',
      source: 'mastracode',
      kind: 'reminder',
      priority: 'medium',
      summary: 'Daily standup',
      createdAt: new Date('2026-01-01T00:02:00.000Z'),
    });
    await store.createNotification({
      id: 'other-thread',
      threadId: 'thread-2',
      source: 'mastracode',
      kind: 'manual',
      summary: 'Other thread',
    });

    await store.updateNotification({ threadId: 'thread-1', id: 'n2', status: 'delivered' });

    await expectIds({ threadId: 'thread-1', status: 'delivered' }, ['n2']);
    await expectIds({ threadId: 'thread-1', priority: ['high', 'medium'] }, ['n3', 'n1']);
    await expectIds({ threadId: 'thread-1', source: 'mastracode' }, ['n3', 'n1']);
    await expectIds({ threadId: 'thread-1', resourceId: 'resource-1' }, ['n3', 'n1']);
    await expectIds({ threadId: 'thread-1', agentId: 'agent-2' }, ['n3']);
    await expectIds({ threadId: 'thread-1', search: 'stand' }, ['n3']);
    expect(await store.listNotifications({ threadId: 'thread-1', limit: 1 })).toHaveLength(1);
  });

  it('coalesces pending notifications by dedupeKey or coalesceKey within matching scope', async () => {
    const first = await store.createNotification({
      id: 'dedupe-original',
      threadId: 'thread-1',
      resourceId: 'resource-1',
      agentId: 'agent-1',
      source: 'github',
      kind: 'comment',
      priority: 'medium',
      summary: 'Original comment',
      dedupeKey: 'same-comment',
      attributes: { first: true },
      metadata: { first: true },
    });

    const coalesced = await store.createNotification({
      id: 'dedupe-new',
      threadId: 'thread-1',
      resourceId: 'resource-1',
      agentId: 'agent-1',
      source: 'github',
      kind: 'comment',
      priority: 'urgent',
      summary: 'Updated comment',
      payload: { latest: true },
      dedupeKey: 'same-comment',
      attributes: { second: true },
      metadata: { second: true },
    });

    expect(coalesced.id).toBe(first.id);
    expect(coalesced.summary).toBe('Updated comment');
    expect(coalesced.priority).toBe('urgent');
    expect(coalesced.payload).toEqual({ latest: true });
    expect(coalesced.attributes).toEqual({ first: true, second: true });
    expect(coalesced.metadata).toEqual({ first: true, second: true });
    expect(coalesced.coalescedCount).toBe(2);

    const differentAgent = await store.createNotification({
      id: 'dedupe-other-agent',
      threadId: 'thread-1',
      resourceId: 'resource-1',
      agentId: 'agent-2',
      source: 'github',
      kind: 'comment',
      summary: 'Different agent',
      dedupeKey: 'same-comment',
    });
    expect(differentAgent.id).toBe('dedupe-other-agent');

    const group = await store.createNotification({
      id: 'coalesce-original',
      threadId: 'thread-1',
      source: 'alerts',
      kind: 'build',
      summary: 'Build 1 failed',
      coalesceKey: 'build-failures',
    });
    const grouped = await store.createNotification({
      id: 'coalesce-new',
      threadId: 'thread-1',
      source: 'alerts',
      kind: 'build',
      summary: 'Build 2 failed',
      coalesceKey: 'build-failures',
    });
    expect(grouped.id).toBe(group.id);
    expect(grouped.coalescedCount).toBe(2);
  });

  it('updates status timestamps and delivery metadata', async () => {
    await store.createNotification({
      id: 'n1',
      threadId: 'thread-1',
      source: 'mastracode',
      kind: 'manual',
      summary: 'Ship it',
    });

    const deliverAt = new Date('2026-01-01T00:05:00.000Z');
    const summaryAt = new Date('2026-01-01T00:10:00.000Z');
    const lastDeliveryAttemptAt = new Date('2026-01-01T00:15:00.000Z');

    const updated = await store.updateNotification({
      id: 'n1',
      threadId: 'thread-1',
      status: 'delivered',
      summary: 'Delivered notification',
      payload: { delivered: true },
      attributes: { channel: 'thread' },
      metadata: { attempt: 1 },
      deliverAt,
      summaryAt,
      deliveryReason: 'urgent',
      deliveryAttempts: 2,
      lastDeliveryAttemptAt,
      lastDeliveryError: 'temporary failure',
      deliveredSignalId: 'signal-1',
      summarySignalId: 'summary-1',
    });

    expect(updated.status).toBe('delivered');
    expect(updated.deliveredAt).toBeInstanceOf(Date);
    expect(updated.summary).toBe('Delivered notification');
    expect(updated.payload).toEqual({ delivered: true });
    expect(updated.attributes).toEqual({ channel: 'thread' });
    expect(updated.metadata).toEqual({ attempt: 1 });
    expect(updated.deliverAt?.toISOString()).toBe(deliverAt.toISOString());
    expect(updated.summaryAt?.toISOString()).toBe(summaryAt.toISOString());
    expect(updated.deliveryReason).toBe('urgent');
    expect(updated.deliveryAttempts).toBe(2);
    expect(updated.lastDeliveryAttemptAt?.toISOString()).toBe(lastDeliveryAttemptAt.toISOString());
    expect(updated.lastDeliveryError).toBe('temporary failure');
    expect(updated.deliveredSignalId).toBe('signal-1');
    expect(updated.summarySignalId).toBe('summary-1');
  });

  it('bulk status update accepts more ids than one statement can bind and returns each record once', async () => {
    const ids = Array.from({ length: 1200 }, (_, index) => `n-${index}`);
    for (const id of ids) {
      await store.createNotification({ id, threadId: 'thread-1', source: 'email', kind: 'dm', summary: id });
    }

    // 40k ids exceeds any single-statement bind-parameter limit (SQLite caps at 32,766);
    // most are unknown ids so the test stays fast while still stressing the parameter count.
    const missing = Array.from({ length: 40_000 - ids.length }, (_, index) => `missing-${index}`);
    const updated = await store.updateNotificationsStatus({
      threadId: 'thread-1',
      ids: [...ids, ...ids.slice(0, 10), ...missing],
      status: 'seen',
    });

    expect(updated).toHaveLength(ids.length);
    expect(new Set(updated.map(notification => notification.id)).size).toBe(ids.length);
    expect(updated.every(notification => notification.status === 'seen')).toBe(true);
    await expect(store.listNotifications({ threadId: 'thread-1', status: 'pending' })).resolves.toEqual([]);
  });

  it('updates the status of many notifications in one write, scoped to the thread', async () => {
    for (const id of ['a', 'b', 'c']) {
      await store.createNotification({ id, threadId: 'thread-1', source: 'email', kind: 'dm', summary: id });
    }
    await store.createNotification({ id: 'a', threadId: 'thread-2', source: 'email', kind: 'dm', summary: 'other' });

    const updated = await store.updateNotificationsStatus({
      threadId: 'thread-1',
      ids: ['a', 'b', 'missing', 'a'],
      status: 'seen',
    });

    expect(updated.map(notification => notification.id).sort()).toEqual(['a', 'b']);
    for (const notification of updated) {
      expect(notification.status).toBe('seen');
      expect(notification.seenAt).toBeInstanceOf(Date);
      expect(notification.summary).toBe(notification.id);
    }
    await expect(store.getNotification({ threadId: 'thread-1', id: 'a' })).resolves.toMatchObject({ status: 'seen' });
    await expect(store.getNotification({ threadId: 'thread-1', id: 'c' })).resolves.toMatchObject({
      status: 'pending',
    });
    await expect(store.getNotification({ threadId: 'thread-2', id: 'a' })).resolves.toMatchObject({
      status: 'pending',
    });
    await expect(store.updateNotificationsStatus({ threadId: 'thread-1', ids: [], status: 'seen' })).resolves.toEqual(
      [],
    );
  });

  it('lists due pending notifications sorted by earliest due time with agent/resource filters and limit', async () => {
    const now = new Date('2026-01-01T12:00:00.000Z');

    await store.createNotification({
      id: 'due-deliver',
      threadId: 'thread-1',
      resourceId: 'resource-1',
      agentId: 'agent-1',
      source: 'mastracode',
      kind: 'manual',
      summary: 'Deliver due',
      deliverAt: new Date('2026-01-01T11:50:00.000Z'),
    });
    await store.createNotification({
      id: 'due-summary',
      threadId: 'thread-1',
      resourceId: 'resource-1',
      agentId: 'agent-1',
      source: 'github',
      kind: 'comment',
      summary: 'Summary due',
      summaryAt: new Date('2026-01-01T11:55:00.000Z'),
    });
    await store.createNotification({
      id: 'due-earliest',
      threadId: 'thread-1',
      resourceId: 'resource-1',
      agentId: 'agent-1',
      source: 'alerts',
      kind: 'build',
      summary: 'Earliest due',
      deliverAt: new Date('2026-01-01T11:40:00.000Z'),
    });
    await store.createNotification({
      id: 'future',
      threadId: 'thread-1',
      resourceId: 'resource-1',
      agentId: 'agent-1',
      source: 'alerts',
      kind: 'build',
      summary: 'Future',
      deliverAt: new Date('2026-01-01T12:10:00.000Z'),
    });
    await store.createNotification({
      id: 'other-agent',
      threadId: 'thread-1',
      resourceId: 'resource-2',
      agentId: 'agent-2',
      source: 'alerts',
      kind: 'build',
      summary: 'Other agent due',
      deliverAt: new Date('2026-01-01T11:45:00.000Z'),
    });
    await store.updateNotification({ threadId: 'thread-1', id: 'other-agent', status: 'seen' });

    const due = await store.listDueNotifications({ now });
    expect(due.map(record => record.id)).toEqual(['due-earliest', 'due-deliver', 'due-summary']);

    const limited = await store.listDueNotifications({ now, limit: 2 });
    expect(limited.map(record => record.id)).toEqual(['due-earliest', 'due-deliver']);

    const filtered = await store.listDueNotifications({ now, agentId: 'agent-1', resourceId: 'resource-1' });
    expect(filtered.map(record => record.id)).toEqual(['due-earliest', 'due-deliver', 'due-summary']);
  });

  it('clears summaryAt while preserving deliverAt and due ordering after summary dispatch metadata updates', async () => {
    const now = new Date('2026-01-01T12:00:00.000Z');
    const deliverAt = new Date('2026-01-01T12:00:00.000Z');
    const summaryAt = new Date('2026-01-01T11:55:00.000Z');
    await store.createNotification({
      id: 'summary-then-deliver',
      threadId: 'thread-1',
      resourceId: 'resource-1',
      agentId: 'agent-1',
      source: 'github',
      kind: 'ci-status',
      priority: 'high',
      summary: 'Summarized then delivered',
      deliverAt,
      summaryAt,
    });
    const claim = () => store.claimNotificationSummary({ threadId: 'thread-1', id: 'summary-then-deliver', now });
    // Of overlapping claims, only one clears the due summary.
    expect((await Promise.all([claim(), claim()])).filter(Boolean)).toHaveLength(1);

    const updated = await store.updateNotification({
      id: 'summary-then-deliver',
      threadId: 'thread-1',
      summaryAt: null,
      summarySignalId: 'summary-signal-1',
    });

    expect(updated.status).toBe('pending');
    expect(updated.summaryAt).toBeUndefined();
    expect(updated.deliverAt?.toISOString()).toBe(deliverAt.toISOString());
    expect(updated.summarySignalId).toBe('summary-signal-1');

    const due = await store.listDueNotifications({ now });
    expect(due.map(record => record.id)).toEqual(['summary-then-deliver']);
    expect(due[0]?.summaryAt).toBeUndefined();
    expect(due[0]?.deliverAt?.toISOString()).toBe(deliverAt.toISOString());
  });

  async function expectIds(input: Parameters<NotificationsLibSQL['listNotifications']>[0], ids: string[]) {
    const records = await store.listNotifications(input);
    expect(records.map(record => record.id)).toEqual(ids);
  }
});

// The shared suite again on a file database, with its races split over a second store on the same
// file. Each store has its own client and write lock, so the calls alternate between two
// connections, and only an insert that leaves an existing row alone gives exactly one
// `created: true`.
describe('NotificationsLibSQL createNotificationOnce across two connections', () => {
  const dir = mkdtempSync(join(tmpdir(), 'libsql-notifications-'));
  const url = `file:${join(dir, 'mastra.db')}`;
  const storage = new LibSQLStore({ id: 'notifications-file', url });
  const peerStorage = new LibSQLStore({ id: 'notifications-file-peer', url });
  beforeAll(async () => {
    await storage.init();
    await peerStorage.init();
  });
  afterAll(async () => {
    await peerStorage.close();
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });
  createNotificationsTests({ storage, peerStorage });
});

describe('NotificationsLibSQL primary key', () => {
  let client: Client;

  beforeEach(() => {
    client = createClient({ url: ':memory:' });
  });

  afterEach(() => {
    client.close();
  });

  const insertRaw = (id: string, threadId: string) =>
    client.execute({
      sql: `INSERT INTO "${TABLE_NOTIFICATIONS}" (id, "threadId", source, kind, priority, status, summary, "coalescedCount", "createdAt", "updatedAt", "deliveryAttempts") VALUES (?, ?, 'test', 'manual', 'medium', 'pending', 's', 1, ?, ?, 0)`,
      args: [id, threadId, new Date().toISOString(), new Date().toISOString()],
    });

  const createLegacyTable = () =>
    new LibSQLDB({ client, maxRetries: 1, initialBackoffMs: 10, getLogger: () => noopLogger }).createTable({
      tableName: TABLE_NOTIFICATIONS,
      schema: TABLE_SCHEMAS[TABLE_NOTIFICATIONS],
    });

  it('creates new tables with the ("threadId", "id") primary key', async () => {
    await new NotificationsLibSQL({ client }).init();

    const columns = await client.execute(`PRAGMA table_info("${TABLE_NOTIFICATIONS}")`);
    const pk = columns.rows
      .filter(row => Number(row.pk) > 0)
      .sort((a, b) => Number(a.pk) - Number(b.pk))
      .map(row => row.name);
    expect(pk).toEqual(['threadId', 'id']);

    const indexes = await client.execute(`PRAGMA index_list("${TABLE_NOTIFICATIONS}")`);
    expect(indexes.rows.map(row => row.name)).not.toContain('idx_notifications_thread_id_unique');
  });

  it('upserts when the same notification id is written twice in a thread', async () => {
    const store = new NotificationsLibSQL({ client });
    await store.init();
    await store.createNotification({ id: 'same', threadId: 't1', source: 's', kind: 'manual', summary: 'first' });
    await store.createNotification({ id: 'same', threadId: 't1', source: 's', kind: 'manual', summary: 'second' });
    await store.createNotification({ id: 'same', threadId: 't2', source: 's', kind: 'manual', summary: 'other' });

    const rows = await client.execute(`SELECT "threadId", summary FROM "${TABLE_NOTIFICATIONS}" ORDER BY "threadId"`);
    expect(rows.rows.map(row => [row.threadId, row.summary])).toEqual([
      ['t1', 'second'],
      ['t2', 'other'],
    ]);
  });

  it('enforces uniqueness on legacy tables created without the key', async () => {
    await createLegacyTable();
    await insertRaw('n1', 't1');

    await new NotificationsLibSQL({ client }).init();
    await new NotificationsLibSQL({ client }).init();

    await expect(
      client.execute({
        sql: `INSERT INTO "${TABLE_NOTIFICATIONS}" (id, "threadId", source, kind, priority, status, summary, "coalescedCount", "createdAt", "updatedAt", "deliveryAttempts") VALUES ('n1', 't1', 'test', 'manual', 'medium', 'pending', 's', 1, '', '', 0)`,
        args: [],
      }),
    ).rejects.toThrow(/UNIQUE/i);
  });

  it('does not fail init when a legacy table already contains duplicates', async () => {
    await createLegacyTable();
    await insertRaw('dup', 't1');
    await insertRaw('dup', 't1');

    await expect(new NotificationsLibSQL({ client }).init()).resolves.toBeUndefined();
    const count = await client.execute(`SELECT count(*) AS c FROM "${TABLE_NOTIFICATIONS}"`);
    expect(Number(count.rows[0]?.c)).toBe(2);
  });

  // The duplicates keep init from adding the unique key, so the insert-if-absent has no
  // constraint to match and the store falls back to the base-class default.
  it('stores a keyed notification once and warns once when the table has no unique key', async () => {
    await createLegacyTable();
    await insertRaw('dup', 't1');
    await insertRaw('dup', 't1');
    const store = new NotificationsLibSQL({ client });
    const warn = vi.fn();
    store.__setLogger({ warn, info: vi.fn(), debug: vi.fn(), error: vi.fn() } as any);
    await store.init();
    warn.mockClear();
    const input = { id: 'idem-1', threadId: 't2', source: 'jobs', kind: 'finished', summary: 'Export finished.' };

    const first = await store.createNotificationOnce(input);
    const second = await store.createNotificationOnce({ ...input, summary: 'Export finished again.' });

    expect([first.created, second.created]).toEqual([true, false]);
    expect(second.record.summary).toBe('Export finished.');
    await expect(store.listNotifications({ threadId: 't2' })).resolves.toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('no unique key on ("threadId", "id")'));
  });
});
