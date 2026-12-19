import { Agent } from '@mastra/core/agent';
import { agentThreadStreamRuntime } from '@mastra/core/agent/durable';
import { AgentController } from '@mastra/core/agent-controller';
import type { AgentControllerEvent } from '@mastra/core/agent-controller';
import { MockMemory } from '@mastra/core/memory';
import { InMemoryStore } from '@mastra/core/storage';
import type { WorkflowsStorage } from '@mastra/core/storage';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import { createTool } from '@mastra/core/tools';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';

import { ProjectSessions } from '../routes/project-sessions.js';
import type { SourceControlSession } from '../storage/domains/source-control/base.js';
import { parkedRunSnapshot } from './__tests__/parked-run.js';
import { migrateSessionResources, sessionMemoryResource } from './resource-migration.js';
import type { RowSession } from './session-rows.js';
import { leasedThreadRuns, processSessionRuns, readSessionRuns } from './session-runs.js';
import type { SessionRunSources, ThreadRun } from './session-runs.js';

const PROJECT = 'fp1';
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

function row(
  sessionId: string,
  { userId = 'u1', visibility = 'org' }: { userId?: string; visibility?: RowSession['visibility'] } = {},
): RowSession {
  return { id: sessionId, sessionId, userId, title: sessionId, visibility, updatedAt: new Date(0) };
}

/**
 * What the session routes ask for one reader: the sessions it sees, the sessions the project's cards name,
 * and the resource their run bindings put them on.
 */
function query(
  rows: RowSession[],
  { viewer = 'u1', cards = [], bound = {} }: { viewer?: string; cards?: string[]; bound?: Record<string, string> } = {},
) {
  const sessions = new ProjectSessions(rows);
  return {
    orgId: 'org1',
    factoryProjectId: PROJECT,
    viewerUserId: viewer,
    seen: sessions.seenBy(viewer),
    cardSessionIds: new Set(cards),
    runResources: new Map(Object.entries(bound)),
    session: (sessionId: string) => sessions.get(sessionId),
  };
}

const facts = (running: string[], parked: string[]) => ({ running: new Set(running), parked: new Set(parked) });

afterEach(() => {
  agentThreadStreamRuntime.resetForTests();
});

