/**
 * COR-1681: a session's Auto-approve (`yolo`) and `smartEditing` choices must
 * survive the session being rebuilt (restart, idle unload, another worker) and
 * must not turn back on when the session moves to a new or another thread.
 *
 * Each "host" is a fresh Agent + AgentController + Mastra over one shared store,
 * which is what a restart or a second worker looks like to the controller.
 */
import { createHash } from 'node:crypto';

import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';

import { Agent } from '../../agent';
import { DurableStepIds } from '../../agent/durable/constants';
import { agentThreadStreamRuntime } from '../../agent/thread-stream-runtime';
import { InMemoryServerCache } from '../../cache';
import { EventEmitterPubSub } from '../../events';
import { AGENTIC_LOOP_WORKFLOW_ID } from '../../loop/loop-builder';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage/mock';
import { createTool } from '../../tools';
import { AgentController } from '../agent-controller';
import type { Session } from '../session';
import { createMockWorkspace } from '../test-utils';
import type { AgentControllerEvent } from '../types';

type State = { yolo?: boolean; smartEditing?: boolean };

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const SESSION_ID = 'auto-approve-session';
const RESOURCE_ID = 'auto-approve-user';

function model() {
  let call = 0;
  return new MockLanguageModelV2({
    doStream: async ({ prompt }) => {
      const answered = prompt.at(-1)?.role === 'tool';
      const parts = answered
        ? [
            { type: 'text-start' as const, id: 't' },
            { type: 'text-delta' as const, id: 't', delta: 'done' },
            { type: 'text-end' as const, id: 't' },
            { type: 'finish' as const, finishReason: 'stop' as const, usage },
          ]
        : [
            { type: 'tool-call' as const, toolCallId: `call-${++call}`, toolName: 'lookup', input: '{"q":"x"}' },
            { type: 'finish' as const, finishReason: 'tool-calls' as const, usage },
          ];
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        stream: convertArrayToReadableStream([
          { type: 'stream-start' as const, warnings: [] },
          { type: 'response-metadata' as const, id: 'r', modelId: 'mock', timestamp: new Date(0) },
          ...parts,
        ]),
      };
    },
  });
}

type Engine = 'plain' | 'native evented';

