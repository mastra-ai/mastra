/**
 * COR-1703: "Always allow" on an approval prompt must keep allowing that tool
 * category on the thread after the session is rebuilt (restart, idle unload,
 * another worker), stay on the thread that owned the prompt, and end when
 * Auto-approve is turned off.
 *
 * Each "host" is a fresh Agent + AgentController + Mastra over one shared store,
 * which is what a restart or a second worker looks like to the controller.
 */
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';

import { Agent } from '../../agent';
import { agentThreadStreamRuntime } from '../../agent/thread-stream-runtime';
import { InMemoryServerCache } from '../../cache';
import { EventEmitterPubSub } from '../../events';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { InMemoryStore } from '../../storage/mock';
import { createTool } from '../../tools';
import { AgentController } from '../agent-controller';
import type { Session } from '../session';
import { createMockWorkspace } from '../test-utils';
import type { AgentControllerEvent } from '../types';

type State = { yolo?: boolean };

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const SESSION_ID = 'always-allow-session';
const RESOURCE_ID = 'always-allow-user';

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
type Answer = 'approve' | 'always_allow_category';

function backend(engine: Engine) {
  const storage = new InMemoryStore();
  const executed: string[] = [];
  const hosts: Mastra[] = [];

  /** Boot a fresh host (a restart, or another worker) over the shared store. */
  const host = async () => {
    // No hardcoded requireApproval: whether `lookup` asks is the session's call.
    const lookup = createTool({
      id: 'lookup',
      description: 'look something up',
      inputSchema: z.object({ q: z.string() }),
      execute: async () => {
        executed.push('lookup');
        return { found: true };
      },
    });
    const agent = new Agent({
      id: 'always-allow-agent',
      name: 'always-allow-agent',
      instructions: 'test',
      model: model(),
      memory: new MockMemory({ storage }),
      tools: { lookup },
      ...(engine === 'native evented' && { durable: { executionEngine: 'evented' as const } }),
    });
    const controller = new AgentController<State>({
      workspace: createMockWorkspace(),
      id: 'always-allow-controller',
      initialState: { yolo: false },
      toolCategoryResolver: () => 'mcp',
      modes: [{ id: 'default', name: 'Default', default: true, agent, defaultModelId: 'mock-model' }],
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
    hosts.push(mastra);
    return controller;
  };

  /** Send a message that calls `lookup`; answer a prompt with `answer`. Reports whether it asked or ran. */
  const callTool = async (session: Session<State>, answer: Answer = 'approve'): Promise<'asked' | 'ran'> => {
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
        expect(executed.length).toBe(before);
        expect(session.respondToToolApproval({ decision: answer, toolCallId: asked.toolCallId })).toMatchObject({
          accepted: true,
        });
        await vi.waitFor(() => expect(events.some(event => event.type === 'agent_end')).toBe(true), {
          timeout: 10_000,
        });
        expect(executed.length).toBe(before + 1);
        return 'asked';
      }
      expect(executed.length).toBe(before + 1);
      return 'ran';
    } finally {
      unsubscribe();
    }
  };

  /** The grants saved on a thread. */
  const savedGrants = async (session: Session<State>, threadId: string) =>
    ((await session.thread.getById({ threadId }))?.metadata as Record<string, unknown> | undefined)?.toolGrants;

  const stop = async () => {
    for (const mastra of hosts) await mastra.stopWorkers().catch(() => {});
  };

  /** Make the next thread save fail, as a storage outage would. */
  const failNextThreadSave = async () => {
    const memory = await storage.getStore('memory');
    vi.spyOn(memory!, 'saveThread').mockRejectedValueOnce(new Error('storage down'));
  };

  /** Fail the next save that drops the thread's saved grants, leaving other saves alone. */
  const failGrantClear = async () => {
    const memory = await storage.getStore('memory');
    const real = memory!.saveThread.bind(memory);
    let failed = false;
    vi.spyOn(memory!, 'saveThread').mockImplementation(async (args: any) => {
      if (!failed && !(args.thread?.metadata && 'toolGrants' in args.thread.metadata)) {
        failed = true;
        throw new Error('storage down');
      }
      return real(args);
    });
  };

  return { host, callTool, savedGrants, failNextThreadSave, failGrantClear, stop };
}