describe('a Factory session on a real controller', () => {
  /**
   * A session whose run holds until `ask()` lets it call a tool that needs a person's approval, which
   * parks it: the run in flight, then the parked run, as core writes them.
   */
  async function sessionAsking({ sessionId = 'chat', resourceId = PROJECT } = {}) {
    let ask!: () => void;
    const asked = new Promise<void>(resolve => (ask = resolve));
    const model = new MastraLanguageModelV2Mock({
      doStream: async () => ({
        stream: new ReadableStream({
          async start(stream) {
            stream.enqueue({ type: 'stream-start', warnings: [] });
            await asked;
            stream.enqueue({ type: 'tool-call', toolCallId: 'call-1', toolName: 'deploy', input: '{}' });
            stream.enqueue({ type: 'finish', finishReason: 'tool-calls', usage });
            stream.close();
          },
        }),
      }),
    });
    const deploy = createTool({
      id: 'deploy',
      description: 'deploy the app',
      inputSchema: z.object({}),
      requireApproval: true,
      execute: async () => ({ deployed: true }),
    });
    const storage = new InMemoryStore();
    const memory = new MockMemory({ storage });
    const controller = new AgentController({
      id: 'code',
      storage,
      memory,
      modes: [
        {
          id: 'build',
          name: 'Build',
          default: true,
          agent: new Agent({ id: 'agent', name: 'agent', instructions: 'test', model, tools: { deploy } }),
        },
      ],
    });
    await controller.init();
    // A Factory session's own thread carries its id, under its project's resource once shared.
    const session = await controller.createSession({ id: sessionId, resourceId, threadId: sessionId });
    const events: AgentControllerEvent[] = [];
    session.subscribe(event => events.push(event));
    const hosts: Record<string, SessionRunSources> = {
      'a host whose runs go through this process': processSessionRuns({
        activeRuns: () => controller.listActiveThreadRuns(),
        storage,
      }),
      'a host that reads thread leases': {
        sharedResource: factoryProjectId => factoryProjectId,
        runs: leasedThreadRuns(() => session.machinery.getAgent().getPubSub()),
        workflows: () => storage.getStore('workflows'),
      },
    };
    return { controller, session, events, ask, hosts, storage, memory };
  }

  it('shows the session working while its run streams, then waiting once the run asks for approval', async () => {
    const { session, events, ask, hosts } = await sessionAsking();
    const reader = query([row('chat'), row('quiet')]);

    void session.sendMessage({ content: 'ship it' }).catch(() => {});
    await vi.waitFor(() => expect(session.run.isRunning()).toBe(true));
    for (const [host, sources] of Object.entries(hosts)) {
      await expect(readSessionRuns(sources, reader), host).resolves.toEqual(facts(['chat'], []));
    }

    ask();
    await vi.waitFor(() => expect(events.some(event => event.type === 'tool_approval_required')).toBe(true));
    for (const [host, sources] of Object.entries(hosts)) {
      // The parked run still holds its thread, so the session stays listed as running: a reader that
      // watches for a run's end does not take the wait for one.
      await vi.waitFor(async () =>
        expect(await readSessionRuns(sources, reader), host).toEqual(facts(['chat'], ['chat'])),
      );
    }

    // No event says the gate was answered, so Factory announces the gated call's end: no one waits by then.
    const readOnAnswer = new Promise(resolve => {
      const stop = session.subscribe(event => {
        if (event.type !== 'tool_end') return;
        stop();
        resolve(Promise.all(Object.values(hosts).map(sources => readSessionRuns(sources, reader))));
      });
    });
    expect(session.respondToToolApproval({ decision: 'approve', toolCallId: 'call-1' })).toEqual({ accepted: true });
    await expect(readOnAnswer).resolves.toEqual(Object.values(hosts).map(() => facts(['chat'], [])));
  });

  it('shows a session isolated for untrusted work waiting, though its run sits under its own id', async () => {
    // A run on a pull request keeps its own resource, so it neither reads nor plants the project's memory.
    const { session, events, ask, hosts } = await sessionAsking({ sessionId: 'review', resourceId: 'review' });
    const reader = query([row('review'), row('quiet')], { cards: ['review'], bound: { review: 'review' } });

    void session.sendMessage({ content: 'review the pull request' }).catch(() => {});
    await vi.waitFor(() => expect(session.run.isRunning()).toBe(true));
    for (const [host, sources] of Object.entries(hosts)) {
      await expect(readSessionRuns(sources, reader), host).resolves.toEqual(facts(['review'], []));
    }

    ask();
    await vi.waitFor(() => expect(events.some(event => event.type === 'tool_approval_required')).toBe(true));
    for (const [host, sources] of Object.entries(hosts)) {
      await vi.waitFor(async () =>
        expect(await readSessionRuns(sources, reader), host).toEqual(facts(['review'], ['review'])),
      );
    }
  });

  it("doesn't show a session waiting on a run it parked before its resources moved, since no one can answer that run", async () => {
    // Stored before resources were shared: the session's thread, and the run it parks, sit under its id.
    const { controller, session, events, ask, hosts, storage, memory } = await sessionAsking({ resourceId: 'chat' });
    void session.sendMessage({ content: 'ship it' }).catch(() => {});
    ask();
    await vi.waitFor(() => expect(events.some(event => event.type === 'tool_approval_required')).toBe(true));
    const agent = session.machinery.getAgent();
    await vi.waitFor(async () =>
      expect(await agent.listSuspendedRuns({ threadId: 'chat', resourceId: 'chat' })).toMatchObject({ total: 1 }),
    );

    const sideSession = { sessionId: 'chat', userId: 'u1', factoryProjectId: PROJECT, branch: 'user/session-chat' };
    await migrateSessionResources({
      sessions: {
        listSessionsAwaitingResourceMigration: async () => [
          { ...sideSession, visibility: 'org', originSessionId: 'origin' } as SourceControlSession,
        ],
        markResourcesMigrated: async () => {},
      },
      workItems: { listRunBoundItems: async () => [], moveRunBindingsToResource: async () => 0 },
      integrations: { moveSubscriptionsToResource: async () => 0 },
      memory: (await storage.getStore('memory'))!,
      threads: memory,
    });

    // The thread now sits under the project's resource and the run under the session's id. A stored approval
    // is answered under the thread's resource, so no one can answer this run and the session waits on no one.
    await expect(memory.getThreadById({ threadId: 'chat' })).resolves.toMatchObject({ resourceId: PROJECT });
    const reopened = await controller.createSession({ id: 'chat-reopened', resourceId: PROJECT, threadId: 'chat' });
    await expect(reopened.hasPersistedToolApproval('call-1')).resolves.toBe(false);
    // Factory moves sessions when it starts, in a process that runs nothing yet.
    const restarted = {
      ...hosts,
      'a host whose runs go through this process': processSessionRuns({ activeRuns: () => [], storage }),
    };
    for (const [host, sources] of Object.entries(restarted)) {
      await expect(readSessionRuns(sources, query([row('chat')])), host).resolves.toEqual(facts([], []));
    }
  });

  it("doesn't show a session waiting on a run it parked before its owner shared it, since no one can answer that run", async () => {
    // A private session's thread, and the run it parks, sit under its owner.
    const { controller, session, events, ask, hosts, storage, memory } = await sessionAsking({ resourceId: 'u1' });
    void session.sendMessage({ content: 'ship it' }).catch(() => {});
    ask();
    await vi.waitFor(() => expect(events.some(event => event.type === 'tool_approval_required')).toBe(true));
    const agent = session.machinery.getAgent();
    await vi.waitFor(async () =>
      expect(await agent.listSuspendedRuns({ threadId: 'chat', resourceId: 'u1' })).toMatchObject({ total: 1 }),
    );
    // Factory refuses a visibility change while the session runs, so this follows a restart.
    const restarted = {
      ...hosts,
      'a host whose runs go through this process': processSessionRuns({ activeRuns: () => [], storage }),
    };
    const stillPrivate = query([row('chat', { visibility: 'private' })]);
    await expect(
      readSessionRuns(restarted['a host whose runs go through this process'], stillPrivate),
    ).resolves.toEqual(facts([], ['chat']));

    // Sharing moves the thread to the project's resource. The run stays under its owner.
    await memory.updateThreadResourceId({ threadId: 'chat', resourceId: PROJECT });
    const reopened = await controller.createSession({ id: 'chat-reopened', resourceId: PROJECT, threadId: 'chat' });
    await expect(reopened.hasPersistedToolApproval('call-1')).resolves.toBe(false);
    for (const [host, sources] of Object.entries(restarted)) {
      await expect(readSessionRuns(sources, query([row('chat')])), host).resolves.toEqual(facts([], []));
    }
  });

  it('shows a shared session waiting when the resource migration left its thread under its owner', async () => {
    // The migration puts a session a person started under its owner, shared or not, and its next runs park there.
    const started = { sessionId: 'chat', userId: 'u1', factoryProjectId: PROJECT, branch: 'user/session-chat' };
    expect(
      sessionMemoryResource({ ...started, visibility: 'org', originSessionId: null } as SourceControlSession, []),
    ).toEqual({ owner: 'user', resourceId: 'u1' });
    const { session, events, ask, hosts, storage } = await sessionAsking({ resourceId: 'u1' });
    const shared = query([row('chat')]);
    void session.sendMessage({ content: 'ship it' }).catch(() => {});
    ask();
    await vi.waitFor(() => expect(events.some(event => event.type === 'tool_approval_required')).toBe(true));

    // Only memory says where the thread sits now, so only a host that reads it, as the deployed Factory does.
    const host = hosts['a host whose runs go through this process']!;
    await vi.waitFor(async () => expect(await readSessionRuns(host, shared)).toEqual(facts(['chat'], ['chat'])));
    const restarted = processSessionRuns({ activeRuns: () => [], storage });
    await expect(readSessionRuns(restarted, shared)).resolves.toEqual(facts([], ['chat']));
  });
});

