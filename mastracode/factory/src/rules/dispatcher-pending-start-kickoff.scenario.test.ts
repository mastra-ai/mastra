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
async function mountFactory() {
  let releaseBusyRun!: () => void;
  const busyRun = new Promise<void>(resolve => {
    releaseBusyRun = resolve;
  });
  let holdNextRun = false;
  const prompts: string[] = [];
  const model = new MastraLanguageModelV2Mock({
    doStream: async ({ prompt }) => {
      prompts.push(JSON.stringify(prompt));
      if (holdNextRun) {
        holdNextRun = false;
        return { stream: textStream('busy', busyRun) };
      }
      return { stream: textStream('noted') };
    },
  });
  const memoryStorage = new InMemoryStore();
  const agent = new Agent({
    id: 'factory-agent',
    name: 'factory agent',
    instructions: 'You work Factory cards.',
    model,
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
  const session = await controller.createSession({ id: 'session-1', resourceId: PROJECT_ID, ownerId: 'user-1' });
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

  const dispatcher = new FactoryDecisionDispatcher({
    controller,
    boards: autoStartingBoards(),
    transitionService: new FactoryTransitionService({ storage, configVersion: 'rules-v1' }),
    storage,
    ownerId: 'worker-1',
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
    dispatcher,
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
  // COR-1678: a high-priority kickoff sent to a busy thread is answered `deliver`
  // for a summary signal while the record stays pending. The dispatcher took that
  // as a delivery that might be dropped, waited for the run to end and resent the
  // kickoff under a new dedupe key, so the agent got it once per resend and once
  // more when core's dispatch pass delivered the original pending record.
  it.each([
    { state: 'busy', busy: true },
    { state: 'idle', busy: false },
  ])('the agent is given a card kickoff once when the run is started while its session is $state', async ({ busy }) => {
    const factory = await mountFactory();
    if (busy) {
      factory.holdNextRun();
      void factory.session.sendMessage({ content: 'keep working' }).catch(() => {});
      await waitFor(() => factory.prompts.length === 1, 'the busy run to reach the model');
    }

    const dispatching = factory.dispatcher.runOnce(new Date('2030-01-01T00:00:00Z'));
    if (busy) {
      await waitFor(async () => (await factory.notifications()).length > 0, 'the kickoff to reach core');
      factory.releaseBusyRun();
    }
    await dispatching;
    await waitFor(
      async () => (await factory.pendingStarts())[0]?.status === 'sent',
      'the pending start to be marked sent',
    );
    const promptsBeforePass = factory.prompts.length;
    // A record left pending is delivered by this pass into the idle thread, which starts one more run.
    const deliveredByPass = await factory.dispatchNotifications();
    await waitFor(
      () => factory.prompts.length >= promptsBeforePass + Math.min(deliveredByPass, 1),
      'a run started by the dispatch pass to reach the model',
    );

    expect(factory.prompts.at(-1)).toContain(KICKOFF);
    expect(kickoffsIn(factory.prompts.at(-1))).toBe(1);
    const records = await factory.notifications();
    expect(records.filter(record => record.kind === 'run-kickoff')).toEqual([
      expect.objectContaining({ status: 'delivered' }),
    ]);
    expect((await factory.pendingStarts())[0]?.status).toBe('sent');
    // Only the run that took the kickoff ends as one the board started.
    await waitFor(() => factory.runEnds.length === (busy ? 2 : 1), 'every run to end');
    expect(factory.runEnds).toEqual([...(busy ? [{ status: 'done' }] : []), { status: 'done', boardStarted: true }]);
  });
});
