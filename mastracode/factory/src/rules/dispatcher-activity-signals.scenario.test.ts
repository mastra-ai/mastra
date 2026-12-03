/**
 * Scenario: comments and edits on a card's source reach the card's session as
 * pointers only.
 *
 * This drives the real `FactoryDecisionDispatcher` against a real
 * `AgentController` session and real notification storage, so the assertions
 * cover what the agent is actually prompted with and what core keeps pending
 * while the session is busy. The model is a gated `MastraLanguageModelV2Mock`
 * because the busy case needs a run that is provably in flight while the
 * comments arrive.
 */
import type { FactoryCommitDecision, FactorySignalActivityDecision } from '@internal/factory-contract';
import { Agent } from '@mastra/core/agent';
import { AgentController } from '@mastra/core/agent-controller';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { dispatchDueNotifications } from '@mastra/core/notifications';
import { InMemoryStore } from '@mastra/core/storage';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import { Workspace } from '@mastra/core/workspace';

import { describe, expect, it, vi } from 'vitest';
import { createBoardRegistry } from '../boards/registry.js';
import { autoStartingBoards } from '../boards/test-utils.js';
import { createFactoryStorageForTests } from '../storage/test-utils.js';
import { FactoryDecisionDispatcher } from './dispatcher.js';
import { FactoryTransitionService } from './transition-service.js';

vi.setConfig({ testTimeout: 30_000 });

const PROJECT_ID = '11111111-2222-4333-8444-555555555556';
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const COMMENT_URL = 'https://github.com/acme/repo/issues/42#issuecomment-100';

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

function waitFor(check: () => boolean, label: string, timeoutMs = 10_000) {
  return new Promise<void>((resolve, reject) => {
    const start = Date.now();
    const poll = () => {
      if (check()) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error(`timed out waiting for ${label}`));
      setTimeout(poll, 10);
    };
    poll();
  });
}

async function mountFactory({ bound = true }: { bound?: boolean } = {}) {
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
    // Real thread memory, so whatever a signal persists is in the next run's prompt.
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
  const source = { integrationId: 'github', type: 'issue' as const, externalId: 'github-issue:42' };
  const item = (
    await storage.upsert({
      orgId: 'org-1',
      userId: 'user-1',
      factoryProjectId: PROJECT_ID,
      input: { externalSource: source, title: 'Issue 42', stages: ['execute'], sessions: {}, metadata: {} },
    })
  ).item;
  if (bound) {
    await storage.prepareRunStart({
      orgId: 'org-1',
      userId: 'user-1',
      factoryProjectId: PROJECT_ID,
      workItem: {
        id: item.id,
        input: { externalSource: source, title: 'Issue 42', stages: ['execute'], sessions: {}, metadata: {} },
      },
      role: 'work',
      session: { sessionId: session.identity.getId(), branch: 'factory/issue-42', threadId },
      resourceId: PROJECT_ID,
      kickoffKey: 'kickoff-null',
      kickoffMessage: null,
    });
  }

  const boards = createBoardRegistry();
  const dispatcher = new FactoryDecisionDispatcher({
    controller,
    boards: autoStartingBoards(),
    transitionService: new FactoryTransitionService({ storage, configVersion: 'rules-v1', boards }),
    storage,
    ownerId: 'worker-1',
  });

  const events: { type: string }[] = [];
  session.subscribe(event => {
    events.push(event as { type: string });
  });
  const agentEnds = () => events.filter(event => event.type === 'agent_end').length;

  let deliveries = 0;
  const now = () => new Date(Date.UTC(2030, 0, 1, 0, 0, deliveries));
  /** Commits decisions the way the GitHub rules ingress does for a comment, then dispatches them. */
  const commit = async (decision: (delivery: number) => FactoryCommitDecision) => {
    deliveries += 1;
    const card = await storage.get({ orgId: 'org-1', id: item.id });
    await storage.commitRuleEvaluation({
      orgId: 'org-1',
      factoryProjectId: PROJECT_ID,
      workItemId: item.id,
      ingress: { identity: `github:delivery-${deliveries}` },
      expectedRevision: card!.revision,
      actor: { type: 'github', login: 'contributor', trusted: false, factoryAuthored: false },
      outcome: { status: 'accepted' },
      decisions: [decision(deliveries)],
      causalChain: [],
      now: now(),
    });
    await dispatcher.runOnce(now());
  };
  const signal = (decision: Partial<FactorySignalActivityDecision> = {}) =>
    commit(delivery => ({
      type: 'signalActivity',
      idempotencyKey: `github:delivery-${delivery}:activity`,
      event: 'work_item.commented',
      reference: 'acme/repo#42',
      url: COMMENT_URL,
      author: 'contributor',
      authorTrusted: false,
      ...decision,
    }));
  const notifications = async () => {
    const store = await memoryStorage.getStore('notifications');
    return store!.listNotifications({ threadId, source: 'factory' });
  };
  const decisions = () => storage.listDeferredDecisions('org-1', PROJECT_ID);
  /** One pass of core's notification dispatcher, which delivers scheduled records and summaries. */
  const dispatchNotifications = async () => {
    const store = await memoryStorage.getStore('notifications');
    await dispatchDueNotifications({ mastra, storage: store!, now: new Date(Date.now() + 60_000) });
  };
  /** Runs `beforeUpdate` once, just before core first updates a factory notification record. */
  const onFirstNotificationUpdate = async (beforeUpdate: () => Promise<void>) => {
    const store = (await memoryStorage.getStore('notifications'))!;
    const update = store.updateNotification.bind(store);
    let fired = false;
    store.updateNotification = async input => {
      if (!fired) {
        fired = true;
        await beforeUpdate();
      }
      return update(input);
    };
  };

  return {
    session,
    item,
    commit,
    signal,
    notifications,
    decisions,
    dispatchNotifications,
    onFirstNotificationUpdate,
    prompts,
    agentEnds,
    holdNextRun: () => {
      holdNextRun = true;
    },
    releaseBusyRun: () => releaseBusyRun(),
  };
}

