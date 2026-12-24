/**
 * A session's approval settings decide whether a tool call waits for a person, wherever the step
 * runs and whichever host has the session loaded. (COR-1719)
 */
import { createOpenAI } from '@ai-sdk/openai-v5';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { Agent } from '../../agent';
import { agentThreadStreamRuntime } from '../../agent/thread-stream-runtime';
import { InMemoryServerCache } from '../../cache';
import { EventEmitterPubSub } from '../../events';
import type { PubSub } from '../../events/pubsub';
import { useLoopScenarioAimock } from '../../loop/test-utils/aimock/aimock-scenario';
import { Mastra } from '../../mastra';
import { sharedBroker } from '../../mastra/test-utils/shared-broker';
import {
  MASTRA_THREAD_BRANCH_METADATA_KEY,
  MASTRA_THREAD_BRANCH_PARENT_METADATA_KEY,
  MASTRA_THREAD_BRANCH_STATE_METADATA_KEY,
} from '../../memory/branching';
import { MockMemory } from '../../memory/mock';
import { InMemoryStore } from '../../storage/mock';
import { createTool } from '../../tools';
import { AgentController } from '../agent-controller';
import type { Session } from '../session';
import { createMockWorkspace } from '../test-utils';
import type { AgentControllerEvent } from '../types';

type State = { yolo?: boolean; smartEditing?: boolean };

/** The classes one process builds a host from. A worker process loads its own copies. */
type Modules = {
  Agent: typeof Agent;
  AgentController: typeof AgentController;
  Mastra: typeof Mastra;
  MockMemory: typeof MockMemory;
  InMemoryServerCache: typeof InMemoryServerCache;
  createTool: typeof createTool;
  createMockWorkspace: typeof createMockWorkspace;
};

const thisProcess: Modules = {
  Agent,
  AgentController,
  Mastra,
  MockMemory,
  InMemoryServerCache,
  createTool,
  createMockWorkspace,
};

/** Loads a second copy of every module, so the worker shares no in-memory run registry with the API. */
async function anotherProcess(): Promise<Modules> {
  vi.resetModules();
  return {
    Agent: (await import('../../agent')).Agent,
    AgentController: (await import('../agent-controller')).AgentController,
    Mastra: (await import('../../mastra')).Mastra,
    MockMemory: (await import('../../memory/mock')).MockMemory,
    InMemoryServerCache: (await import('../../cache')).InMemoryServerCache,
    createTool: (await import('../../tools')).createTool,
    createMockWorkspace: (await import('../test-utils')).createMockWorkspace,
  };
}

const getMock = useLoopScenarioAimock();

function setup(engine: 'plain' | 'evented') {
  const llm = getMock();
  // Reply once the latest message is a tool result, so each new turn calls the tool again.
  llm.on({ endpoint: 'chat', predicate: req => req.messages.at(-1)?.role === 'tool' }, { content: 'Done.' });
  llm.on({ endpoint: 'chat' }, { toolCalls: [{ id: 'lookup-call', name: 'lookup', arguments: {} }] });
  const storage = new InMemoryStore();
  const executed: string[] = [];
  const hosts: Mastra[] = [];

  const host = async ({
    modules = thisProcess,
    pubsub = new EventEmitterPubSub(),
    workers = true,
    channelAutoApprove = false,
  }: { modules?: Modules; pubsub?: PubSub; workers?: boolean; channelAutoApprove?: boolean } = {}) => {
    const model = createOpenAI({ apiKey: 'aimock', baseURL: `${llm.url.replace(/\/+$/, '')}/v1` });
    const agent = new modules.Agent({
      id: 'approval-agent',
      name: 'Approval',
      instructions: 'Look things up.',
      model: model('gpt-4o-mini'),
      memory: new modules.MockMemory({ storage }),
      ...(engine === 'evented' && { durable: { executionEngine: 'evented' as const } }),
      tools: {
        lookup: modules.createTool({
          id: 'lookup',
          description: 'Look something up',
          inputSchema: z.object({}),
          execute: async () => {
            executed.push('lookup');
            return { found: true };
          },
        }),
      },
    });
    const controller = new modules.AgentController<State>({
      id: 'approval-controller',
      workspace: modules.createMockWorkspace(),
      initialState: { yolo: true, smartEditing: true },
      modes: [{ id: 'build', name: 'Build', default: true, agent }],
      toolCategoryResolver: () => 'mcp',
      ...(channelAutoApprove && { channels: { adapters: { slack: { name: 'slack', userName: 'bot' } as any } } }),
    });
    const mastra = new modules.Mastra({
      agents: { agent },
      agentControllers: { controller },
      storage,
      cache: new modules.InMemoryServerCache(),
      pubsub,
      ...(!workers && { workers: false as const }),
      logger: false,
    });
    await controller.init();
    if (workers) await mastra.startWorkers();
    if (channelAutoApprove) {
      // What an inbound message from an adapter that can't render approval buttons records on the
      // host that received it: this resource's runs auto-approve.
      (controller.getChannels() as unknown as { autoApproveResourceIds: Set<string> }).autoApproveResourceIds.add('r');
    }
    hosts.push(mastra as Mastra);
    return controller as AgentController<State>;
  };

  /** Send a message that calls the tool; report whether the session asked first or ran it. */
  const callTool = async (
    session: Session<State>,
    answer: 'approve' | 'always_allow_category' = 'approve',
  ): Promise<'asked' | 'ran'> => {
    const before = executed.length;
    const events: AgentControllerEvent[] = [];
    const unsubscribe = session.subscribe(event => void events.push(event));
    try {
      void session.sendMessage({ content: 'Look it up.' }).catch(() => {});
      await vi.waitFor(
        () => expect(events.some(e => e.type === 'tool_approval_required' || e.type === 'agent_end')).toBe(true),
        { timeout: 10_000 },
      );
      const asked = events.find(e => e.type === 'tool_approval_required') as { toolCallId: string } | undefined;
      if (asked) {
        expect(executed.length).toBe(before);
        session.respondToToolApproval({ decision: answer, toolCallId: asked.toolCallId });
        await vi.waitFor(() => expect(events.some(e => e.type === 'agent_end')).toBe(true), { timeout: 10_000 });
        return 'asked';
      }
      expect(executed.length).toBe(before + 1);
      return 'ran';
    } finally {
      unsubscribe();
    }
  };

  const stop = async () => {
    for (const mastra of hosts) await mastra.shutdown().catch(() => {});
  };

  return { host, callTool, stop, storage };
}