afterEach(() => {
  agentThreadStreamRuntime.resetForTests();
});

describe.each(['plain', 'native evented'] as const)('"Always allow" persistence (%s)', engine => {
  it('keeps allowing the category after a restart', async () => {
    const env = backend(engine);
    try {
      const first = await (await env.host()).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID });
      const threadId = first.thread.requireId();
      expect(await env.callTool(first, 'always_allow_category')).toBe('asked');
      expect(await env.callTool(first)).toBe('ran');
      await vi.waitFor(async () => expect(await env.savedGrants(first, threadId)).toEqual({ categories: ['mcp'] }));
      // The click is not a saved rule.
      expect(first.permissions.getRules()).toEqual({ categories: {}, tools: {} });

      agentThreadStreamRuntime.resetForTests();
      const restarted = await (
        await env.host()
      ).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID, threadId });

      expect(await env.callTool(restarted)).toBe('ran');
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('keeps allowing the category after an idle unload on the same host', async () => {
    const env = backend(engine);
    try {
      const controller = await env.host();
      const first = await controller.createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID });
      const threadId = first.thread.requireId();
      expect(await env.callTool(first, 'always_allow_category')).toBe('asked');
      await vi.waitFor(async () => expect(await env.savedGrants(first, threadId)).toEqual({ categories: ['mcp'] }));

      await controller.deleteSession({ sessionId: SESSION_ID });
      const reloaded = await controller.createSession({
        id: SESSION_ID,
        ownerId: 'o',
        resourceId: RESOURCE_ID,
        threadId,
      });

      expect(await env.callTool(reloaded)).toBe('ran');
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('saves a grant on the thread that owned the prompt, not the thread the session is on', async () => {
    const env = backend(engine);
    try {
      const controller = await env.host();
      const session = await controller.createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID });
      const threadA = session.thread.requireId();
      const threadB = (await session.thread.create()).id;
      // A prompt parked by a background run on A is answered while the session is on B.
      void session.approval.arm({ toolName: 'lookup', toolCallId: 'background-call', threadId: threadA });
      session.respondToToolApproval({ decision: 'always_allow_category', toolCallId: 'background-call' });
      await vi.waitFor(async () => expect(await env.savedGrants(session, threadA)).toEqual({ categories: ['mcp'] }));
      expect(await env.savedGrants(session, threadB)).toBeUndefined();
      expect(await env.callTool(session)).toBe('asked');

      await controller.deleteSession({ sessionId: SESSION_ID });
      const onB = await controller.createSession({
        id: SESSION_ID,
        ownerId: 'o',
        resourceId: RESOURCE_ID,
        threadId: threadB,
      });
      expect(await env.callTool(onB)).toBe('asked');
      await onB.thread.switch({ threadId: threadA });
      expect(await env.callTool(onB)).toBe('ran');
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('forgets the grant when Auto-approve is turned off, including after a restart', async () => {
    const env = backend(engine);
    try {
      const first = await (await env.host()).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID });
      const threadId = first.thread.requireId();
      expect(await env.callTool(first, 'always_allow_category')).toBe('asked');
      await vi.waitFor(async () => expect(await env.savedGrants(first, threadId)).toEqual({ categories: ['mcp'] }));

      await first.state.set({ yolo: true });
      // A client that re-reads grants when the change is announced already sees them gone.
      let grantsWhenAnnounced: string[] | undefined;
      const unsubscribe = first.subscribe(event => {
        if (event.type === 'state_changed' && event.state.yolo === false) {
          grantsWhenAnnounced = first.getGrants().categories;
        }
      });
      await first.state.set({ yolo: false });
      unsubscribe();
      expect(grantsWhenAnnounced).toEqual([]);
      expect(await env.savedGrants(first, threadId)).toBeUndefined();
      expect(await env.callTool(first)).toBe('asked');

      agentThreadStreamRuntime.resetForTests();
      const restarted = await (
        await env.host()
      ).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID, threadId });
      expect(await env.callTool(restarted)).toBe('asked');
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('asks again after the grant is revoked, here and after a restart', async () => {
    const env = backend(engine);
    try {
      const first = await (await env.host()).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID });
      const threadId = first.thread.requireId();
      expect(await env.callTool(first, 'always_allow_category')).toBe('asked');
      await vi.waitFor(async () => expect(await env.savedGrants(first, threadId)).toEqual({ categories: ['mcp'] }));

      await first.revokeCategoryGrant('mcp');
      expect(await env.savedGrants(first, threadId)).toBeUndefined();
      expect(await env.callTool(first)).toBe('asked');

      agentThreadStreamRuntime.resetForTests();
      const restarted = await (
        await env.host()
      ).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID, threadId });
      expect(await env.callTool(restarted)).toBe('asked');
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('fails turning Auto-approve off when its grants cannot be cleared from the thread', async () => {
    const env = backend(engine);
    try {
      const first = await (await env.host()).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID });
      const threadId = first.thread.requireId();
      expect(await env.callTool(first, 'always_allow_category')).toBe('asked');
      await vi.waitFor(async () => expect(await env.savedGrants(first, threadId)).toEqual({ categories: ['mcp'] }));

      await first.state.set({ yolo: true });
      await env.failGrantClear();
      await expect(first.state.set({ yolo: false })).rejects.toThrow('could not be cleared');
      expect(first.hasCategoryGrant('mcp')).toBe(false);
      expect(await env.savedGrants(first, threadId)).toEqual({ categories: ['mcp'] });

      // Toggling again retries the clear.
      await first.state.set({ yolo: true });
      await first.state.set({ yolo: false });
      expect(await env.savedGrants(first, threadId)).toBeUndefined();
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('fails turning Auto-approve off when that choice cannot be saved, so it would not come back on silently', async () => {
    const env = backend(engine);
    try {
      const first = await (await env.host()).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID });
      const threadId = first.thread.requireId();
      await first.state.set({ yolo: true });

      await env.failNextThreadSave();
      await expect(first.state.set({ yolo: false })).rejects.toThrow('could not be saved');
      // Off here regardless; the lost save is what would turn it back on after a reload.
      expect(first.state.get().yolo).toBe(false);
      expect(await env.callTool(first)).toBe('asked');
      agentThreadStreamRuntime.resetForTests();
      const reloaded = await (
        await env.host()
      ).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID, threadId });
      expect(reloaded.state.get().yolo).toBe(true);

      // Toggling again retries the save.
      await reloaded.state.set({ yolo: false });
      agentThreadStreamRuntime.resetForTests();
      const restarted = await (
        await env.host()
      ).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID, threadId });
      expect(restarted.state.get().yolo).toBe(false);
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('fails a revoke whose save is lost instead of reporting success', async () => {
    const env = backend(engine);
    try {
      const first = await (await env.host()).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID });
      const threadId = first.thread.requireId();
      expect(await env.callTool(first, 'always_allow_category')).toBe('asked');
      await vi.waitFor(async () => expect(await env.savedGrants(first, threadId)).toEqual({ categories: ['mcp'] }));

      await env.failNextThreadSave();
      await expect(first.revokeCategoryGrant('mcp')).rejects.toThrow('storage down');
      // Not applied here any more, and the caller knows the saved grant is still there.
      expect(first.hasCategoryGrant('mcp')).toBe(false);
      expect(await env.savedGrants(first, threadId)).toEqual({ categories: ['mcp'] });

      expect(await first.revokeCategoryGrant('mcp')).toBe(true);
      expect(await env.savedGrants(first, threadId)).toBeUndefined();
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('stops allowing on a stale host once it reloads a thread whose grant was revoked elsewhere', async () => {
    const env = backend(engine);
    try {
      const stale = await (await env.host()).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID });
      const threadId = stale.thread.requireId();
      const other = (await stale.thread.create()).id;
      await stale.thread.switch({ threadId });
      expect(await env.callTool(stale, 'always_allow_category')).toBe('asked');
      await vi.waitFor(async () => expect(await env.savedGrants(stale, threadId)).toEqual({ categories: ['mcp'] }));

      const elsewhere = await (
        await env.host()
      ).createSession({ id: 'other-session', ownerId: 'o', resourceId: RESOURCE_ID, threadId });
      expect(await elsewhere.revokeCategoryGrant('mcp')).toBe(true);

      await stale.thread.switch({ threadId: other });
      await stale.thread.switch({ threadId });
      await vi.waitFor(() => expect(stale.getGrants().categories).toEqual([]));
      expect(await env.callTool(stale)).toBe('asked');
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('drops a grant revoked elsewhere as soon as fresh thread metadata is loaded', async () => {
    const env = backend(engine);
    try {
      const stale = await (await env.host()).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID });
      const threadId = stale.thread.requireId();
      expect(await env.callTool(stale, 'always_allow_category')).toBe('asked');
      await vi.waitFor(async () => expect(await env.savedGrants(stale, threadId)).toEqual({ categories: ['mcp'] }));
      stale.grantCategory('edit', threadId);

      const elsewhere = await (
        await env.host()
      ).createSession({ id: 'other-session', ownerId: 'o', resourceId: RESOURCE_ID, threadId });
      expect(await elsewhere.revokeCategoryGrant('mcp')).toBe(true);

      // A background wake loads the thread's metadata before running on it.
      const fresh = await stale.thread.getById({ threadId });
      stale.__restoreCategoryGrants(threadId, fresh?.metadata as Record<string, unknown>);
      expect(stale.hasCategoryGrant('mcp', threadId)).toBe(false);
      expect(stale.hasCategoryGrant('edit', threadId)).toBe(true);
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('keeps thread grants added in code when saved grants are written or reloaded', async () => {
    const env = backend(engine);
    try {
      const session = await (await env.host()).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID });
      const threadId = session.thread.requireId();
      const other = (await session.thread.create()).id;
      await session.thread.switch({ threadId });
      session.grantCategory('edit', threadId);

      expect(await env.callTool(session, 'always_allow_category')).toBe('asked');
      await vi.waitFor(async () => expect(await env.savedGrants(session, threadId)).toEqual({ categories: ['mcp'] }));
      expect(session.hasCategoryGrant('edit', threadId)).toBe(true);

      await session.thread.switch({ threadId: other });
      await session.thread.switch({ threadId });
      await vi.waitFor(() => expect(session.getGrants().categories.sort()).toEqual(['edit', 'mcp']));

      expect(await session.revokeCategoryGrant('mcp')).toBe(true);
      expect(session.hasCategoryGrant('edit', threadId)).toBe(true);
      expect(session.hasCategoryGrant('mcp', threadId)).toBe(false);
      expect(await env.savedGrants(session, threadId)).toBeUndefined();
    } finally {
      await env.stop();
    }
  }, 30_000);

  it('reports whether the thread had the grant, ignoring session-wide grants', async () => {
    const env = backend(engine);
    try {
      const session = await (await env.host()).createSession({ id: SESSION_ID, ownerId: 'o', resourceId: RESOURCE_ID });
      session.grantCategory('mcp');
      expect(await session.revokeCategoryGrant('mcp')).toBe(false);
      expect(session.getGrants().categories).toEqual(['mcp']);
    } finally {
      await env.stop();
    }
  }, 30_000);
});
