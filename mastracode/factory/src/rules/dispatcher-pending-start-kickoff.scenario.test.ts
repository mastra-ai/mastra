/**
 * Scenario: a started card's kickoff reaches the agent once.
 *
 * This drives the real `FactoryDecisionDispatcher` against a real
 * `AgentController` session and real notification storage, so the assertions
 * cover what the agent is actually prompted with and what core keeps in its
 * notification store. The model is a gated `MastraLanguageModelV2Mock` because
 * the busy case needs a run that is provably in flight when the kickoff is sent.
 */
import { Agent } from '@mastra/core/agent';
import { AgentController } from '@mastra/core/agent-controller';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { dispatchDueNotifications } from '@mastra/core/notifications';
import { InMemoryStore } from '@mastra/core/storage';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import { createTool } from '@mastra/core/tools';
import { Workspace } from '@mastra/core/workspace';

import { describe, expect, it, vi } from 'vitest';
import { autoStartingBoards } from '../boards/test-utils.js';
import { createFactoryStorageForTests } from '../storage/test-utils.js';
import type { FactoryRunOutcome } from '../tools/reports.js';
import { observeSessionRunReports } from '../tools/run-watch.js';
import { FactoryDecisionDispatcher } from './dispatcher.js';
import { FactoryTransitionService } from './transition-service.js';

vi.setConfig({ testTimeout: 30_000 });

const PROJECT_ID = '11111111-2222-4333-8444-555555555557';
const KICKOFF = 'Work card 1678 from the top.';
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

/** Streams one text reply that holds before finishing until `gate` resolves. */
function textStream(delta: string, gate?: Promise<void>) {
  return new ReadableStream({
    async start(controller) {
      controller.enqueue({ type: 'stream-start', warnings: [] });
      controller.enqueue({ type: 'response-metadata', id: 'id-text', modelId: 'mock', timestamp: new Date(0) });
      controller.enqueue({ type: 'text-start', id: 'text-1' });
      controller.enqueue({ type: 'text-delta', id: 'text-1', delta });
      await gate;
      controller.enqueue({ type: 'text-end', id: 'text-1' });
      controller.enqueue({ type: 'finish', finishReason: 'stop', usage });
      controller.close();
    },
  });
}

