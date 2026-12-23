import { createOpenAI } from '@ai-sdk/openai-v5';
import { describe, expect, it, vi } from 'vitest';

import { Agent } from '../../agent';
import { createEventedAgent } from '../../agent/durable';
import { useLoopScenarioAimock } from '../../loop/test-utils/aimock/aimock-scenario';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import type { RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage/mock';
import { AgentController } from '../agent-controller';
import { createMockWorkspace } from '../test-utils';
import { CONTROLLER_RUN_BINDING_KEY } from '../worker-run-binding';

const getMock = useLoopScenarioAimock();

async function setup(engine: 'default' | 'evented', startMode?: string) {
  const llm = getMock();
  llm.on({ endpoint: 'chat' }, { content: 'Done.' });
  const provider = createOpenAI({ apiKey: 'aimock', baseURL: `${llm.url.replace(/\/+$/, '')}/v1` });
  const model = ({ requestContext }: { requestContext: RequestContext }) =>
    provider((requestContext.get('controller') as any)?.session.modelId ?? 'm');
  const storage = new InMemoryStore();
  const memory = new MockMemory({ storage });
  let firstRunRequestContext: RequestContext | undefined;
  const modelIds: string[] = [];
  const bindings: Array<{ agentId: string; modeId: string }> = [];
  const inputProcessors = [
    {
      id: 'capture',
      processInputStep: async ({ requestContext }: { requestContext?: RequestContext }) => {
        firstRunRequestContext ??= requestContext;
        modelIds.push((requestContext!.get('controller') as any).session.modelId);
        const { agentId, modeId } = requestContext!.getRaw(CONTROLLER_RUN_BINDING_KEY) as any;
        bindings.push({ agentId, modeId });
      },
    },
  ];
  const lead = new Agent({ id: 'lead', name: 'Lead', instructions: 'Delegate.', model, memory, inputProcessors });
  const reviewer = new Agent({
    id: 'reviewer',
    name: 'Reviewer',
    instructions: 'Review the diff.',
    model,
    memory,
    inputProcessors,
  });
  const other = new Agent({ id: 'other', name: 'Other', instructions: 'Research.', model, memory });
  const agent = (engine === 'evented' ? createEventedAgent({ agent: lead }) : lead) as Agent;
  const controller = new AgentController({
    id: 'c',
    agent,
    workspace: createMockWorkspace(),
    modes: [
      { id: 'lead', name: 'Lead', default: true, defaultModelId: 'm', instructions: 'Lead mode rules.' },
      {
        id: 'plan',
        name: 'Plan',
        defaultModelId: 'm',
        instructions: 'Plan mode rules.',
        availableTools: ['ask_user'],
      },
      { id: 'review', name: 'Review', defaultModelId: 'm', instructions: 'Review mode rules.', agent: reviewer },
    ],
    subagents: [{ id: 'researcher', name: 'Researcher', description: 'Research.', instructions: 'Research.' }],
  } as any);
  const mastra = new Mastra({ agents: { agent, other }, agentControllers: { controller }, storage, logger: false });
  await controller.init();
  const session = await controller.createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
  await session.thread.create();
  const threadId = session.thread.requireId();
  const requests = () =>
    llm.getRequests().map(req => ({
      tools: (((req.body as any).tools ?? []) as any[]).map(t => t.function?.name ?? t.name).sort(),
      model: (req.body as any).model,
      body: JSON.stringify(req.body),
    }));
  if (startMode) await session.mode.switch({ modeId: startMode });
  await session.sendMessage({ content: 'Start.' });
  const notify = (target: Agent, thread = threadId) =>
    target.__notifyBackgroundTaskFinished({
      threadId: thread,
      resourceId: 'r',
      taskId: 'task-1',
      toolCallId: 'call-1',
      toolName: 'subagent',
      status: 'completed',
      requestContext: firstRunRequestContext,
    });
  return { agent, reviewer, bindings, other, session, mastra, storage, threadId, modelIds, requests, notify };
}

describe('the turn a finished background task wakes on a controller thread (#32997)', () => {
  for (const engine of ['default', 'evented'] as const) {
    it(`has the tools and mode instructions of a normal turn (${engine} engine)`, async () => {
      const { agent, mastra, requests, notify } = await setup(engine);
      try {
        await notify(agent);
        await vi.waitFor(() => expect(requests()).toHaveLength(2), { timeout: 10_000 });
        const [userTurn, wakeTurn] = requests();
        expect(userTurn!.tools).toContain('subagent');
        expect(wakeTurn!.tools).toEqual(userTurn!.tools);
        expect(wakeTurn!.body).toContain('Lead mode rules.');
      } finally {
        await mastra.shutdown();
      }
    }, 30_000);
  }

  it.each([
    ['', false],
    [' after the session moved to another thread', true],
  ])(
    'runs on the model another process saved on the thread%s',
    async (_name, moved) => {
      const { agent, session, mastra, storage, threadId, modelIds, requests, notify } = await setup('default');
      try {
        if (moved) await session.thread.create();
        const store = (await storage.getStore('memory'))!;
        const thread = (await store.getThreadById({ threadId }))!;
        await store.updateThread({
          id: threadId,
          title: thread.title ?? '',
          metadata: { ...thread.metadata, currentModelId: 'm2' },
        });
        await notify(agent);
        await vi.waitFor(() => expect(requests()).toHaveLength(2), { timeout: 10_000 });
        expect(requests().map(request => request.model)).toEqual(['m', 'm2']);
        expect(modelIds).toEqual(['m', 'm2']);
        if (moved) expect(session.model.get()).toBe('m');
      } finally {
        await mastra.shutdown();
      }
    },
    30_000,
  );

  it.each([
    ['', false],
    [' after the session moved to another thread', true],
  ])(
    'follows the mode the thread switched to%s',
    async (_name, moved) => {
      const { agent, session, mastra, storage, threadId, requests, notify } = await setup('default');
      try {
        if (moved) {
          await session.thread.create();
          const store = (await storage.getStore('memory'))!;
          const thread = (await store.getThreadById({ threadId }))!;
          await store.updateThread({
            id: threadId,
            title: thread.title ?? '',
            metadata: { ...thread.metadata, currentModeId: 'plan' },
          });
        } else {
          await session.mode.switch({ modeId: 'plan' });
        }
        await notify(agent);
        await vi.waitFor(() => expect(requests()).toHaveLength(2), { timeout: 10_000 });
        const wakeTurn = requests()[1]!;
        expect(wakeTurn.tools).toEqual(['ask_user']);
        expect(wakeTurn.body).toContain('Plan mode rules.');
        expect(wakeTurn.body).not.toContain('Lead mode rules.');
        if (moved) expect(session.mode.get()).toBe('lead');
      } finally {
        await mastra.shutdown();
      }
    },
    30_000,
  );

  it("keeps the run's mode when the thread switched to a mode with another agent", async () => {
    const { agent, session, mastra, bindings, requests, notify } = await setup('default');
    try {
      await session.mode.switch({ modeId: 'review' });
      await notify(agent);
      await vi.waitFor(() => expect(requests()).toHaveLength(2), { timeout: 10_000 });
      // Restoring the run on another worker rejects a mode that belongs to a different agent.
      expect(bindings[1]).toEqual({ agentId: 'lead', modeId: 'lead' });
      expect(requests()[1]!.body).toContain('Lead mode rules.');
      expect(requests()[1]!.body).not.toContain('Review mode rules.');
    } finally {
      await mastra.shutdown();
    }
  }, 30_000);

  it("has the instructions of the mode's own agent", async () => {
    const { reviewer, mastra, bindings, requests, notify } = await setup('default', 'review');
    try {
      await notify(reviewer as Agent);
      await vi.waitFor(() => expect(requests()).toHaveLength(2), { timeout: 10_000 });
      expect(bindings[1]).toEqual({ agentId: 'reviewer', modeId: 'review' });
      expect(requests()[1]!.body).toContain('Review the diff.');
      expect(requests()[1]!.body).toContain('Review mode rules.');
      expect(requests()[1]!.body).not.toContain('Delegate.');
    } finally {
      await mastra.shutdown();
    }
  }, 30_000);

  it('still delivers the notice when the controller options cannot be built', async () => {
    const { agent, session, mastra, requests, notify } = await setup('default');
    try {
      vi.spyOn(session.model, 'syncFromPersisted').mockRejectedValueOnce(new Error('storage down'));
      await notify(agent);
      await vi.waitFor(() => expect(requests()).toHaveLength(2), { timeout: 10_000 });
      expect(requests()[1]!.body).toContain('task-1');
    } finally {
      await mastra.shutdown();
    }
  }, 30_000);

  it('has them after the session moved to another thread', async () => {
    const { agent, session, mastra, requests, notify } = await setup('default');
    try {
      await session.thread.create();
      await notify(agent);
      await vi.waitFor(() => expect(requests()).toHaveLength(2), { timeout: 10_000 });
      expect(requests()[1]!.tools).toEqual(requests()[0]!.tools);
    } finally {
      await mastra.shutdown();
    }
  }, 30_000);

  it('does not give them to another agent whose run carries the controller context', async () => {
    const { other, mastra, requests, notify } = await setup('default');
    try {
      await notify(other, 'other-thread');
      await vi.waitFor(() => expect(requests()).toHaveLength(2), { timeout: 10_000 });
      expect(requests()[1]!.tools).not.toContain('subagent');
      expect(requests()[1]!.body).not.toContain('Lead mode rules.');
    } finally {
      await mastra.shutdown();
    }
  }, 30_000);
});