function backend(engine: Engine) {
  const storage = new InMemoryStore();
  const executed: string[] = [];
  const hosts: Array<{ mastra: Mastra; controller: AgentController<State> }> = [];

  /** Boot a fresh host (a restart, or another worker) over the shared store. */
  const host = async ({
    channelAutoApprove = false,
    toolRequiresApproval = true,
    controllerId = 'approval-controller',
  }: { channelAutoApprove?: boolean; toolRequiresApproval?: boolean; controllerId?: string } = {}) => {
    const lookup = createTool({
      id: 'lookup',
      description: 'look something up',
      inputSchema: z.object({ q: z.string() }),
      requireApproval: toolRequiresApproval,
      execute: async () => {
        executed.push('lookup');
        return { found: true };
      },
    });
    const agent = new Agent({
      id: 'approval-agent',
      name: 'approval-agent',
      instructions: 'test',
      model: model(),
      memory: new MockMemory({ storage }),
      tools: { lookup },
      ...(engine === 'native evented' && { durable: { executionEngine: 'evented' as const } }),
    });
    const controller = new AgentController<State>({
      workspace: createMockWorkspace(),
      id: controllerId,
      // Mastra Code's default: a fresh session auto-approves.
      initialState: { yolo: true, smartEditing: true },
      modes: [{ id: 'default', name: 'Default', default: true, agent, defaultModelId: 'mock-model' }],
      ...(channelAutoApprove && { channels: { adapters: { slack: { name: 'slack', userName: 'bot' } as any } } }),
    });
    const mastra = new Mastra({
      agents: { agent },
      agentControllers: { controller },
      storage,
      cache: new InMemoryServerCache(),
      pubsub: new EventEmitterPubSub(),
      logger: false,
    });
    await controller.init();
    await mastra.startWorkers();
    if (channelAutoApprove) {
      // What an inbound message from an adapter that can't render approval
      // buttons records: this resource's runs auto-approve.
      (controller.getChannels() as unknown as { autoApproveResourceIds: Set<string> }).autoApproveResourceIds.add(
        RESOURCE_ID,
      );
    }
    hosts.push({ mastra, controller });
    return controller;
  };

  /** Send a message that calls a `requireApproval` tool; report whether it asked or ran. */
  const callTool = async (session: Session<State>): Promise<'asked' | 'ran'> => {
    const before = executed.length;
    const events: AgentControllerEvent[] = [];
    const unsubscribe = session.subscribe(event => void events.push(event));
    try {
      void session.sendMessage({ content: 'use the tool' }).catch(() => {});
      await vi.waitFor(
        () =>
          expect(
            events.some(event => event.type === 'tool_approval_required') ||
              events.some(event => event.type === 'agent_end'),
          ).toBe(true),
        { timeout: 10_000 },
      );
      const asked = events.find(event => event.type === 'tool_approval_required') as { toolCallId: string } | undefined;
      if (asked) {
        // Parked: no effect yet. Approving is what runs it.
        expect(executed.length).toBe(before);
        expect(session.respondToToolApproval({ decision: 'approve', toolCallId: asked.toolCallId })).toMatchObject({
          accepted: true,
        });
        await vi.waitFor(() => expect(events.some(event => event.type === 'agent_end')).toBe(true), {
          timeout: 10_000,
        });
        expect(executed.length).toBe(before + 1);
        return 'asked';
      }
      if (executed.length === before) throw new Error('turn ended without asking or running the tool');
      return 'ran';
    } finally {
      unsubscribe();
    }
  };

  const stop = async () => {
    for (const { mastra } of hosts) await mastra.stopWorkers().catch(() => {});
  };

  return { host, callTool, stop, storage };
}

afterEach(() => {
  agentThreadStreamRuntime.resetForTests();
});

/** The preference snapshot a session saved on a thread, if any. */
function snapshotOf(metadata: Record<string, unknown> | undefined, sessionId: string) {
  return Object.entries(metadata ?? {}).find(
    ([key, value]) =>
      key.startsWith('sessionPreferences_') && (value as { sessionId?: string } | undefined)?.sessionId === sessionId,
  )?.[1];
}