/** Mark a thread as a ready shared-history branch, which controller storage refuses to read directly. */
async function markReadyBranch(storage: InMemoryStore, threadId: string) {
  const memory = (await storage.getStore('memory'))!;
  const row = (await memory.getThreadById({ threadId }))!;
  await memory.saveThread({
    thread: {
      ...row,
      metadata: {
        ...row.metadata,
        [MASTRA_THREAD_BRANCH_METADATA_KEY]: { state: 'ready', parentThreadId: 'root' },
        [MASTRA_THREAD_BRANCH_PARENT_METADATA_KEY]: 'root',
        [MASTRA_THREAD_BRANCH_STATE_METADATA_KEY]: 'ready',
      },
    },
  });
}

/** A broker connection that sends each event as JSON, as a real broker does, so no live object crosses it. */
function overTheWire(pubsub: PubSub, onEvent?: (event: { data?: unknown }) => void): PubSub {
  const publish = pubsub.publish.bind(pubsub);
  pubsub.publish = (topic, event, options) => {
    const copy = JSON.parse(JSON.stringify(event));
    onEvent?.(copy);
    return publish(topic, copy, options);
  };
  return pubsub;
}

/**
 * An API host that runs no workers and a worker host loaded from separate modules, joined by one
 * broker. Records each approval request the worker puts on the wire: the session answers an approval
 * it allows on its own, so a run that finishes can still have paused for one.
 */
async function apiAndWorker(env: ReturnType<typeof setup>, { channelAutoApprove = false } = {}) {
  const broker = sharedBroker({ leases: true });
  const api = await env.host({ pubsub: overTheWire(broker.connect()), workers: false, channelAutoApprove });
  const approvalRequests: string[] = [];
  const workerPubsub = overTheWire(broker.connect(), event => {
    const data = event.data as { type?: string; chunk?: unknown; payload?: { toolName?: string } } | undefined;
    const chunk = (data?.chunk ?? data) as { type?: string; payload?: { toolName?: string } } | undefined;
    if (chunk?.type === 'tool-call-approval') approvalRequests.push(chunk.payload?.toolName ?? '');
  });
  await env.host({ modules: await anotherProcess(), pubsub: workerPubsub });
  return { api, approvalRequests };
}

afterEach(() => {
  agentThreadStreamRuntime.resetForTests();
});