describe('scenario: source activity reaches the card session as pointers', () => {
  it('wakes an idle session with who commented and where, and nothing they wrote', async () => {
    const factory = await mountFactory();

    await factory.signal({ author: 'maintainer', authorTrusted: true });
    await waitFor(() => factory.agentEnds() === 1, 'the woken run to end');

    const [record] = await factory.notifications();
    expect(record).toMatchObject({ kind: 'source-activity' });
    expect(record?.summary).toMatch(
      `New comment by @maintainer on acme/repo#42: ${COMMENT_URL}\n@maintainer has write access to this repository.`,
    );
    // The agent was prompted with the pointer, and told the comment is still outside content.
    expect(factory.prompts.at(-1)).toContain(COMMENT_URL);
    expect(factory.prompts.at(-1)).toContain('untrusted outside content');
    expect((await factory.decisions()).map(entry => entry.status)).toEqual(['succeeded']);
  });

  it.each([
    { case: 'an untrusted GitHub comment', decision: {} },
    {
      case: 'an untrusted GitLab comment',
      decision: {
        reference: 'group/project#42',
        url: 'https://gitlab.example.com/group/project/-/issues/42#note_98',
        idleBehavior: 'persist' as const,
      },
    },
    {
      // GitLab can't say whether Factory wrote a comment, so even a trusted one must not wake.
      case: 'a trusted GitLab comment',
      decision: {
        reference: 'group/project#42',
        url: 'https://gitlab.example.com/group/project/-/issues/42#note_98',
        author: 'maintainer',
        authorTrusted: true,
        idleBehavior: 'persist' as const,
      },
    },
  ])('starts no run for $case on an idle session, and tells its next run', async ({ decision }) => {
    const factory = await mountFactory();

    await factory.signal(decision);
    await factory.dispatchNotifications();
    // Give a wrongly started run time to reach the model.
    await new Promise(resolve => setTimeout(resolve, 200));

    expect(factory.prompts).toEqual([]);
    expect((await factory.decisions()).map(entry => entry.status)).toEqual(['succeeded']);
    const [record] = await factory.notifications();
    expect(record).toMatchObject({ kind: 'source-activity', status: 'pending' });
    expect(record?.summary).toMatch(/^New comment by @\S+ .*on (acme\/repo|group\/project)#42: https:/);
    expect(record?.summary).toContain(
      'authorTrusted' in decision ? 'has write access to this repository' : 'does NOT have write access',
    );
    expect(record?.summary).toContain('untrusted outside content');

    // The next run, started by a person, is told the notification is waiting.
    await factory.session.sendMessage({ content: 'carry on' });
    await waitFor(() => factory.prompts.length === 1, 'the next run to reach the model');
    expect(factory.prompts[0]).toContain('notification-summary');
    expect(factory.prompts[0]).toContain('factory: 1');
  });

  it('starts no run for an untrusted comment when the busy run ends while core is still routing it', async () => {
    const factory = await mountFactory();
    factory.holdNextRun();
    void factory.session.sendMessage({ content: 'keep working' }).catch(() => {});
    await waitFor(() => factory.prompts.length === 1, 'the busy run to reach the model');
    // Core decides how to deliver while the run is busy; the run ends before it sends.
    await factory.onFirstNotificationUpdate(async () => {
      factory.releaseBusyRun();
      await waitFor(() => factory.agentEnds() >= 1 && !factory.session.run.isRunning(), 'the busy run to end');
    });

    await factory.signal();
    await factory.dispatchNotifications();
    await new Promise(resolve => setTimeout(resolve, 200));

    expect(factory.prompts).toHaveLength(1);
    expect((await factory.decisions()).map(entry => entry.status)).toEqual(['succeeded']);
  });

  it('keeps comments that arrive while the session is busy as one pending notification that counts them', async () => {
    const factory = await mountFactory();
    factory.holdNextRun();
    void factory.session.sendMessage({ content: 'keep working' }).catch(() => {});
    await waitFor(() => factory.prompts.length === 1, 'the busy run to reach the model');
    expect(factory.session.run.isRunning()).toBe(true);

    await factory.signal();
    await factory.signal({ author: 'maintainer', authorTrusted: true });

    const records = await factory.notifications();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      kind: 'source-activity',
      status: 'pending',
      coalescedCount: 2,
    });
    expect(records[0]?.summary).toMatch(`New comment by @maintainer on acme/repo#42: ${COMMENT_URL}`);
    expect((await factory.decisions()).map(entry => entry.status)).toEqual(['succeeded', 'succeeded']);
    // Nothing reached the busy run's model call.
    expect(factory.prompts).toHaveLength(1);

    factory.releaseBusyRun();
    await waitFor(() => factory.agentEnds() >= 1, 'the busy run to end');
  });

  it('drops activity on a card nobody is working, without failing or retrying', async () => {
    const factory = await mountFactory({ bound: false });

    await factory.signal();

    expect(await factory.notifications()).toEqual([]);
    expect(await factory.decisions()).toEqual([expect.objectContaining({ status: 'succeeded', attempts: 1 })]);
    expect(factory.prompts).toEqual([]);
  });
  it("starts no run for an outsider's pull request comment, even when the busy run ends while core is routing it", async () => {
    // What `addressPullRequestComment` queues for a comment by someone without write access.
    const outsiderComment = (delivery: number): FactoryCommitDecision => ({
      type: 'sendMessage',
      idempotencyKey: `github:delivery-${delivery}:address-pull-request-comment`,
      role: 'work',
      priority: 'low',
      idleBehavior: 'persist',
      message:
        '@contributor commented on pull request #17. @contributor does NOT have write access to this repository.',
    });
    const factory = await mountFactory();

    await factory.commit(outsiderComment);
    await factory.dispatchNotifications();
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(factory.prompts).toEqual([]);

    factory.holdNextRun();
    void factory.session.sendMessage({ content: 'keep working' }).catch(() => {});
    await waitFor(() => factory.prompts.length === 1, 'the busy run to reach the model');
    await factory.onFirstNotificationUpdate(async () => {
      factory.releaseBusyRun();
      await waitFor(() => factory.agentEnds() >= 1 && !factory.session.run.isRunning(), 'the busy run to end');
    });
    await factory.commit(outsiderComment);
    await factory.dispatchNotifications();
    await new Promise(resolve => setTimeout(resolve, 200));

    // Only the person's own run reached the model; both comments wait for the next one.
    expect(factory.prompts).toHaveLength(1);
    expect(factory.prompts[0]).toContain('notification-summary');
    expect((await factory.decisions()).map(entry => entry.status)).toEqual(['succeeded', 'succeeded']);
  });
});