describe.each(['plain', 'native evented'] as const)('Auto-approve persistence (%s)', engine => {
  it('stays off after a restart', async () => {
    const env = backend(engine);
    try {
      const first = await (await env.host()).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID });
      await first.state.set({ yolo: false, smartEditing: false });
      const threadId = first.thread.requireId();

      agentThreadStreamRuntime.resetForTests();
      const restarted = await (
        await env.host()
      ).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID, threadId });

      expect(await env.callTool(restarted)).toBe('asked');
      expect(restarted.state.get()).toMatchObject({ yolo: false, smartEditing: false });
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('stays off after an idle unload on the same host', async () => {
    const env = backend(engine);
    try {
      const controller = await env.host();
      const first = await controller.createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID });
      await first.state.set({ yolo: false, smartEditing: false });
      const threadId = first.thread.requireId();

      await controller.deleteSession({ sessionId: SESSION_ID });
      const reloaded = await controller.createSession({
        id: SESSION_ID,
        ownerId: 'o',
        resourceId: RESOURCE_ID,
        threadId,
      });

      expect(await env.callTool(reloaded)).toBe('asked');
      expect(reloaded.state.get()).toMatchObject({ yolo: false, smartEditing: false });
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('stays off when resumed without a thread id (latest thread)', async () => {
    const env = backend(engine);
    try {
      const first = await (await env.host()).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID });
      await first.state.set({ yolo: false });

      agentThreadStreamRuntime.resetForTests();
      const resumed = await (
        await env.host()
      ).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID, resumeOnly: true });

      expect(await env.callTool(resumed)).toBe('asked');
      expect(resumed.state.get().yolo).toBe(false);
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('stays off on a new thread and after switching threads in a live session', async () => {
    const env = backend(engine);
    try {
      const session = await (await env.host()).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID });
      const threadA = session.thread.requireId();
      await session.state.set({ yolo: false, smartEditing: false });

      await session.thread.create();
      expect(await env.callTool(session)).toBe('asked');
      expect(session.state.get()).toMatchObject({ yolo: false, smartEditing: false });

      await session.thread.switch({ threadId: threadA });
      expect(await env.callTool(session)).toBe('asked');
      expect(session.state.get()).toMatchObject({ yolo: false, smartEditing: false });
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('stays off after a rebuild onto a thread created after turning it off', async () => {
    const env = backend(engine);
    try {
      const first = await (await env.host()).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID });
      await first.state.set({ yolo: false, smartEditing: false });
      const threadB = (await first.thread.create()).id;

      agentThreadStreamRuntime.resetForTests();
      const rebuilt = await (
        await env.host()
      ).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID, threadId: threadB });

      expect(await env.callTool(rebuilt)).toBe('asked');
      expect(rebuilt.state.get()).toMatchObject({ yolo: false, smartEditing: false });
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('stays off after a rebuild onto a thread the session switched back to', async () => {
    const env = backend(engine);
    try {
      const first = await (await env.host()).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID });
      const threadA = first.thread.requireId();
      await first.thread.create();
      // Turned off while on B; A was last written while auto-approve was on.
      await first.state.set({ yolo: false, smartEditing: false });
      await first.thread.switch({ threadId: threadA });

      agentThreadStreamRuntime.resetForTests();
      const rebuilt = await (
        await env.host()
      ).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID, threadId: threadA });

      expect(await env.callTool(rebuilt)).toBe('asked');
      expect(rebuilt.state.get()).toMatchObject({ yolo: false, smartEditing: false });
    } finally {
      await env.stop();
    }
  }, 30_000);

  // How Factory reopens a session (e.g. starting its sandbox): always on the
  // thread named after the session, even after the session moved elsewhere.
  it('stays off after a rebuild onto its own thread when it was turned off on another thread', async () => {
    const env = backend(engine);
    try {
      const first = await (
        await env.host()
      ).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID, threadId: SESSION_ID });
      await first.thread.create();
      await first.state.set({ yolo: false, smartEditing: false });

      agentThreadStreamRuntime.resetForTests();
      const rebuilt = await (
        await env.host()
      ).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID, threadId: SESSION_ID });

      expect(rebuilt.thread.requireId()).toBe(SESSION_ID);
      expect(await env.callTool(rebuilt)).toBe('asked');
      expect(rebuilt.state.get()).toMatchObject({ yolo: false, smartEditing: false });
    } finally {
      await env.stop();
    }
  }, 30_000);

  // A session with no thread named after it, explicitly reopened on a thread
  // it left before turning auto-approve off: it restores its newest snapshot,
  // not that thread's older one.
  it('stays off after a rebuild onto a thread left before turning it off', async () => {
    const env = backend(engine);
    try {
      const first = await (await env.host()).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID });
      const threadA = first.thread.requireId();
      await first.thread.create();
      await first.state.set({ yolo: false, smartEditing: false });

      agentThreadStreamRuntime.resetForTests();
      const rebuilt = await (
        await env.host()
      ).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID, threadId: threadA });

      expect(rebuilt.thread.requireId()).toBe(threadA);
      expect(await env.callTool(rebuilt)).toBe('asked');
      expect(rebuilt.state.get()).toMatchObject({ yolo: false, smartEditing: false });
    } finally {
      await env.stop();
    }
  }, 30_000);

  // Saving a preference on B must not bump the session's other threads, or the
  // thread a session resumes would change.
  it('turning it off on one thread leaves the other threads untouched', async () => {
    const env = backend(engine);
    try {
      const first = await (
        await env.host()
      ).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID, threadId: SESSION_ID });
      const memory = await env.storage.getStore('memory');
      const anchorBefore = await memory!.getThreadById({ threadId: SESSION_ID });
      const threadB = (await first.thread.create()).id;
      await first.state.set({ yolo: false });
      await first.thread.switch({ threadId: SESSION_ID });
      await first.thread.switch({ threadId: threadB });

      const anchorAfter = await memory!.getThreadById({ threadId: SESSION_ID });
      expect(anchorAfter?.updatedAt).toEqual(anchorBefore?.updatedAt);
      expect(anchorAfter?.metadata).toEqual(anchorBefore?.metadata);
    } finally {
      await env.stop();
    }
  }, 30_000);

  // A change made while a new thread is being created must reach the new thread.
  it('a change made while a thread is being created is saved on the new thread', async () => {
    const env = backend(engine);
    try {
      const first = await (await env.host()).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID });
      const memory = (await env.storage.getStore('memory'))!;
      const saveThread = memory.saveThread.bind(memory);
      let release!: () => void;
      const gate = new Promise<void>(resolve => (release = resolve));
      let held = false;
      const reached = new Promise<void>(resolve => {
        vi.spyOn(memory, 'saveThread').mockImplementation(async args => {
          if (!held) {
            held = true;
            resolve();
            await gate;
          }
          return saveThread(args);
        });
      });
      const creating = first.thread.create();
      await reached;
      await first.state.set({ yolo: false });
      release();
      const created = await creating;
      vi.mocked(memory.saveThread).mockRestore();

      const row = await memory.getThreadById({ threadId: created.id });
      expect(snapshotOf(row?.metadata, SESSION_ID)).toMatchObject({ yolo: false });
    } finally {
      await env.stop();
    }
  }, 30_000);

  // A board run is a new session: it must keep the default even when another
  // session on the same resource turned auto-approve off.
  it('a new session that does not resume a thread keeps the default auto-approve', async () => {
    const env = backend(engine);
    try {
      const host = await env.host();
      const first = await host.createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID });
      await first.state.set({ yolo: false, smartEditing: false });

      agentThreadStreamRuntime.resetForTests();
      const other = await (
        await env.host()
      ).createSession({ id: 'board-run', ownerId: 'o', resourceId: RESOURCE_ID, resumeLatestThread: false });

      expect(other.state.get()).toMatchObject({ yolo: true, smartEditing: true });
      expect(await env.callTool(other)).toBe('ran');
      expect(first.state.get()).toMatchObject({ yolo: false, smartEditing: false });
    } finally {
      await env.stop();
    }
  }, 30_000);

  // Default resume binds a new session to the resource's latest thread, which
  // another session saved its preferences on: the new session keeps defaults.
  it("a new session that resumes another session's thread keeps the default auto-approve", async () => {
    const env = backend(engine);
    try {
      const first = await (await env.host()).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID });
      await first.state.set({ yolo: false, smartEditing: false });
      const shared = first.thread.requireId();

      agentThreadStreamRuntime.resetForTests();
      const other = await (
        await env.host()
      ).createSession({ id: 'other-session', ownerId: 'o', resourceId: RESOURCE_ID });

      expect(other.thread.requireId()).toBe(shared);
      expect(other.state.get()).toMatchObject({ yolo: true, smartEditing: true });
      expect(await env.callTool(other)).toBe('ran');

      // Its own change on the shared thread is saved for it without overwriting the first session's values.
      await other.state.set({ smartEditing: false });
      agentThreadStreamRuntime.resetForTests();
      const rebuilt = await (
        await env.host()
      ).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID, threadId: shared });
      expect(rebuilt.state.get()).toMatchObject({ yolo: false, smartEditing: false });

      agentThreadStreamRuntime.resetForTests();
      const otherRebuilt = await (
        await env.host()
      ).createSession({ id: 'other-session', ownerId: 'o', resourceId: RESOURCE_ID, threadId: shared });
      expect(otherRebuilt.state.get()).toMatchObject({ yolo: true, smartEditing: false });
    } finally {
      await env.stop();
    }
  }, 30_000);

  // A failed lookup of the saved snapshot must not leave the session on the default for good.
  it('retries restoring after the saved-settings lookup fails once', async () => {
    const env = backend(engine);
    try {
      const first = await (await env.host()).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID });
      const original = first.thread.requireId();
      await first.state.set({ yolo: false });
      const later = (await first.thread.create()).id;

      agentThreadStreamRuntime.resetForTests();
      const memory = (await env.storage.getStore('memory'))!;
      const listThreads = memory.listThreads.bind(memory);
      let failed = false;
      const spy = vi.spyOn(memory, 'listThreads').mockImplementation(async args => {
        const metadata = (args as { filter?: { metadata?: Record<string, unknown> } }).filter?.metadata ?? {};
        if (!failed && Object.keys(metadata).some(key => key.startsWith('sessionPreferencesOwner'))) {
          failed = true;
          throw new Error('storage down');
        }
        return listThreads(args);
      });
      const rebuilt = await (
        await env.host()
      ).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID, threadId: original });
      spy.mockRestore();
      expect(failed).toBe(true);
      expect(rebuilt.state.get()).toMatchObject({ yolo: true });

      // The next bind retries and restores the saved value.
      await rebuilt.thread.switch({ threadId: later });
      expect(rebuilt.state.get()).toMatchObject({ yolo: false });
      expect(await env.callTool(rebuilt)).toBe('asked');
    } finally {
      await env.stop();
    }
  }, 30_000);

  // While the saved snapshot can't be read, creating a thread or changing another setting must not
  // save the default Auto-approve over it.
  it('keeps the saved value when lookups fail at bind and create and another setting changes', async () => {
    const env = backend(engine);
    try {
      const first = await (await env.host()).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID });
      const original = first.thread.requireId();
      await first.state.set({ yolo: false });
      // Saves from different hosts are ordered by wall clock; keep this one strictly older.
      await new Promise(resolve => setTimeout(resolve, 5));

      agentThreadStreamRuntime.resetForTests();
      const memory = (await env.storage.getStore('memory'))!;
      const listThreads = memory.listThreads.bind(memory);
      let failures = 0;
      const spy = vi.spyOn(memory, 'listThreads').mockImplementation(async args => {
        const metadata = (args as { filter?: { metadata?: Record<string, unknown> } }).filter?.metadata ?? {};
        if (failures < 2 && Object.keys(metadata).some(key => key.startsWith('sessionPreferencesOwner'))) {
          failures++;
          throw new Error('storage down');
        }
        return listThreads(args);
      });
      const rebuilt = await (
        await env.host()
      ).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID, threadId: original });
      const created = (await rebuilt.thread.create()).id;
      spy.mockRestore();
      expect(failures).toBe(2);
      expect(rebuilt.state.get()).toMatchObject({ yolo: true });
      await rebuilt.state.set({ smartEditing: false });

      // The next bind restores the saved Auto-approve and keeps the newer smart-editing change.
      await rebuilt.thread.switch({ threadId: original });
      expect(rebuilt.state.get()).toMatchObject({ yolo: false, smartEditing: false });
      expect(await env.callTool(rebuilt)).toBe('asked');

      agentThreadStreamRuntime.resetForTests();
      const again = await (
        await env.host()
      ).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID, threadId: created });
      expect(again.state.get()).toMatchObject({ yolo: false, smartEditing: false });
    } finally {
      await env.stop();
    }
  }, 30_000);

  // Two controllers sharing storage can reuse a session ID; their saved settings stay separate.
  it('keeps settings separate for the same session ID on different controllers', async () => {
    const env = backend(engine);
    try {
      const first = await (await env.host()).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID });
      await first.state.set({ yolo: false });

      agentThreadStreamRuntime.resetForTests();
      const other = await (
        await env.host({ controllerId: 'other-controller' })
      ).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID, resumeLatestThread: false });
      expect(other.state.get()).toMatchObject({ yolo: true, smartEditing: true });
    } finally {
      await env.stop();
    }
  }, 30_000);

  // A change made before restoring, on the thread holding the only saved Auto-approve, must not erase it.
  it('keeps the saved value when another setting changes on the same thread before restoring', async () => {
    const env = backend(engine);
    try {
      const first = await (await env.host()).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID });
      const original = first.thread.requireId();
      await first.state.set({ yolo: false });
      const later = (await first.thread.create({})).id;
      await new Promise(resolve => setTimeout(resolve, 5));

      agentThreadStreamRuntime.resetForTests();
      const memory = (await env.storage.getStore('memory'))!;
      const listThreads = memory.listThreads.bind(memory);
      let failed = false;
      const spy = vi.spyOn(memory, 'listThreads').mockImplementation(async args => {
        const metadata = (args as { filter?: { metadata?: Record<string, unknown> } }).filter?.metadata ?? {};
        if (!failed && Object.keys(metadata).some(key => key.startsWith('sessionPreferencesOwner'))) {
          failed = true;
          throw new Error('storage down');
        }
        return listThreads(args);
      });
      const rebuilt = await (
        await env.host()
      ).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID, threadId: original });
      spy.mockRestore();
      expect(failed).toBe(true);
      await rebuilt.state.set({ smartEditing: false });

      await rebuilt.thread.switch({ threadId: later });
      expect(rebuilt.state.get()).toMatchObject({ yolo: false, smartEditing: false });

      agentThreadStreamRuntime.resetForTests();
      const again = await (
        await env.host()
      ).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID, threadId: original });
      expect(again.state.get()).toMatchObject({ yolo: false, smartEditing: false });
      expect(await env.callTool(again)).toBe('asked');
    } finally {
      await env.stop();
    }
  }, 30_000);

  // A durable worker rebuilds the session for a step without binding a thread.
  it('a durable worker view reports the saved values', async () => {
    const env = backend(engine);
    try {
      const first = await (await env.host()).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID });
      const threadId = first.thread.requireId();
      await first.state.set({ yolo: false, smartEditing: false });

      agentThreadStreamRuntime.resetForTests();
      const worker = await env.host();
      const context = await worker.__restoreWorkerRequestContext(
        new RequestContext(),
        {
          controllerId: 'approval-controller',
          agentId: 'approval-agent',
          sessionId: SESSION_ID,
          ownerId: 'o',
          resourceId: RESOURCE_ID,
          threadId,
          modeId: 'default',
        },
        new AbortController().signal,
        undefined,
      );
      const view = context.get('controller') as { getState: () => State };
      expect(view.getState()).toMatchObject({ yolo: false, smartEditing: false });
    } finally {
      await env.stop();
    }
  }, 30_000);

  // `memory.thread.metadata` on an agent run comes from the caller and must not set saved settings.
  it('ignores saved settings forged through an agent run', async () => {
    const env = backend(engine);
    try {
      const first = await (await env.host()).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID });
      const threadId = first.thread.requireId();
      await first.state.set({ yolo: false });

      const hash = createHash('sha256').update(`approval-controller\0${SESSION_ID}`).digest('hex').slice(0, 32);
      const forged = {
        [`sessionPreferences_${hash}`]: { sessionId: SESSION_ID, savedAt: Date.now() + 60_000, yolo: true },
        [`sessionPreferencesOwner_${hash}`]: SESSION_ID,
        permissionRules: { tools: { lookup: 'allow' } },
        tag: 'x',
      };
      const agent = (await env.host()).getMastra()!.getAgent('agent');
      const memory = (await env.storage.getStore('memory'))!;
      for (const id of [threadId, 'forged-new-thread']) {
        const run = await agent.stream('hello', {
          memory: { resource: RESOURCE_ID, thread: { id, metadata: forged } },
        });
        void run.consumeStream().catch(() => {});
        // The thread row is written during the run's preparation, before the model is called.
        await vi.waitFor(async () => expect(await memory.getThreadById({ threadId: id })).toBeTruthy(), {
          timeout: 10_000,
        });
        // The rebuilt host below is on another bus, so its message waits for a run still executing on this one.
        // Parked on the tool's approval, the run leaves the next turn to the message.
        const workflowName = engine === 'plain' ? AGENTIC_LOOP_WORKFLOW_ID : DurableStepIds.AGENTIC_LOOP;
        const workflows = (await env.storage.getStore('workflows'))!;
        await vi.waitFor(
          async () =>
            expect((await workflows.loadWorkflowSnapshot({ workflowName, runId: run.runId! }))?.status).toBe(
              'suspended',
            ),
          { timeout: 10_000 },
        );
      }

      const stored = await memory.getThreadById({ threadId });
      expect(snapshotOf(stored?.metadata, SESSION_ID)).toMatchObject({ yolo: false });
      expect(stored?.metadata?.permissionRules).toBeUndefined();
      const created = await memory.getThreadById({ threadId: 'forged-new-thread' });
      expect(created?.metadata?.tag).toBe('x');
      expect(Object.keys(created?.metadata ?? {}).filter(key => key.startsWith('sessionPreferences'))).toEqual([]);

      agentThreadStreamRuntime.resetForTests();
      const rebuilt = await (
        await env.host()
      ).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID, threadId });
      expect(rebuilt.state.get()).toMatchObject({ yolo: false });
      expect(await env.callTool(rebuilt)).toBe('asked');
    } finally {
      await env.stop();
    }
  }, 30_000);

  // A change made through an execution view of a thread the session is not on is still saved.
  it('a change made through a view of a non-active thread survives a rebuild', async () => {
    const env = backend(engine);
    try {
      const first = await (await env.host()).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID });
      const source = first.thread.requireId();
      await first.thread.create();
      const context = await first.machinery.buildRequestContext(undefined, {
        threadId: source,
        resourceId: RESOURCE_ID,
        execution: true,
      });
      const view = context.get('controller') as { setState: (updates: Partial<State>) => Promise<void> };
      await view.setState({ yolo: false, smartEditing: false });

      agentThreadStreamRuntime.resetForTests();
      const rebuilt = await (
        await env.host()
      ).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID, threadId: source });
      expect(rebuilt.state.get()).toMatchObject({ yolo: false, smartEditing: false });
      expect(await env.callTool(rebuilt)).toBe('asked');
    } finally {
      await env.stop();
    }
  }, 30_000);

  // Channel auto-approve lifts the session's approval requirement for ordinary
  // tools (as in the channels suite); it does not override a tool's own
  // `requireApproval`, which is unchanged by COR-1681.
  it('channel auto-approve still skips approval after a rebuild with auto-approve off', async () => {
    const env = backend(engine);
    try {
      const first = await (await env.host()).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID });
      await first.state.set({ yolo: false });
      const threadId = first.thread.requireId();

      agentThreadStreamRuntime.resetForTests();
      const rebuilt = await (
        await env.host({ channelAutoApprove: true, toolRequiresApproval: false })
      ).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID, threadId });

      expect(rebuilt.state.get().yolo).toBe(false);
      expect(await env.callTool(rebuilt)).toBe('ran');
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('a rebuilt session that turns auto-approve back on keeps it on', async () => {
    const env = backend(engine);
    try {
      const first = await (await env.host()).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID });
      await first.state.set({ yolo: false });
      const threadId = first.thread.requireId();

      agentThreadStreamRuntime.resetForTests();
      const second = await (
        await env.host()
      ).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID, threadId });
      await second.state.set({ yolo: true });

      agentThreadStreamRuntime.resetForTests();
      const third = await (
        await env.host()
      ).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID, threadId });
      expect(third.state.get().yolo).toBe(true);
      expect(await env.callTool(third)).toBe('ran');
    } finally {
      await env.stop();
    }
  }, 30_000);
});
