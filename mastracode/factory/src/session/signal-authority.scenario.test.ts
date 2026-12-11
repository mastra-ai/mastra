import { Agent } from '@mastra/core/agent';
import { AgentController } from '@mastra/core/agent-controller';
import { AgentControllerChannels } from '@mastra/core/channels';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { dispatchDueNotifications } from '@mastra/core/notifications';
import { RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import { createTool } from '@mastra/core/tools';
import { Workspace } from '@mastra/core/workspace';
import { expect, it, vi } from 'vitest';

class TestChannels extends AgentControllerChannels {
  message(
    thread: Parameters<AgentControllerChannels['dispatchInboundMessage']>[0]['thread'],
    text: string,
    requestContext: RequestContext,
  ) {
    return this.dispatchInboundMessage({
      thread,
      signalContents: text,
      attributes: {},
      signalMetadata: {},
      providerOptions: {},
      requestContext,
      memory: { thread: thread.id, resource: thread.resourceId },
      autoResumeSuspendedTools: undefined,
    });
  }

  approve(args: Parameters<AgentControllerChannels['dispatchApproval']>[0]) {
    return this.dispatchApproval(args);
  }
}

it('refuses web and chat text during a parked turn, while approvals and fresh delivery still work', async () => {
  const user = (id: string, interactive = true) =>
    new RequestContext<{
      user: { workosId: string; organizationId: string };
      factoryInteractive: boolean;
    }>([
      ['user', { workosId: id, organizationId: 'org-1' }],
      ['factoryInteractive', interactive],
    ]);
  const initial = user('first-sender');
  const reply = user('second-sender');
  const background = user('session-owner', false);
  const storage = new InMemoryStore();
  const prompts: string[] = [];
  const executed = vi.fn(async () => ({ ok: true }));
  const model = new MastraLanguageModelV2Mock({
    doStream: async ({ prompt }) => {
      prompts.push(JSON.stringify(prompt));
      return {
        stream: new ReadableStream({
          start(controller) {
            const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
            controller.enqueue({ type: 'stream-start', warnings: [] });
            if (prompts.length === 1) {
              controller.enqueue({ type: 'tool-call', toolCallId: 'hold', toolName: 'hold', input: '{}' });
              controller.enqueue({ type: 'finish', finishReason: 'tool-calls', usage });
            } else {
              controller.enqueue({ type: 'text-start', id: 'text' });
              controller.enqueue({ type: 'text-delta', id: 'text', delta: 'done' });
              controller.enqueue({ type: 'text-end', id: 'text' });
              controller.enqueue({ type: 'finish', finishReason: 'stop', usage });
            }
            controller.close();
          },
        }),
      };
    },
  });
  const users: unknown[] = [];
  const agent = new Agent({
    id: 'factory-code',
    name: 'Factory Code',
    requireFreshSignalRun: true,
    instructions: ({ requestContext }) => {
      users.push(requestContext.get('user'));
      return 'Test instructions';
    },
    model,
    tools: {
      hold: createTool({ id: 'hold', description: 'Wait for approval', requireApproval: true, execute: executed }),
    },
    memory: new MockMemory({ storage }),
    notifications: {
      deliveryPolicy: {
        default: { action: 'deliver', streamOptions: { requestContext: background } },
      },
    },
  });
  const mastra = new Mastra({ agents: { agent }, storage, logger: false });
  const controller = new AgentController({
    id: 'code',
    workspace: new Workspace({ name: 'test-workspace', skills: ['/tmp/test-skills'] }),
    storage,
    modes: [{ id: 'build', name: 'Build', default: true, agent }],
  });
  await controller.init();
  const resourceId = 'factory-project';
  const session = await controller.createSession({ id: 'factory-session', resourceId, ownerId: 'session-owner' });
  await session.thread.create();
  const threadId = session.thread.requireId();
  const thread = { id: threadId, resourceId, title: '', createdAt: new Date(), updatedAt: new Date() };
  const channels = new TestChannels({ adapters: {}, resolveSession: () => session });
  channels.__setController(controller);
  const errors: string[] = [];
  session.subscribe(event => {
    if (event.type === 'error') errors.push(String(event.error));
  });
  const first = session.sendMessage({ content: 'start the first turn', requestContext: initial });
  await vi.waitFor(() => expect(session.approval.isArmed({ toolCallId: 'hold' })).toBe(true));
  const runId = session.getCurrentRunId()!;

  await session.sendMessage({ content: 'refused web reply', requestContext: reply });
  expect(errors.at(-1)).toContain("Your message wasn't sent");
  await expect(channels.message(thread, 'refused chat reply', reply)).rejects.toThrow("Your message wasn't sent");
  expect(session.approval.isArmed({ toolCallId: 'hold' })).toBe(true);
  const notice = await agent.sendNotificationSignal(
    { source: 'test', summary: 'background status', priority: 'high' },
    { resourceId, threadId },
  );
  expect(notice.record.status).toBe('pending');
  await expect(notice.accepted).resolves.toMatchObject({ action: 'blocked', reason: 'fresh-run-required' });

  await channels.approve({
    runId,
    toolCallId: 'hold',
    requestContext: reply,
    memory: { thread: threadId, resource: resourceId },
  });
  await first;
  await vi.waitFor(() => expect(executed).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(session.stream.isActive()).toBe(false));
  expect(prompts.join('')).not.toContain('refused web reply');
  expect(prompts.join('')).not.toContain('refused chat reply');
  expect(prompts.join('')).not.toContain('background status');

  await channels.message(thread, 'chat reply after idle', reply);
  await vi.waitFor(() => expect(prompts.at(-1)).toContain('chat reply after idle'));
  expect(users.at(-1)).toEqual(reply.get('user'));
  await vi.waitFor(() => expect(session.stream.isActive()).toBe(false));
  const notifications = (await storage.getStore('notifications'))!;
  const dispatched = await dispatchDueNotifications({
    mastra,
    storage: notifications,
    now: new Date(Date.now() + 60_000),
  });
  expect(dispatched.delivered.map(record => record.id)).toEqual([notice.record.id]);
  await vi.waitFor(() => expect(prompts.at(-1)).toContain('background status'));
  expect(users.at(-1)).toEqual(background.get('user'));
});