describe('a tool step a worker runs from the saved session', () => {
  it('runs a tool the session allows without asking anyone', async () => {
    const env = setup('evented');
    try {
      const { api, approvalRequests } = await apiAndWorker(env);
      const session = await api.createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      await session.thread.create();
      await session.state.set({ yolo: false });
      await session.permissions.setForTool({ toolName: 'lookup', policy: 'allow' });

      expect(await env.callTool(session)).toBe('ran');
      expect(approvalRequests).toEqual([]);
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('runs without asking while Auto-approve is on', async () => {
    const env = setup('evented');
    try {
      const { api, approvalRequests } = await apiAndWorker(env);
      const session = await api.createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      await session.thread.create();
      await session.state.set({ yolo: true });

      expect(await env.callTool(session)).toBe('ran');
      expect(approvalRequests).toEqual([]);
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('runs without asking for a channel whose adapter cannot show approval buttons', async () => {
    const env = setup('evented');
    try {
      const { api, approvalRequests } = await apiAndWorker(env, { channelAutoApprove: true });
      const session = await api.createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      await session.thread.create();
      await session.state.set({ yolo: false });

      expect(await env.callTool(session)).toBe('ran');
      expect(approvalRequests).toEqual([]);
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('runs a tool whose category the user chose to always allow', async () => {
    const env = setup('evented');
    try {
      const { api, approvalRequests } = await apiAndWorker(env);
      const session = await api.createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      const threadId = (await session.thread.create()).id;
      await session.state.set({ yolo: false });
      expect(await env.callTool(session, 'always_allow_category')).toBe('asked');
      await vi.waitFor(async () =>
        expect((await session.thread.getById({ threadId }))?.metadata?.toolGrants).toEqual({ categories: ['mcp'] }),
      );

      expect(await env.callTool(session)).toBe('ran');
      expect(approvalRequests).toEqual(['lookup']);
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('asks before running a tool the session does not allow', async () => {
    const env = setup('evented');
    try {
      const { api, approvalRequests } = await apiAndWorker(env);
      const session = await api.createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      await session.thread.create();
      await session.state.set({ yolo: false });

      expect(await env.callTool(session)).toBe('asked');
      expect(approvalRequests).toEqual(['lookup']);
    } finally {
      await env.stop();
    }
  }, 30_000);
});

describe.each(['plain', 'evented'] as const)('a host with the session already loaded (%s)', engine => {
  it('asks once Auto-approve is turned off on another host', async () => {
    const env = setup(engine);
    try {
      const onA = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      const threadId = onA.thread.requireId();
      expect(onA.state.get().yolo).toBe(true);

      const onB = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r', threadId });
      await onB.state.set({ yolo: false });

      expect(await env.callTool(onA)).toBe('asked');
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('runs without asking once Auto-approve is turned back on on another host', async () => {
    const env = setup(engine);
    try {
      const onA = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      const threadId = onA.thread.requireId();
      await onA.state.set({ yolo: false });

      const onB = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r', threadId });
      expect(onB.state.get().yolo).toBe(false);
      await onB.state.set({ yolo: true });

      expect(await env.callTool(onA)).toBe('ran');
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('keeps a change made on this host after the other host saved its own', async () => {
    const env = setup(engine);
    try {
      const onA = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      const threadId = onA.thread.requireId();
      await onA.state.set({ yolo: false });

      const onB = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r', threadId });
      await onB.state.set({ yolo: true });
      await onA.state.set({ yolo: false });

      expect(await env.callTool(onA)).toBe('asked');
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('keeps Auto-approve off when it was turned off before the thread existed', async () => {
    const env = setup(engine);
    try {
      const onA = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      // A second host turns Auto-approve off before creating its own thread for the session.
      const onB = await (
        await env.host()
      ).createSession({
        id: 's',
        ownerId: 'o',
        resourceId: 'r',
        resumeLatestThread: false,
        createInitialThread: false,
      });
      await new Promise(resolve => setTimeout(resolve, 5));
      await onB.state.set({ yolo: false });
      await onB.thread.create();
      const threadB = onB.thread.requireId();
      expect(threadB).not.toBe(onA.thread.requireId());

      // A, still holding the older on, saves something else, then runs a turn.
      await new Promise(resolve => setTimeout(resolve, 5));
      await onA.state.set({ smartEditing: false });
      expect(await env.callTool(onA)).toBe('asked');
      const restarted = await (
        await env.host()
      ).createSession({ id: 's', ownerId: 'o', resourceId: 'r', threadId: threadB });
      expect(restarted.state.get()).toMatchObject({ yolo: false, smartEditing: false });
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('adopts a later Auto-approve off from another host after switching onto its thread with an unsaved on', async () => {
    const env = setup(engine);
    try {
      const onB = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      const threadId = onB.thread.requireId();
      // A changes Auto-approve before it has a thread, so the change has never been saved.
      const onA = await (
        await env.host()
      ).createSession({
        id: 's',
        ownerId: 'o',
        resourceId: 'r',
        resumeLatestThread: false,
        createInitialThread: false,
      });
      await onA.state.set({ yolo: false });
      await onA.state.set({ yolo: true });
      await new Promise(resolve => setTimeout(resolve, 5));
      await onA.thread.switch({ threadId });

      await new Promise(resolve => setTimeout(resolve, 5));
      await onB.state.set({ yolo: false });

      expect(await env.callTool(onA)).toBe('asked');
      // A's next save doesn't bring back its older on as newest.
      await onA.state.set({ smartEditing: false });
      const restarted = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r', threadId });
      expect(restarted.state.get()).toMatchObject({ yolo: false, smartEditing: false });
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('keeps a later Auto-approve off from another host that landed while this host created a thread', async () => {
    const env = setup(engine);
    try {
      const onA = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      const threadId = onA.thread.requireId();
      await onA.state.set({ yolo: false });
      const onB = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r', threadId });

      const memory = (await env.storage.getStore('memory'))!;
      const write = memory.saveThread.bind(memory);
      let entered!: () => void;
      const writing = new Promise<void>(resolve => (entered = resolve));
      let release!: () => void;
      const released = new Promise<void>(resolve => (release = resolve));
      // A's new thread waits to be saved; meanwhile B turns Auto-approve on, A picks it up, then B turns it off.
      const slow = vi.spyOn(memory, 'saveThread').mockImplementationOnce(async input => {
        entered();
        await released;
        return write(input);
      });
      let created: Promise<unknown> | undefined;
      try {
        created = onA.thread.create();
        await writing;
        await new Promise(resolve => setTimeout(resolve, 5));
        await onB.state.set({ yolo: true });
        await onA.thread.refreshSessionPreferences();
        expect(onA.state.get().yolo).toBe(true);
        await new Promise(resolve => setTimeout(resolve, 5));
        await onB.state.set({ yolo: false });
      } finally {
        release();
        await created;
        slow.mockRestore();
      }

      // Creating the thread didn't save the on A picked up as newer than B's off.
      const fresh = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      await fresh.thread.restoreSessionPreferences();
      expect(fresh.state.get().yolo).toBe(false);
      expect(await env.callTool(onA)).toBe('asked');
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('keeps a newer stored value it already saw when an older one arrives late after a failed save', async () => {
    const env = setup(engine);
    try {
      const onA = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      const threadId = onA.thread.requireId();
      const onB = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r', threadId });
      const memory = (await env.storage.getStore('memory'))!;
      // A turns Auto-approve off, but the save fails.
      const failing = vi.spyOn(memory, 'saveThread').mockRejectedValueOnce(new Error('storage down'));
      try {
        await onA.state.set({ yolo: false }).catch(() => undefined);
      } finally {
        failing.mockRestore();
      }
      expect(onA.state.get().yolo).toBe(false);
      await new Promise(resolve => setTimeout(resolve, 5));
      await onB.state.set({ yolo: true });

      const list = memory.listThreads.bind(memory);
      let read!: () => void;
      const hasRead = new Promise<void>(resolve => (read = resolve));
      let release!: () => void;
      const released = new Promise<void>(resolve => (release = resolve));
      // A's first refresh reads B's on, then waits before applying it; a second refresh sees B's later off.
      const slow = vi.spyOn(memory, 'listThreads').mockImplementationOnce(async input => {
        const result = await list(input);
        read();
        await released;
        return result;
      });
      let late: Promise<void> | undefined;
      try {
        late = onA.thread.refreshSessionPreferences();
        await hasRead;
        await new Promise(resolve => setTimeout(resolve, 5));
        await onB.state.set({ yolo: false });
        await onA.thread.refreshSessionPreferences();
      } finally {
        release();
        await late;
        slow.mockRestore();
      }

      expect(onA.state.get().yolo).toBe(false);
      expect(await env.callTool(onA)).toBe('asked');
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('keeps the latest failed attempt time when retries of a failed change fail out of order', async () => {
    const env = setup(engine);
    try {
      const onA = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      const first = onA.thread.requireId();
      const second = (await onA.thread.create()).id;
      const onB = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r', threadId: first });
      const memory = (await env.storage.getStore('memory'))!;
      // A turns Auto-approve off, but the save fails.
      const failing = vi.spyOn(memory, 'saveThread').mockRejectedValueOnce(new Error('storage down'));
      try {
        await onA.state.set({ yolo: false }).catch(() => undefined);
      } finally {
        failing.mockRestore();
      }

      const base = Date.now() + 60_000;
      let now = base;
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      let entered!: () => void;
      const writing = new Promise<void>(resolve => (entered = resolve));
      let release!: () => void;
      const released = new Promise<void>(resolve => (release = resolve));
      // Two retries of A's off fail; the one stamped first fails last.
      const slow = vi.spyOn(memory, 'saveThread').mockImplementation(async input => {
        if (input.thread.id === first) {
          entered();
          await released;
        }
        throw new Error('storage down');
      });
      let early: Promise<void> | undefined;
      try {
        early = onA.thread.saveSessionPreferences({ threadId: first }).catch(() => undefined);
        await writing;
        now = base + 10;
        await onA.thread.saveSessionPreferences({ threadId: second }).catch(() => undefined);
      } finally {
        release();
        await early;
        slow.mockRestore();
      }
      // B turns Auto-approve on at a time between A's two attempts, so the later attempt still wins.
      try {
        now = base + 5;
        await onB.state.set({ yolo: true });
      } finally {
        clock.mockRestore();
      }

      await onA.thread.refreshSessionPreferences();
      expect(onA.state.get().yolo).toBe(false);
      expect(await env.callTool(onA)).toBe('asked');
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('saves a thinking level changed while creating its first thread', async () => {
    const env = setup(engine);
    try {
      const onA = await (
        await env.host()
      ).createSession({
        id: 's',
        ownerId: 'o',
        resourceId: 'r',
        resumeLatestThread: false,
        createInitialThread: false,
      });
      // An unsaved preference makes creation look up the session's newest save first.
      await onA.state.set({ yolo: false });
      const memory = (await env.storage.getStore('memory'))!;
      const list = memory.listThreads.bind(memory);
      let entered!: () => void;
      const looking = new Promise<void>(resolve => (entered = resolve));
      let release!: () => void;
      const released = new Promise<void>(resolve => (release = resolve));
      // Creation first restores the session's saved preferences, then looks up the newest save.
      const slow = vi
        .spyOn(memory, 'listThreads')
        .mockImplementationOnce(list)
        .mockImplementationOnce(async input => {
          entered();
          await released;
          return list(input);
        });
      let created: Promise<{ id: string }> | undefined;
      try {
        created = onA.thread.create();
        await looking;
        await onA.state.set({ thinkingLevel: 'high' } as Partial<State>);
      } finally {
        release();
        await created;
        slow.mockRestore();
      }

      const thread = await created!;
      const metadata = (await memory.getThreadById({ threadId: thread.id }))?.metadata;
      expect(metadata?.thinkingLevel).toBe('high');
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('adopts a value saved elsewhere after clearing its own preferences', async () => {
    const env = setup(engine);
    try {
      const onA = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      const threadId = onA.thread.requireId();
      const onB = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r', threadId });
      // An unset value can't be saved, so it doesn't hold off a value saved elsewhere.
      await onA.state.set({ yolo: undefined, smartEditing: undefined });
      await new Promise(resolve => setTimeout(resolve, 5));
      await onB.state.set({ yolo: false });

      await onA.thread.refreshSessionPreferences();
      expect(onA.state.get().yolo).toBe(false);
      expect(await env.callTool(onA)).toBe('asked');
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('saves Auto-approve off set from unset before its first thread as newer than an earlier on', async () => {
    const env = setup(engine);
    try {
      const onB = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      await onB.state.set({ yolo: false });
      await onB.state.set({ yolo: true });
      const onA = await (
        await env.host()
      ).createSession({
        id: 's',
        ownerId: 'o',
        resourceId: 'r',
        resumeLatestThread: false,
        createInitialThread: false,
      });
      // With no thread yet, A clears Auto-approve and then turns it off, after B turned it on.
      await onA.state.set({ yolo: undefined });
      await new Promise(resolve => setTimeout(resolve, 5));
      await onA.state.set({ yolo: false });
      const created = await onA.thread.create();

      // A tie would leave the restored value to thread order; A's off must be strictly newer.
      const memory = (await env.storage.getStore('memory'))!;
      const yoloAt = async (threadId: string) => {
        const metadata = (await memory.getThreadById({ threadId }))?.metadata ?? {};
        const key = Object.keys(metadata).find(k => k.startsWith('sessionPreferences_'))!;
        return metadata[key] as { yolo: unknown; savedAts: Record<string, number> };
      };
      const saved = await yoloAt(created.id);
      expect(saved.yolo).toBe(false);
      expect(saved.savedAts.yolo).toBeGreaterThan((await yoloAt(onB.thread.getId()!)).savedAts.yolo!);
      await onA.thread.refreshSessionPreferences();
      expect(onA.state.get().yolo).toBe(false);
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('saves preferences on a branch thread', async () => {
    const env = setup(engine);
    try {
      const session = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      const threadId = session.thread.requireId();
      await markReadyBranch(env.storage, threadId);
      const memory = (await env.storage.getStore('memory'))!;

      await session.state.set({ yolo: false });

      const saved = (await memory.getThreadById({ threadId }))!.metadata ?? {};
      const snapshots = Object.entries(saved).filter(([key]) => key.startsWith('sessionPreferences_'));
      expect(snapshots.map(([, snapshot]) => (snapshot as { yolo?: boolean }).yolo)).toEqual([false]);
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('keeps Auto-approve off when the host turning it off has a clock behind the last save', async () => {
    const env = setup(engine);
    try {
      const onA = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      const threadId = onA.thread.requireId();
      const onB = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r', threadId });
      // Both hosts start from the same snapshot, and a clock behind it makes their save counters tie.
      const clock = vi.spyOn(Date, 'now').mockReturnValue(1);
      try {
        await onA.state.set({ yolo: false });
        await onA.state.set({ yolo: true });
        await onB.state.set({ smartEditing: false });
        await onB.state.set({ yolo: false });
      } finally {
        clock.mockRestore();
      }

      expect(await env.callTool(onA)).toBe('asked');
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('keeps Auto-approve off when a host with a clock behind turns it off on another thread', async () => {
    const env = setup(engine);
    try {
      const onA = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      const onB = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      await onB.thread.create();
      expect(onB.thread.requireId()).not.toBe(onA.thread.requireId());
      // A's clock runs ahead and B's behind, so without ordering across threads B's later save looks older.
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
      try {
        await onA.state.set({ yolo: false });
        await onA.state.set({ yolo: true });
        clock.mockReturnValue(1);
        await onB.state.set({ yolo: false });
      } finally {
        clock.mockRestore();
      }

      expect(await env.callTool(onB)).toBe('asked');
      const fresh = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      await fresh.thread.restoreSessionPreferences();
      expect(fresh.state.get().yolo).toBe(false);
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('keeps its own Auto-approve off when its save failed and another thread has it on', async () => {
    const env = setup(engine);
    try {
      const onA = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      await onA.state.set({ yolo: true });
      const onB = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      await onB.thread.create();
      await onB.state.set({ smartEditing: false });
      await onB.state.set({ yolo: true });
      const memory = (await env.storage.getStore('memory'))!;
      const write = vi.spyOn(memory, 'saveThread').mockRejectedValueOnce(new Error('storage down'));
      try {
        await onA.state.set({ yolo: false }).catch(() => undefined);
      } finally {
        write.mockRestore();
      }

      // The unsaved change stays on this host until a save of it succeeds.
      expect(await env.callTool(onA)).toBe('asked');
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('keeps a value saved during a refresh that already picked an older one', async () => {
    const env = setup(engine);
    try {
      const onA = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      const threadId = onA.thread.requireId();
      await onA.state.set({ yolo: false });
      const onB = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      await onB.thread.create();
      await onB.state.set({ yolo: true });

      const memory = (await env.storage.getStore('memory'))!;
      const read = memory.getThreadById.bind(memory);
      let reading!: () => void;
      const paused = new Promise<void>(resolve => (reading = resolve));
      let resume!: () => void;
      const resumed = new Promise<void>(resolve => (resume = resolve));
      // The refresh has picked B's Auto-approve on and waits on the run thread's row.
      const slow = vi.spyOn(memory, 'getThreadById').mockImplementationOnce(async input => {
        reading();
        await resumed;
        return read(input);
      });
      try {
        const refresh = onA.thread.refreshSessionPreferences();
        await paused;
        // Meanwhile A saves its Auto-approve off directly, as thread creation's catch-up save does.
        const save = onA.thread.saveSessionPreferences({ threadId, changedKeys: ['yolo'] });
        resume();
        await Promise.all([refresh, save]);
      } finally {
        slow.mockRestore();
      }

      expect(onA.state.get().yolo).toBe(false);
      expect(onA.resolveToolApproval('lookup', threadId)).toBe('ask');
      expect(await env.callTool(onA)).toBe('asked');
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('keeps its own Auto-approve off while saving it, even when another value is stored', async () => {
    const env = setup(engine);
    try {
      const onA = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      const threadId = onA.thread.requireId();
      await onA.state.set({ yolo: false });
      const onB = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      await onB.thread.create();
      await onB.state.set({ yolo: true });

      const memory = (await env.storage.getStore('memory'))!;
      const write = memory.saveThread.bind(memory);
      let entered!: () => void;
      const writing = new Promise<void>(resolve => (entered = resolve));
      let release!: () => void;
      const released = new Promise<void>(resolve => (release = resolve));
      // A's catch-up save of Auto-approve off is in flight while a turn-start refresh reads B's on.
      const slow = vi.spyOn(memory, 'saveThread').mockImplementationOnce(async input => {
        entered();
        await released;
        return write(input);
      });
      let catchUp: Promise<void> | undefined;
      try {
        catchUp = onA.thread.saveSessionPreferences({ threadId, changedKeys: ['yolo'] });
        await writing;
        await onA.thread.refreshSessionPreferences();
        expect(onA.state.get().yolo).toBe(false);
        // A tool call while the write is still blocked asks. (A full turn would wait on this thread's
        // blocked metadata queue, so check the decision the turn's approval check makes.)
        expect(onA.resolveToolApproval('lookup', threadId)).toBe('ask');
        release();
        await catchUp;
      } finally {
        release();
        await catchUp?.catch(() => undefined);
        slow.mockRestore();
      }

      // A's save landed after B's, so it is the newest and the next turn takes it.
      expect(await env.callTool(onA)).toBe('asked');
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('saves the later Auto-approve change when a direct save overlaps it', async () => {
    const env = setup(engine);
    try {
      const onA = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      const threadId = onA.thread.requireId();
      await onA.state.set({ yolo: false });
      const memory = (await env.storage.getStore('memory'))!;
      const list = memory.listThreads.bind(memory);
      let entered!: () => void;
      const looking = new Promise<void>(resolve => (entered = resolve));
      let release!: () => void;
      const released = new Promise<void>(resolve => (release = resolve));
      // The direct save's lookup of the session's threads finishes only after the later change is saved,
      // as when thread creation's catch-up save races a setting change.
      const lookup = vi.spyOn(memory, 'listThreads').mockImplementationOnce(async input => {
        entered();
        await released;
        return list(input);
      });
      let direct: Promise<void> | undefined;
      try {
        direct = onA.thread.saveSessionPreferences({ threadId, changedKeys: ['yolo'] });
        await looking;
        await onA.state.set({ yolo: true });
        release();
        await direct;
      } finally {
        release();
        await direct?.catch(() => undefined);
        lookup.mockRestore();
      }

      const fresh = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      await fresh.thread.restoreSessionPreferences();
      expect(fresh.state.get().yolo).toBe(true);
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('saves a later change on the next thread when an earlier save of the setting landed first', async () => {
    const env = setup(engine);
    try {
      const onA = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      const threadId = onA.thread.requireId();
      await onA.state.set({ yolo: true });

      const memory = (await env.storage.getStore('memory'))!;
      const write = memory.saveThread.bind(memory);
      let entered!: () => void;
      const writing = new Promise<void>(resolve => (entered = resolve));
      let release!: () => void;
      const released = new Promise<void>(resolve => (release = resolve));
      // An earlier write holds A's thread, so a direct save holding Auto-approve on builds its write
      // only after A turns it off. That direct save lands; the save of A turning it off fails.
      const slow = vi
        .spyOn(memory, 'saveThread')
        .mockImplementationOnce(async input => {
          entered();
          await released;
          return write(input);
        })
        .mockImplementationOnce(write)
        .mockRejectedValueOnce(new Error('storage down'));
      // A save captures its values right before it queues its write here, so this marks the capture.
      const setSettingsOn = onA.thread.setSettingsOn.bind(onA.thread);
      let directQueued!: () => void;
      const directCaptured = new Promise<void>(resolve => (directQueued = resolve));
      let turnOffQueued!: () => void;
      const turnOffCaptured = new Promise<void>(resolve => (turnOffQueued = resolve));
      const pending: Promise<unknown>[] = [];
      try {
        pending.push(onA.thread.saveSessionPreferences({ threadId }));
        await writing;
        const queue = vi
          .spyOn(onA.thread, 'setSettingsOn')
          .mockImplementationOnce(args => {
            const run = setSettingsOn(args);
            directQueued();
            return run;
          })
          .mockImplementationOnce(args => {
            const run = setSettingsOn(args);
            turnOffQueued();
            return run;
          });
        pending.push(onA.thread.saveSessionPreferences({ threadId, changedKeys: ['yolo'] }));
        await directCaptured;
        pending.push(onA.state.set({ yolo: false }).catch(() => undefined));
        await turnOffCaptured;
        queue.mockRestore();
        release();
        await Promise.all(pending);
      } finally {
        release();
        await Promise.allSettled(pending);
        slow.mockRestore();
      }
      expect(onA.state.get().yolo).toBe(false);

      // The off change is still unsaved, so the next thread saves it as newest.
      const created = await onA.thread.create();
      const yoloSavedAt = async (id: string) => {
        const metadata = (await memory.getThreadById({ threadId: id }))?.metadata ?? {};
        const key = Object.keys(metadata).find(name => name.startsWith('sessionPreferences_'))!;
        return (metadata[key] as { savedAts: Record<string, number> }).savedAts.yolo!;
      };
      expect(await yoloSavedAt(created.id)).toBeGreaterThan(await yoloSavedAt(threadId));
      const fresh = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      await fresh.thread.restoreSessionPreferences();
      expect(fresh.state.get().yolo).toBe(false);
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('keeps a later change unsaved when an older save completes after a newer one cleared the setting', async () => {
    const env = setup(engine);
    try {
      const onA = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      const first = onA.thread.requireId();
      await onA.state.set({ yolo: true });
      const second = (await onA.thread.create()).id;

      const memory = (await env.storage.getStore('memory'))!;
      const write = memory.saveThread.bind(memory);
      let entered!: () => void;
      const writing = new Promise<void>(resolve => (entered = resolve));
      let release!: () => void;
      const released = new Promise<void>(resolve => (release = resolve));
      let blocked = false;
      let secondWrites = 0;
      // A's save to its first thread waits; on its second thread one save lands, then the next fails.
      const slow = vi.spyOn(memory, 'saveThread').mockImplementation(async input => {
        if (input.thread.id === first && !blocked) {
          blocked = true;
          entered();
          await released;
        }
        if (input.thread.id === second && secondWrites++ === 1) throw new Error('storage down');
        return write(input);
      });
      let older: Promise<void> | undefined;
      try {
        older = onA.thread.saveSessionPreferences({ threadId: first, changedKeys: ['yolo'] });
        await writing;
        await onA.thread.saveSessionPreferences({ threadId: second, changedKeys: ['yolo'] });
        await onA.state.set({ yolo: false }).catch(() => undefined);
        release();
        await older;
      } finally {
        release();
        await older?.catch(() => undefined);
        slow.mockRestore();
      }
      expect(onA.state.get().yolo).toBe(false);

      // The failed off change is still unsaved, so the next thread saves it as newest.
      const created = await onA.thread.create();
      const yoloSavedAt = async (id: string) => {
        const metadata = (await memory.getThreadById({ threadId: id }))?.metadata ?? {};
        const key = Object.keys(metadata).find(name => name.startsWith('sessionPreferences_'))!;
        return (metadata[key] as { savedAts: Record<string, number> }).savedAts.yolo!;
      };
      expect(await yoloSavedAt(created.id)).toBeGreaterThan(
        Math.max(await yoloSavedAt(first), await yoloSavedAt(second)),
      );
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('adopts a later Auto-approve off from another host after its own on failed to save', async () => {
    const env = setup(engine);
    try {
      const onA = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      const onB = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      await onB.thread.create();
      await onA.state.set({ yolo: false });
      const memory = (await env.storage.getStore('memory'))!;
      const write = vi.spyOn(memory, 'saveThread').mockRejectedValueOnce(new Error('storage down'));
      try {
        await onA.state.set({ yolo: true });
      } finally {
        write.mockRestore();
      }
      await new Promise(resolve => setTimeout(resolve, 10));
      await onB.state.set({ yolo: true });
      await onB.state.set({ yolo: false });

      expect(await env.callTool(onA)).toBe('asked');
      // The failed on is no longer A's to save, so A's next save keeps Auto-approve off.
      await onA.state.set({ smartEditing: false });
      const fresh = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      await fresh.thread.restoreSessionPreferences();
      expect(fresh.state.get().yolo).toBe(false);
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('adopts a later Auto-approve off from another host after reading its thread failed during its own save', async () => {
    const env = setup(engine);
    try {
      const onA = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      const onB = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      await onB.thread.create();
      await onA.state.set({ yolo: false });
      const memory = (await env.storage.getStore('memory'))!;
      const read = vi.spyOn(memory, 'getThreadById').mockRejectedValueOnce(new Error('storage down'));
      try {
        await onA.state.set({ yolo: true });
      } finally {
        read.mockRestore();
      }
      await new Promise(resolve => setTimeout(resolve, 10));
      await onB.state.set({ yolo: true });
      await onB.state.set({ yolo: false });

      expect(await env.callTool(onA)).toBe('asked');
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('lets a later Auto-approve on from another host win over its failed off, even when it retries the save', async () => {
    const env = setup(engine);
    try {
      const onA = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      const threadId = onA.thread.requireId();
      const onB = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      await onB.thread.create();
      const memory = (await env.storage.getStore('memory'))!;
      const failed = vi.spyOn(memory, 'saveThread').mockRejectedValueOnce(new Error('storage down'));
      try {
        await expect(onA.state.set({ yolo: false })).rejects.toThrow('could not be saved');
      } finally {
        failed.mockRestore();
      }
      await new Promise(resolve => setTimeout(resolve, 10));
      await onB.state.set({ yolo: false });
      await onB.state.set({ yolo: true });

      const read = memory.getThreadById.bind(memory);
      let entered!: () => void;
      const writing = new Promise<void>(resolve => (entered = resolve));
      let release!: () => void;
      const released = new Promise<void>(resolve => (release = resolve));
      // A retries its failed off; while that write waits to read the thread, before building its
      // snapshot, a refresh adopts B's later on.
      const slow = vi.spyOn(memory, 'getThreadById').mockImplementationOnce(async input => {
        entered();
        await released;
        return read(input);
      });
      let retry: Promise<void> | undefined;
      try {
        retry = onA.thread.saveSessionPreferences({ threadId });
        await writing;
        await onA.thread.refreshSessionPreferences();
        expect(onA.state.get().yolo).toBe(true);
        release();
        await retry;
      } finally {
        release();
        await retry?.catch(() => undefined);
        slow.mockRestore();
      }
      // The retry didn't save the failed off as newest, so a restart agrees with the live session.
      expect(await env.callTool(onA)).toBe('ran');
      const fresh = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      await fresh.thread.restoreSessionPreferences();
      expect(fresh.state.get().yolo).toBe(true);
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('keeps Auto-approve off after a host with an older copy saves another preference', async () => {
    const env = setup(engine);
    try {
      const onA = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      const threadId = onA.thread.requireId();
      const onB = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r', threadId });
      expect(onB.state.get().yolo).toBe(true);

      await onA.state.set({ yolo: false });
      // B's save must land in a later millisecond than A's, or the tie hides a re-stamped value.
      await new Promise(resolve => setTimeout(resolve, 5));
      await onB.state.set({ smartEditing: false });

      expect(await env.callTool(onA)).toBe('asked');
      const restarted = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r', threadId });
      expect(restarted.state.get()).toMatchObject({ yolo: false, smartEditing: false });
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('runs without asking once the user chose Always allow on another host', async () => {
    const env = setup(engine);
    try {
      const onA = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      const threadId = onA.thread.requireId();
      await onA.state.set({ yolo: false });

      const onB = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r', threadId });
      expect(await env.callTool(onB, 'always_allow_category')).toBe('asked');
      await vi.waitFor(async () =>
        expect((await onB.thread.getById({ threadId }))?.metadata?.toolGrants).toEqual({ categories: ['mcp'] }),
      );

      expect(await env.callTool(onA)).toBe('ran');
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('asks once another host revokes an Always allow', async () => {
    const env = setup(engine);
    try {
      const onA = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      const threadId = onA.thread.requireId();
      await onA.state.set({ yolo: false });
      expect(await env.callTool(onA, 'always_allow_category')).toBe('asked');
      await vi.waitFor(async () =>
        expect((await onA.thread.getById({ threadId }))?.metadata?.toolGrants).toEqual({ categories: ['mcp'] }),
      );

      const onB = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r', threadId });
      expect(await onB.revokeCategoryGrant('mcp')).toBe(true);

      expect(await env.callTool(onA)).toBe('asked');
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('asks once another host stops allowing the tool', async () => {
    const env = setup(engine);
    try {
      const onA = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      const threadId = onA.thread.requireId();
      await onA.state.set({ yolo: false });
      await onA.permissions.setForTool({ toolName: 'lookup', policy: 'allow' });

      const onB = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r', threadId });
      expect(onB.permissions.getRules().tools.lookup).toBe('allow');
      await onB.permissions.setForTool({ toolName: 'lookup', policy: 'ask' });

      expect(await env.callTool(onA)).toBe('asked');
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('asks once another host stops allowing the tool, even when a local save protects a preference mid-refresh', async () => {
    const env = setup(engine);
    try {
      const onA = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      const threadId = onA.thread.requireId();
      await onA.state.set({ yolo: false });
      await onA.permissions.setForTool({ toolName: 'lookup', policy: 'allow' });

      const onB = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r', threadId });
      await onB.state.set({ smartEditing: false });
      await onB.permissions.setForTool({ toolName: 'lookup', policy: 'ask' });

      // A local save of Smart editing starts after A's refresh picked B's values, before they apply.
      const state = onA.state as unknown as {
        adoptSaved: (updates: () => Promise<object>, ...rest: unknown[]) => Promise<boolean>;
      };
      const adopt = state.adoptSaved.bind(state);
      const spy = vi.spyOn(state, 'adoptSaved').mockImplementationOnce((updates, ...rest) =>
        adopt(
          async () => {
            const picked = await updates();
            onA.thread.markPreferencesUnsaved(['smartEditing']);
            return picked;
          },
          ...rest,
        ),
      );
      try {
        await onA.thread.refreshSessionPreferences();
      } finally {
        spy.mockRestore();
      }
      expect(onA.permissions.getRules().tools.lookup).toBe('ask');
      expect(onA.resolveToolApproval('lookup', threadId)).toBe('ask');
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('picks up a tool rule another host saved on a branch thread', async () => {
    const env = setup(engine);
    try {
      const onA = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      const threadId = onA.thread.requireId();
      await onA.state.set({ yolo: false });
      const onB = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r', threadId });
      await markReadyBranch(env.storage, threadId);
      await onB.permissions.setForTool({ toolName: 'lookup', policy: 'allow' });

      // What a turn start or resume runs; a turn itself can't run on this hand-made branch.
      await onA.thread.refreshSessionPreferences();
      expect(onA.permissions.getRules().tools.lookup).toBe('allow');
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('runs without asking once another host allows the tool', async () => {
    const env = setup(engine);
    try {
      const onA = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r' });
      const threadId = onA.thread.requireId();
      await onA.state.set({ yolo: false });

      const onB = await (await env.host()).createSession({ id: 's', ownerId: 'o', resourceId: 'r', threadId });
      await onB.permissions.setForTool({ toolName: 'lookup', policy: 'allow' });

      expect(await env.callTool(onA)).toBe('ran');
    } finally {
      await env.stop();
    }
  }, 30_000);
});
