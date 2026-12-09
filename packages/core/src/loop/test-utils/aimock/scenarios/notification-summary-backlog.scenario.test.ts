import { stepCountIs } from '@internal/ai-sdk-v5';
import { expect, it } from 'vitest';
import { createSignal } from '../../../../agent/signals';
import { MockMemory } from '../../../../memory/mock';
import { dispatchDueNotifications } from '../../../../notifications/dispatcher';
import { createNotificationSummarySignal, summarizeNotifications } from '../../../../notifications/signals';
import { InMemoryNotificationsStorage } from '../../../../notifications/storage';
import { createNotificationInboxTool } from '../../../../notifications/tool';
import { createSharedAgent, describeForAllEngines, runLoopScenario, useLoopScenarioAimock } from '../aimock-scenario';

describeForAllEngines('notification summary backlog', engine => {
  const getMock = useLoopScenarioAimock();

  it('expands the persisted summary without replaying older or newer unread records', async () => {
    const storage = new InMemoryNotificationsStorage();
    const memory = new MockMemory();
    const shared = await createSharedAgent(getMock(), {
      engine,
      memory,
      tools: { notification_inbox: createNotificationInboxTool({ storage }) },
    });
    const target = {
      threadId: `summary-thread-${engine}`,
      resourceId: `summary-user-${engine}`,
      agentId: shared.agent.id,
    };
    await memory.createThread(target);
    const create = (id: string) =>
      storage.createNotification({
        ...target,
        id,
        priority: 'low',
        source: 'test',
        kind: 'update',
        summary: `DETAIL_${id}`,
      });
    const old = await create('OLD');
    const oldSummary = createSignal({
      ...createNotificationSummarySignal(summarizeNotifications([old])),
      createdAt: new Date(Date.now() - 60_000),
    });
    await shared.agent.sendSignal(oldSummary, { ...target, ifIdle: { behavior: 'persist' } }).persisted;
    await storage.updateNotification({ ...target, id: old.id, summarySignalId: oldSummary.id });
    const current = await create('CURRENT');
    const now = new Date();
    await storage.updateNotification({ ...target, id: current.id, summaryAt: now });
    await dispatchDueNotifications({ storage, mastra: shared.mastra, now });
    expect(await storage.getNotification({ ...target, id: current.id })).toMatchObject({ status: 'seen' });
    await create('LATER');

    const { requests, output } = await runLoopScenario({
      engine,
      llm: getMock(),
      sharedAgent: shared,
      memory,
      threadId: target.threadId,
      resourceId: target.resourceId,
      prompt: 'Read the latest notification summary.',
      stopWhen: stepCountIs(3),
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', predicate: req => !JSON.stringify(req).includes('DETAIL_CURRENT') },
          {
            toolCalls: [{ id: 'read-summary', name: 'notification_inbox', arguments: { action: 'read' } }],
          },
        );
        llm.on(
          { endpoint: 'chat', predicate: req => JSON.stringify(req).includes('DETAIL_CURRENT') },
          { content: 'Read current notification.' },
        );
      },
    });
    expect(await output.text, JSON.stringify(requests)).toContain('Read current notification.');
    const modelInput = JSON.stringify(requests);
    expect(modelInput).toContain('DETAIL_CURRENT');
    expect(modelInput).not.toContain('DETAIL_OLD');
    expect(modelInput).not.toContain('DETAIL_LATER');
    expect(await storage.getNotification({ ...target, id: old.id })).toMatchObject({ status: 'pending' });
    expect(await storage.getNotification({ ...target, id: 'LATER' })).toMatchObject({ status: 'pending' });
  });
});
