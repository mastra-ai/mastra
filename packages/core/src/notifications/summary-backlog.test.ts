import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { z } from 'zod/v4';
import { createTextStreamModel } from '../agent/__tests__/signals-test-utils';
import { Agent } from '../agent/agent';
import { agentThreadStreamRuntime } from '../agent/thread-stream-runtime';
import { Mastra } from '../mastra';
import { MockMemory } from '../memory/mock';
import { MastraCompositeStore } from '../storage/base';
import type { ToolExecutionContext } from '../tools/types';
import { InMemoryNotificationsStorage } from './storage';
import { createNotificationInboxTool } from './tool';

const target = { threadId: 'thread-1', resourceId: 'resource-1', agentId: 'agent-1' };
async function fixture() {
  const storage = new InMemoryNotificationsStorage();
  const memory = new MockMemory();
  await memory.createThread(target);
  const agent = new Agent({
    id: target.agentId,
    name: 'Inbox reader',
    instructions: 'Read notifications.',
    model: createTextStreamModel('Read.'),
    memory,
  });
  const mastra = new Mastra({
    agents: { reader: agent },
    storage: new MastraCompositeStore({ id: 'inbox-storage', domains: { notifications: storage } }),
    logger: false,
  });
  const sendSignal = vi.spyOn(agent, 'sendSignal');
  const context = { mastra, agent: target } as unknown as ToolExecutionContext;
  const tool = createNotificationInboxTool({ storage });
  const create = (id: string) =>
    storage.createNotification({
      ...target,
      id,
      priority: 'low',
      source: 'github',
      kind: 'update',
      summary: id,
      createdAt: new Date('2026-01-01'),
    });
  return { storage, sendSignal, context, tool, create };
}

describe('notification inbox pages', () => {
  beforeEach(() => agentThreadStreamRuntime.resetForTests());
  it('rejects malformed cursors and blank explicit IDs instead of reading a page', async () => {
    const { tool } = await fixture();
    const schema = tool.inputSchema as z.ZodType;
    for (const cursor of [
      {},
      { id: 'a' },
      { updatedAt: 'bad', id: 'a' },
      { updatedAt: '2026-01-01T00:00:00.000Z', id: '' },
    ]) {
      expect(schema.safeParse({ action: 'read', cursor }).success).toBe(false);
    }
    for (const id of ['', '   ']) expect(schema.safeParse({ action: 'read', id }).success).toBe(false);
    expect(
      schema.safeParse({
        action: 'read',
        order: 'newest',
        cursor: { order: 'newest', updatedAt: '2026-01-01T00:00:00.000Z', id: 'a' },
      }).success,
    ).toBe(true);
  });
  it('returns a bounded newest page without replaying detail signals or acknowledging lookahead', async () => {
    const { storage, sendSignal, context, tool, create } = await fixture();
    for (const id of ['a', 'b', 'c']) await create(id);
    const result = await tool.execute!({ action: 'read', order: 'newest', limit: 2 }, context);
    expect(result).toMatchObject({
      notifications: [
        { id: 'c', status: 'seen' },
        { id: 'b', status: 'seen' },
      ],
      hasMore: true,
      markedSeen: 2,
      nextCursor: { updatedAt: '2026-01-01T00:00:00.000Z', id: 'b' },
    });
    expect(sendSignal).not.toHaveBeenCalled();
    expect(await storage.getNotification({ ...target, id: 'a' })).toMatchObject({ status: 'pending' });
  });
  it('pages all-status search through acknowledgement updates and timestamp ties', async () => {
    const { context, tool, create } = await fixture();
    for (const id of ['a', 'Z', '-', 'b']) await create(id);
    const first = await tool.execute!({ action: 'search', order: 'newest', query: 'update', limit: 2 }, context);
    expect(first).toMatchObject({
      notifications: [{ id: 'b' }, { id: 'a' }],
      nextCursor: { updatedAt: '2026-01-01T00:00:00.000Z', id: 'a' },
    });
    const second = await tool.execute!(
      {
        action: 'search',
        order: 'newest',
        query: 'update',
        limit: 2,
        cursor: { order: 'newest', updatedAt: '2026-01-01T00:00:00.000Z', id: 'a' },
      },
      context,
    );
    expect(second).toMatchObject({ notifications: [{ id: 'Z' }, { id: '-' }], hasMore: false, nextCursor: null });
  });
  it('expands an explicitly selected seen item without requiring a summary and only once', async () => {
    const { context, tool, create, sendSignal } = await fixture();
    await create('detail');
    await tool.execute!({ action: 'list' }, context);
    await tool.execute!({ action: 'read', id: 'detail' }, context);
    await tool.execute!({ action: 'read', id: 'detail' }, context);
    expect(sendSignal.mock.calls.map(([signal]) => signal.metadata.notification.recordId)).toEqual(['detail']);
  });
  it('expands a failed item after page viewing without expanding terminal items', async () => {
    const { storage, context, tool, create, sendSignal } = await fixture();
    await create('failed');
    await storage.updateNotification({ ...target, id: 'failed', status: 'failed' });
    for (const status of ['dismissed', 'archived', 'discarded'] as const) {
      await create(status);
      await storage.updateNotification({ ...target, id: status, status });
      await tool.execute!({ action: 'read', id: status }, context);
    }
    await tool.execute!({ action: 'list' }, context);
    await tool.execute!({ action: 'read', id: 'failed' }, context);
    expect(sendSignal.mock.calls.map(([signal]) => signal.metadata.notification.recordId)).toEqual(['failed']);
  });
  it('returns a page without claiming acknowledgement when the storage update fails', async () => {
    const { storage, context, tool, create, sendSignal } = await fixture();
    await create('unseen');
    vi.spyOn(storage, 'updateNotificationsStatus').mockRejectedValue(new Error('storage unavailable'));
    expect(await tool.execute!({ action: 'read' }, context)).toMatchObject({
      notifications: [{ id: 'unseen', status: 'pending' }],
      markedSeen: 0,
    });
    expect(sendSignal).not.toHaveBeenCalled();
    expect(await storage.getNotification({ ...target, id: 'unseen' })).toMatchObject({ status: 'pending' });
  });
});