/** Polls `check` until it holds, failing with `label` after `timeoutMs`. */
async function waitFor(check: () => boolean | Promise<boolean>, label: string, timeoutMs = 10_000) {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

/** Mounts a card bound to a real session, with a pending start that carries `KICKOFF`. */
async function mountFactory({ failFirstRun = false } = {}) {
  let releaseBusyRun!: () => void;
  const busyRun = new Promise<void>(resolve => {
    releaseBusyRun = resolve;
  });
  let holdNextRun = false;
  const prompts: string[] = [];
  const runUsers: unknown[] = [];
  const model = new MastraLanguageModelV2Mock({
    doStream: async ({ prompt }) => {
      prompts.push(JSON.stringify(prompt));
      if (failFirstRun && prompts.length === 1) {
        return {
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: 'stream-start', warnings: [] });
              controller.enqueue({ type: 'tool-call', toolCallId: 'checkpoint', toolName: 'checkpoint', input: '{}' });
              controller.enqueue({ type: 'finish', finishReason: 'tool-calls', usage });
              controller.close();
            },
          }),
        };
      }
      if (holdNextRun) {
        holdNextRun = false;
        return { stream: textStream('busy', busyRun) };
      }
      return { stream: textStream('noted', failFirstRun && prompts.length === 2 ? busyRun : undefined) };
    },
  });
  const memoryStorage = new InMemoryStore();
  const agent = new Agent({
    id: 'factory-agent',
    name: 'factory agent',
    instructions: ({ requestContext }) => {
      runUsers.push(requestContext.get('user'));
      return 'You work Factory cards.';
    },
    model,
    defaultOptions: { savePerStep: true },
    tools: {
      checkpoint: createTool({
        id: 'checkpoint',
        description: 'Checkpoint progress',
        requireApproval: false,
        execute: async () => 'saved',
      }),
    },
    // Real thread memory, so a kickoff delivered into the thread is in every later prompt.
    memory: new MockMemory({ storage: memoryStorage }),
  });
  const mastra = new Mastra({ agents: { 'factory-agent': agent }, logger: false, storage: memoryStorage });
  const controller = new AgentController({
    workspace: new Workspace({ name: 'test-workspace', skills: ['/tmp/test-skills'] }),
    id: 'code',
    storage: memoryStorage,
    modes: [{ id: 'build', name: 'Build', default: true, agent: mastra.getAgent('factory-agent') }],
  });
  await controller.init();
  const session = await controller.createSession({ id: 'session-1', resourceId: PROJECT_ID, ownerId: 'session-owner' });
  await session.thread.create();
  const threadId = session.thread.requireId();

  const storage = (await createFactoryStorageForTests()).workItems;
  const input = {
    externalSource: { integrationId: 'github', type: 'issue' as const, externalId: 'github-issue:1678' },
    title: 'Issue 1678',
    stages: ['execute'],
    sessions: {},
    metadata: {},
  };
  const item = (await storage.upsert({ orgId: 'org-1', userId: 'user-1', factoryProjectId: PROJECT_ID, input })).item;
  await storage.prepareRunStart({
    orgId: 'org-1',
    userId: 'user-1',
    factoryProjectId: PROJECT_ID,
    workItem: { id: item.id, input },
    role: 'work',
    session: { sessionId: session.identity.getId(), branch: 'factory/issue-1678', threadId },
    resourceId: PROJECT_ID,
    kickoffKey: 'kickoff-1678',
    kickoffMessage: KICKOFF,
  });

  const dispatcher = (ownerId: string) =>
    new FactoryDecisionDispatcher({
      controller,
      boards: autoStartingBoards(),
      transitionService: new FactoryTransitionService({ storage, configVersion: 'rules-v1' }),
      storage,
      ownerId,
    });

  /** Lists core's notification records for the card's thread. */
  const notifications = async () => {
    const store = await memoryStorage.getStore('notifications');
    return store!.listNotifications({ threadId, source: 'factory' });
  };
  /** One pass of core's notification dispatcher; resolves to how many records it delivered. */
  const dispatchNotifications = async () => {
    const store = await memoryStorage.getStore('notifications');
    const result = await dispatchDueNotifications({ mastra, storage: store!, now: new Date(Date.now() + 60_000) });
    return result.delivered.length;
  };
  /** The card's pending starts, read back from Factory storage. */
  const pendingStarts = () => storage.listPendingStarts('org-1', PROJECT_ID);
  /** How the Factory's run-end listener reads each run, as the session-created hook attaches it. */
  const runEnds: FactoryRunOutcome[] = [];
  observeSessionRunReports(session, async outcome => void runEnds.push(outcome));

  return {
    session,
    dispatcher: dispatcher('worker-1'),
    retryDispatcher: dispatcher('worker-2'),
    runUsers,
    stop: () => storage.requestRunBindingStop({ orgId: 'org-1', sessionId: session.identity.getId(), at: new Date() }),
    notifications,
    dispatchNotifications,
    pendingStarts,
    prompts,
    runEnds,
    /** Makes the next model call hold its stream open, so the run it belongs to stays in flight. */
    holdNextRun: () => {
      holdNextRun = true;
    },
    /** Lets the held model call finish, which ends the busy run. */
    releaseBusyRun: () => releaseBusyRun(),
  };
}

/** Counts the kickoff notifications rendered into one model prompt. */
function kickoffsIn(prompt: string | undefined) {
  // Prompts are recorded as JSON, so attribute quotes arrive escaped. A coalesced record renders once, with an extra coalescedCount attribute.
  return (prompt ?? '').match(/<notification\b[^>]*kind=\\"run-kickoff\\"/g)?.length ?? 0;
}

