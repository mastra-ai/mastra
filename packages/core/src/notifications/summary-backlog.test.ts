import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTextStreamModel } from '../agent/__tests__/signals-test-utils';
import { Agent } from '../agent/agent';
import { agentThreadStreamRuntime } from '../agent/thread-stream-runtime';
import { Mastra } from '../mastra';
import { MockMemory } from '../memory/mock';
import { MastraCompositeStore } from '../storage/base';
import type { ToolExecutionContext } from '../tools/types';
import { dispatchDueNotifications } from './dispatcher';
import { createNotificationSummarySignal, summarizeNotifications } from './signals';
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
  const create = (id: string) =>
    storage.createNotification({
      ...target,
      id,
      priority: 'low',
      source: 'github',
      kind: 'update',
      summary: id,
    });
  return { storage, sendSignal, mastra, create };
}

describe('notification summary backlog', () => {
  beforeEach(() => agentThreadStreamRuntime.resetForTests());
  it('expands only the latest summary, not old backlog or later arrivals', async () => {
    const { storage, sendSignal, mastra, create } = await fixture();
    const old = await create('old');
    const oldSummary = createNotificationSummarySignal(summarizeNotifications([old]));
    await storage.updateNotification({ ...target, id: old.id, summarySignalId: oldSummary.id });
    const current = await create('current');
    const currentSummary = createNotificationSummarySignal(summarizeNotifications([current]));
    await storage.updateNotification({ ...target, id: current.id, summarySignalId: currentSummary.id });
    await create('later');
    const tool = createNotificationInboxTool({ storage });
    const context = {
      mastra,
      agent: { ...target, getMessages: () => [oldSummary.toDBMessage(target), currentSummary.toDBMessage(target)] },
    } as unknown as ToolExecutionContext;

    await tool.execute!({ action: 'read' }, context);
    expect(sendSignal.mock.calls.map(([signal]) => signal.metadata.notification.recordId)).toEqual(['current']);
    sendSignal.mockClear();
    await tool.execute!({ action: 'read' }, context);
    expect(sendSignal).not.toHaveBeenCalled();
    expect(await storage.getNotification({ ...target, id: 'old' })).toMatchObject({ status: 'pending' });
    expect(await storage.getNotification({ ...target, id: 'later' })).toMatchObject({ status: 'pending' });
  });

  it('pages a summary without falling back to old backlog after it is exhausted', async () => {
    const { storage, sendSignal, mastra, create } = await fixture();
    const records = await Promise.all(['one', 'two', 'three'].map(create));
    const summary = createNotificationSummarySignal(summarizeNotifications(records));
    for (const record of records) {
      await storage.updateNotification({ ...target, id: record.id, status: 'seen', summarySignalId: summary.id });
    }
    await create('unrelated');
    const tool = createNotificationInboxTool({ storage });
    const context = {
      mastra,
      agent: { ...target, getMessages: () => [summary.toDBMessage(target)] },
    } as unknown as ToolExecutionContext;
    for (let page = 0; page < 4; page++) await tool.execute!({ action: 'read', limit: 1 }, context);
    expect(sendSignal.mock.calls.map(([signal]) => signal.metadata.notification.recordId)).toEqual([
      'one',
      'two',
      'three',
    ]);
  });

  it('removes durably summarized low records from unread while retaining expandable details', async () => {
    const { storage, sendSignal, mastra, create } = await fixture();
    const record = await create('low');
    const now = new Date();
    await storage.updateNotification({ ...target, id: record.id, summaryAt: now });
    const result = await dispatchDueNotifications({ storage, mastra, now });
    expect(result.signals).toHaveLength(1);
    expect(await storage.getNotification({ ...target, id: record.id })).toMatchObject({
      status: 'seen',
      summarySignalId: result.signals[0]!.id,
    });
    expect(await storage.listNotifications({ threadId: target.threadId, status: 'pending' })).toEqual([]);
    sendSignal.mockClear();
    const tool = createNotificationInboxTool({ storage });
    await tool.execute!({ action: 'read' }, {
      mastra,
      agent: { ...target, getMessages: () => [result.signals[0]!.toDBMessage(target)] },
    } as unknown as ToolExecutionContext);
    expect(sendSignal.mock.calls.map(([signal]) => signal.metadata.notification.recordId)).toEqual(['low']);
  });
});