describe('readSessionRuns', () => {
  async function workflowsStore() {
    const workflows = await new InMemoryStore().getStore('workflows');
    if (!workflows) throw new Error('Missing workflows store');
    return workflows;
  }

  function park(workflows: WorkflowsStorage, runId: string, thread: { threadId: string; resourceId: string }) {
    return workflows.persistWorkflowSnapshot({
      workflowName: 'agentic-loop',
      runId,
      resourceId: thread.resourceId,
      snapshot: parkedRunSnapshot(runId, thread),
    });
  }

  function sources(
    workflows: WorkflowsStorage | undefined,
    runs: ThreadRun[],
    stamps: Record<string, string> = {},
  ): SessionRunSources {
    return {
      sharedResource: factoryProjectId => factoryProjectId,
      runs: () => runs,
      workflows: () => workflows,
      sessionOfThread: ({ threadId }) => stamps[threadId],
    };
  }

  it('shows a session working when a newer run holds its thread past a parked one', async () => {
    const workflows = await workflowsStore();
    await park(workflows, 'old', { threadId: 'chat', resourceId: PROJECT });

    await expect(
      readSessionRuns(
        sources(workflows, [{ runId: 'new', threadId: 'chat', resourceId: PROJECT }]),
        query([row('chat')]),
      ),
    ).resolves.toEqual(facts(['chat'], []));
    // A parked run keeps its thread's lease while it stays warm: its session waits, and still holds a run.
    await expect(
      readSessionRuns(
        sources(workflows, [{ runId: 'old', threadId: 'chat', resourceId: PROJECT }]),
        query([row('chat')]),
      ),
    ).resolves.toEqual(facts(['chat'], ['chat']));
  });

  it("shows a session's later thread, which names it, and leaves a thread naming a private session under the project's resource out", async () => {
    const workflows = await workflowsStore();
    await park(workflows, 'asks', { threadId: 'later-thread', resourceId: 'u1' });
    const runs = [
      { runId: 'a', threadId: 'second-thread', resourceId: PROJECT },
      { runId: 'b', threadId: 'planted', resourceId: PROJECT },
    ];
    const stamps = { 'second-thread': 'shared', 'later-thread': 'mine', planted: 'mine' };

    await expect(
      readSessionRuns(sources(workflows, runs, stamps), query([row('shared'), row('mine', { visibility: 'private' })])),
    ).resolves.toEqual(facts(['shared'], ['mine']));
  });

  it("keeps runs under another person's resource from a reader, but reaches a card's session and an old session under its own id", async () => {
    const workflows = await workflowsStore();
    await park(workflows, 'theirs-asks', { threadId: 'theirs', resourceId: 'u2' });
    const runs = [
      { runId: 'a', threadId: 'mine', resourceId: 'u2' },
      { runId: 'b', threadId: 'their-card', resourceId: PROJECT },
      { runId: 'c', threadId: 'old-thread', resourceId: 'old' },
    ];
    const reader = query(
      [
        row('mine'),
        row('theirs', { userId: 'u2', visibility: 'private' }),
        row('their-card', { userId: 'u2', visibility: 'private' }),
        row('old'),
      ],
      { cards: ['their-card'] },
    );

    await expect(readSessionRuns(sources(workflows, runs), reader)).resolves.toEqual(facts(['their-card', 'old'], []));
  });

  it("reaches a private session a person put on a card where its binding put the run, but no other name under that person's resource", async () => {
    const workflows = await workflowsStore();
    // A trusted run keeps the resource its session already had: its owner's, for a private session.
    await park(workflows, 'their-card-asks', { threadId: 'their-card', resourceId: 'u2' });
    const runs = [
      { runId: 'their-card-asks', threadId: 'their-card', resourceId: 'u2' },
      { runId: 'a', threadId: 'their-other', resourceId: 'u2' },
      { runId: 'b', threadId: 'planted', resourceId: 'u2' },
    ];
    const sessions = [
      row('their-card', { userId: 'u2', visibility: 'private' }),
      row('their-other', { userId: 'u2', visibility: 'private' }),
      row('her-card', { userId: 'u3', visibility: 'private' }),
    ];
    const cards = { cards: ['their-card', 'her-card'], bound: { 'their-card': 'u2', 'her-card': 'u3' } };
    const source = sources(workflows, runs, { planted: 'her-card' });

    await expect(readSessionRuns(source, query(sessions, { ...cards, viewer: 'u2' }))).resolves.toEqual(
      facts(['their-card', 'their-other'], ['their-card']),
    );
    await expect(readSessionRuns(source, query(sessions, cards))).resolves.toEqual(
      facts(['their-card'], ['their-card']),
    );
  });

  it("lists parked runs only under the project's, the reader's and the cards' bound resources, so others' parked runs cost the read nothing", async () => {
    const workflows = await workflowsStore();
    await park(workflows, 'shared-asks', { threadId: 'chat', resourceId: PROJECT });
    await park(workflows, 'review-asks', { threadId: 'review', resourceId: 'review' });
    const listings = vi.spyOn(workflows, 'listWorkflowRuns');
    const reader = query([row('chat'), row('review')], { cards: ['review'], bound: { review: 'review' } });

    await expect(readSessionRuns(sources(workflows, []), reader)).resolves.toEqual(facts([], ['chat', 'review']));
    const before = listings.mock.calls.length;
    expect(new Set(listings.mock.calls.map(([filter]) => filter?.resourceId))).toEqual(
      new Set([PROJECT, 'u1', 'review']),
    );

    for (let i = 0; i < 150; i++) {
      await park(workflows, `elsewhere-${i}`, { threadId: `thread-${i}`, resourceId: `other-project-${i % 3}` });
    }
    listings.mockClear();
    await expect(readSessionRuns(sources(workflows, []), reader)).resolves.toEqual(facts([], ['chat', 'review']));
    expect(listings).toHaveBeenCalledTimes(before);
  });

  it('reads no parked run where the host stores none, and refuses to answer when parked runs cannot be listed', async () => {
    const runs = [{ runId: 'a', threadId: 'chat', resourceId: PROJECT }];
    await expect(readSessionRuns(sources(undefined, runs), query([row('chat')]))).resolves.toEqual(facts(['chat'], []));

    const workflows = await workflowsStore();
    workflows.listWorkflowRuns = async () => {
      throw new Error('store down');
    };
    await expect(readSessionRuns(sources(workflows, runs), query([row('chat')]))).rejects.toThrow('store down');
  });
});