describe('scenario: a started card kicks off its agent once', () => {
  it('retries a known failed kickoff even when its input was saved', async () => {
    const factory = await mountFactory({ failFirstRun: true });
    const first = factory.dispatcher.runOnce(new Date('2030-01-01T00:00:00Z'));
    try {
      await waitFor(() => factory.session.approval.isArmed({ toolCallId: 'checkpoint' }), 'checkpoint approval');
      const approved = factory.session.approveToolCall({ toolCallId: 'checkpoint' });
      await waitFor(() => factory.prompts.length === 2, 'the second model step');
      expect(factory.prompts[0]).toContain(KICKOFF);
      expect(await factory.session.thread.listActiveMessages()).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: 'factory-kickoff:kickoff-1678' })]),
      );
      factory.session.abort();
      factory.releaseBusyRun();
      await approved;
    } finally {
      factory.releaseBusyRun();
      await first;
    }
    expect((await factory.pendingStarts())[0]).toMatchObject({ status: 'retry', attempts: 1 });

    await factory.retryDispatcher.runOnce(new Date('2030-01-02T00:00:00Z'));
    expect(factory.prompts).toHaveLength(3);
    expect(factory.prompts[2]).toContain(KICKOFF);
    expect(factory.runUsers.at(-1)).toMatchObject({ workosId: 'user-1' });
    expect((await factory.pendingStarts())[0]).toMatchObject({ status: 'sent', attempts: 2 });
    expect((await factory.session.thread.listActiveMessages()).map(message => message.id)).toEqual(
      expect.arrayContaining([
        'factory-kickoff:kickoff-1678',
        expect.stringMatching(/^factory-kickoff:kickoff-1678:retry:/),
      ]),
    );
  });

  it.each(['idle', 'busy', 'stopped'] as const)(
    'keeps kickoff retries in Factory when the thread is %s',
    async state => {
      const factory = await mountFactory();
      const firstAttempt = new Date('2030-01-01T00:00:00Z');
      const retryAttempt = new Date('2030-01-01T00:10:00Z');
      const busy = state !== 'idle';
      try {
        if (busy) {
          factory.holdNextRun();
          void factory.session.sendMessage({ content: 'keep working' }).catch(() => {});
          await waitFor(() => factory.prompts.length === 1, 'the busy run to reach the model');
        }
        const first = factory.dispatcher.runOnce(firstAttempt);
        if (busy) {
          await waitFor(
            async () => (await factory.pendingStarts())[0]?.status === 'retry',
            'the busy kickoff to be refused',
            2000,
          );
          expect(await factory.notifications()).toEqual([]);
          expect(await factory.dispatchNotifications()).toBe(0);
          expect(factory.prompts.join('')).not.toContain(KICKOFF);
          if (state === 'stopped') await factory.stop();
          factory.releaseBusyRun();
          await waitFor(() => !factory.session.stream.isActive(), 'the first run to become idle');
          expect(await factory.dispatchNotifications()).toBe(0);
          await factory.retryDispatcher.runOnce(retryAttempt);
        }
        await first;
        expect(await factory.dispatchNotifications()).toBe(0);
        await factory.retryDispatcher.runOnce(new Date('2030-01-02T00:00:00Z'));
        expect(await factory.notifications()).toEqual([]);
        expect((await factory.pendingStarts())[0]).toMatchObject({ status: 'sent', attempts: busy ? 2 : 1 });
        expect(factory.prompts.reduce((total, prompt) => total + kickoffsIn(prompt), 0)).toBe(
          state === 'stopped' ? 0 : 1,
        );
        if (state !== 'stopped') {
          expect(factory.prompts.at(-1)).toContain(KICKOFF);
          expect(factory.runUsers.at(-1)).toMatchObject({ workosId: 'user-1' });
        }
        expect(factory.runEnds).toEqual([
          ...(busy ? [{ status: 'done' }] : []),
          ...(state === 'stopped' ? [] : [{ status: 'done', boardStarted: true }]),
        ]);
      } finally {
        factory.releaseBusyRun();
      }
    },
  );
});
