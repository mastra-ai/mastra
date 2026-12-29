import { createHash } from 'node:crypto';

import { Agent } from '@mastra/core/agent';
import { AgentController } from '@mastra/core/agent-controller';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import { Workspace } from '@mastra/core/workspace';
import { Memory } from '@mastra/memory';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { z } from 'zod';

import { MASTRA_USER_KEY } from '../constants';
import { HTTPException } from '../http-exception';
import { parseRouteQueryParams } from '../server-adapter';
import { redactStreamChunk } from '../server-adapter/redact';
import { serializeStreamChunk } from '../server-adapter/serialize';
import {
  LIST_AGENT_CONTROLLERS_ROUTE,
  CREATE_AGENT_CONTROLLER_SESSION_ROUTE,
  SEND_AGENT_CONTROLLER_MESSAGE_ROUTE,
  ABORT_AGENT_CONTROLLER_SESSION_ROUTE,
  STREAM_AGENT_CONTROLLER_SESSION_ROUTE,
  GET_AGENT_CONTROLLER_SESSION_STATE_ROUTE,
  SET_AGENT_CONTROLLER_SESSION_STATE_ROUTE,
  LIST_AGENT_CONTROLLER_MODES_ROUTE,
  LIST_AGENT_CONTROLLER_ACTIVE_RUNS_ROUTE,
  LIST_AGENT_CONTROLLER_THREADS_ROUTE,
  SWITCH_AGENT_CONTROLLER_MODE_ROUTE,
  SWITCH_AGENT_CONTROLLER_MODEL_ROUTE,
  DELETE_AGENT_CONTROLLER_THREAD_ROUTE,
  RENAME_AGENT_CONTROLLER_THREAD_ROUTE,
  CREATE_AGENT_CONTROLLER_THREAD_ROUTE,
  SEND_AGENT_CONTROLLER_NOTIFICATION_ROUTE,
  LIST_AGENT_CONTROLLER_THREAD_MESSAGES_ROUTE,
  SWITCH_AGENT_CONTROLLER_THREAD_ROUTE,
  TRANSFER_AGENT_CONTROLLER_THREAD_OWNERSHIP_ROUTE,
  STEER_AGENT_CONTROLLER_SESSION_ROUTE,
  FOLLOW_UP_AGENT_CONTROLLER_SESSION_ROUTE,
  AGENT_CONTROLLER_TOOL_APPROVAL_ROUTE,
  AGENT_CONTROLLER_TOOL_SUSPENSION_ROUTE,
  GET_AGENT_CONTROLLER_OM_RECORD_ROUTE,
  GET_AGENT_CONTROLLER_RESOURCE_IDS_ROUTE,
  GET_AGENT_CONTROLLER_GOAL_ROUTE,
  GET_AGENT_CONTROLLER_PERMISSIONS_ROUTE,
  SET_AGENT_CONTROLLER_RESOURCE_ID_ROUTE,
  SET_AGENT_CONTROLLER_GOAL_ROUTE,
  UPDATE_AGENT_CONTROLLER_GOAL_ROUTE,
  CLEAR_AGENT_CONTROLLER_GOAL_ROUTE,
  SET_AGENT_CONTROLLER_CATEGORY_PERMISSION_ROUTE,
  SET_AGENT_CONTROLLER_TOOL_PERMISSION_ROUTE,
  REVOKE_AGENT_CONTROLLER_CATEGORY_GRANT_ROUTE,
} from './agent-controller';

function makeAgent(id = 'test-agent') {
  return new Agent({ id, name: id, instructions: 'test', model: {} as any });
}

/**
 * Builds the `code` controller on the given storage.
 * @param memory The controller's memory, static or a dynamic factory. Omit it for a controller without memory.
 */
function makeControllerOn(storage: InMemoryStore, memory?: ConstructorParameters<typeof AgentController>[0]['memory']) {
  return new AgentController({
    id: 'code',
    storage,
    memory,
    workspace: new Workspace({ name: 'test-workspace', skills: ['/tmp/test-skills'] }),
    modes: [
      { id: 'build', name: 'Build', default: true, agent: makeAgent() },
      { id: 'plan', name: 'Plan', agent: makeAgent() },
    ],
  });
}

function makeMastra() {
  const storage = new InMemoryStore();
  const controller = new AgentController({
    id: 'code',
    storage,
    workspace: new Workspace({ name: 'test-workspace', skills: ['/tmp/test-skills'] }),
    modes: [
      { id: 'build', name: 'Build', default: true, agent: makeAgent() },
      { id: 'plan', name: 'Plan', agent: makeAgent() },
    ],
  });
  const mastra = new Mastra({ agentControllers: { code: controller }, storage });
  return { mastra, controller };
}

describe('agent-controller routes', () => {
  let mastra: Mastra;

  beforeEach(() => {
    ({ mastra } = makeMastra());
  });

  describe('LIST_AGENT_CONTROLLERS_ROUTE', () => {
    it('lists registered agent controllers by id', async () => {
      const res = await LIST_AGENT_CONTROLLERS_ROUTE.handler({ mastra } as any);
      expect(res).toEqual({ agentControllers: [{ id: 'code' }] });
    });

    it('returns an empty list when none registered', async () => {
      const empty = new Mastra({ storage: new InMemoryStore() });
      const res = await LIST_AGENT_CONTROLLERS_ROUTE.handler({ mastra: empty } as any);
      expect(res).toEqual({ agentControllers: [] });
    });
  });

  describe('CREATE_AGENT_CONTROLLER_SESSION_ROUTE', () => {
    it('creates a session and returns its resourceId and threadId', async () => {
      const res = (await CREATE_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        resourceId: 'user-1',
      } as any)) as { controllerId: string; resourceId: string; threadId?: string };

      expect(res.controllerId).toBe('code');
      expect(res.resourceId).toBe('user-1');
      expect(typeof res.threadId).toBe('string');
    });

    it('is get-or-create: same resourceId resumes the same thread', async () => {
      const first = (await CREATE_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        resourceId: 'user-1',
      } as any)) as { threadId?: string };
      const second = (await CREATE_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        resourceId: 'user-1',
      } as any)) as { threadId?: string };

      expect(second.threadId).toBe(first.threadId);
    });

    it('binds the session to an exact thread id when requested', async () => {
      const res = (await CREATE_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        resourceId: 'user-1',
        threadId: 'factory-session-1',
      } as any)) as { resourceId: string; threadId?: string };

      expect(res.resourceId).toBe('user-1');
      expect(res.threadId).toBe('factory-session-1');
    });

    it('404s for an unknown agent controller id', async () => {
      await expect(
        CREATE_AGENT_CONTROLLER_SESSION_ROUTE.handler({ mastra, controllerId: 'nope', resourceId: 'user-1' } as any),
      ).rejects.toBeInstanceOf(HTTPException);
    });
  });

  describe('sessions addressed by sessionId', () => {
    it('addresses a session created with only a resourceId by that resourceId', async () => {
      const created = (await CREATE_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        resourceId: 'user-plain',
      } as any)) as { sessionId: string; resourceId: string; threadId?: string };

      expect(created.sessionId).toBe('user-plain');
      expect(created.resourceId).toBe('user-plain');

      const state = (await GET_AGENT_CONTROLLER_SESSION_STATE_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-plain',
      } as any)) as { sessionId: string; resourceId: string; threadId?: string };
      expect(state).toMatchObject({ sessionId: 'user-plain', resourceId: 'user-plain', threadId: created.threadId });
    });

    it('addresses a session created with a resourceId and threadId but no sessionId by its resourceId', async () => {
      const created = (await CREATE_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        resourceId: 'user-ticket',
        threadId: 'ticket-1',
      } as any)) as { sessionId: string; resourceId: string; threadId?: string };

      expect(created).toMatchObject({ sessionId: 'user-ticket', resourceId: 'user-ticket', threadId: 'ticket-1' });
      const state = (await GET_AGENT_CONTROLLER_SESSION_STATE_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-ticket',
      } as any)) as { sessionId: string; resourceId: string; threadId?: string };
      expect(state).toMatchObject({ sessionId: 'user-ticket', resourceId: 'user-ticket', threadId: 'ticket-1' });
    });

    it('drives two sessions sharing one resourceId independently', async () => {
      for (const id of ['run-a', 'run-b']) {
        await CREATE_AGENT_CONTROLLER_SESSION_ROUTE.handler({
          mastra,
          controllerId: 'code',
          resourceId: 'factory-shared',
          sessionId: id,
          threadId: id,
        } as any);
      }
      const controller = mastra.getAgentController('code')!;
      const runA = (await controller.getSession('run-a'))!;
      const runB = (await controller.getSession('run-b'))!;
      expect(runA).not.toBe(runB);
      const abortA = vi.spyOn(runA, 'abort');
      const abortB = vi.spyOn(runB, 'abort');

      await SWITCH_AGENT_CONTROLLER_MODE_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'run-a',
        modeId: 'plan',
      } as any);
      await ABORT_AGENT_CONTROLLER_SESSION_ROUTE.handler({ mastra, controllerId: 'code', sessionId: 'run-a' } as any);

      const stateA = (await GET_AGENT_CONTROLLER_SESSION_STATE_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'run-a',
      } as any)) as { resourceId: string; threadId?: string; modeId: string };
      const stateB = (await GET_AGENT_CONTROLLER_SESSION_STATE_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'run-b',
      } as any)) as { resourceId: string; threadId?: string; modeId: string };

      expect(stateA).toMatchObject({ resourceId: 'factory-shared', threadId: 'run-a', modeId: 'plan' });
      expect(stateB).toMatchObject({ resourceId: 'factory-shared', threadId: 'run-b', modeId: 'build' });
      expect(abortA).toHaveBeenCalled();
      expect(abortB).not.toHaveBeenCalled();
    });

    it('lists every thread of the shared resource from either session', async () => {
      for (const id of ['list-a', 'list-b']) {
        await CREATE_AGENT_CONTROLLER_SESSION_ROUTE.handler({
          mastra,
          controllerId: 'code',
          resourceId: 'factory-listing',
          sessionId: id,
          threadId: id,
        } as any);
      }

      const listed = (await LIST_AGENT_CONTROLLER_THREADS_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'list-a',
      } as any)) as { threads: Array<{ id: string }> };

      expect(listed.threads.map(thread => thread.id).sort()).toEqual(['list-a', 'list-b']);
    });

    it('recovers a session that is no longer live under its thread\u2019s resource', async () => {
      const controller = mastra.getAgentController('code')!;
      await controller.init();
      await controller.createSession({
        id: 'run-recover',
        resourceId: 'factory-recover',
        threadId: 'run-recover',
        ownerId: controller.id,
      });
      // A newer thread on the same resource must not be picked up instead.
      await controller.createSession({
        id: 'run-other',
        resourceId: 'factory-recover',
        threadId: 'run-other',
        ownerId: controller.id,
      });
      await controller.deleteSession({ sessionId: 'run-recover' });

      const state = (await GET_AGENT_CONTROLLER_SESSION_STATE_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'run-recover',
      } as any)) as { sessionId: string; resourceId: string; threadId?: string };

      expect(state).toMatchObject({ sessionId: 'run-recover', resourceId: 'factory-recover', threadId: 'run-recover' });
    });

    it('resumes a session created by id alone on the resource its thread already has', async () => {
      const controller = mastra.getAgentController('code')!;
      await controller.init();
      await controller.createSession({
        id: 'run-cold',
        resourceId: 'factory-cold',
        threadId: 'run-cold',
        ownerId: controller.id,
      });
      await controller.deleteSession({ sessionId: 'run-cold' });

      const created = (await CREATE_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'run-cold',
      } as any)) as { sessionId: string; resourceId: string; threadId?: string };

      expect(created).toMatchObject({ sessionId: 'run-cold', resourceId: 'factory-cold', threadId: 'run-cold' });
    });
  });

  describe('ABORT_AGENT_CONTROLLER_SESSION_ROUTE', () => {
    it('acks an abort on an idle session', async () => {
      await CREATE_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra: mastra,
        controllerId: 'code',
        resourceId: 'user-1',
      } as any);
      const res = await ABORT_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-1',
      } as any);
      expect(res).toEqual({ ok: true });
    });
  });

  describe('SWITCH_AGENT_CONTROLLER_THREAD_ROUTE', () => {
    it('does not interrupt the session when the requested thread is already active', async () => {
      const controller = mastra.getAgentController('code');
      if (!controller) throw new Error('Expected the code agent controller');
      await controller.init();
      const session = await controller.createSession({ resourceId: 'user-1', id: 'user-1', ownerId: controller.id });
      const threadId = session.thread.requireId();
      const switchThread = vi.spyOn(session.thread, 'switch');

      const response = await SWITCH_AGENT_CONTROLLER_THREAD_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-1',
        threadId,
      });

      expect(response).toEqual({ ok: true });
      expect(switchThread).not.toHaveBeenCalled();
    });
  });

  describe('"Always allow" grants', () => {
    it("lists the current thread's category grants and revokes them by category", async () => {
      const created = (await CREATE_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        resourceId: 'grant-user',
      } as any)) as { threadId: string };
      const session = await mastra.getAgentController('code')!.getSession('grant-user');
      session!.grantCategory('edit', created.threadId);
      const address = { mastra, controllerId: 'code', sessionId: 'grant-user' } as any;

      expect(await GET_AGENT_CONTROLLER_PERMISSIONS_ROUTE.handler(address)).toMatchObject({
        grants: { categories: ['edit'], tools: [] },
      });

      expect(await REVOKE_AGENT_CONTROLLER_CATEGORY_GRANT_ROUTE.handler({ ...address, category: 'edit' })).toEqual({
        ok: true,
        revoked: true,
      });
      expect(await GET_AGENT_CONTROLLER_PERMISSIONS_ROUTE.handler(address)).toMatchObject({
        grants: { categories: [], tools: [] },
      });
      expect(await REVOKE_AGENT_CONTROLLER_CATEGORY_GRANT_ROUTE.handler({ ...address, category: 'edit' })).toEqual({
        ok: true,
        revoked: false,
      });
    });
  });

  describe('read-only session routes', () => {
    it('require read permission', () => {
      for (const route of [
        STREAM_AGENT_CONTROLLER_SESSION_ROUTE,
        GET_AGENT_CONTROLLER_SESSION_STATE_ROUTE,
        GET_AGENT_CONTROLLER_OM_RECORD_ROUTE,
        GET_AGENT_CONTROLLER_RESOURCE_IDS_ROUTE,
        GET_AGENT_CONTROLLER_GOAL_ROUTE,
        GET_AGENT_CONTROLLER_PERMISSIONS_ROUTE,
      ]) {
        expect(route.requiresPermission).toBe('agent-controller:read');
      }
    });

    it('recovers a lost live session from its stored thread through the execute-authorized path', async () => {
      const storage = new InMemoryStore();
      const before = makeControllerOn(storage);
      await before.init();
      await before.createSession({ resourceId: 'lost-resource', id: 'lost-resource', threadId: 'lost-thread' });
      // A restart keeps the stored thread and drops the in-memory session.
      const controller = makeControllerOn(storage);
      const restarted = new Mastra({ agentControllers: { code: controller }, storage });
      const createSession = vi.spyOn(controller, 'createSession');

      const state = (await GET_AGENT_CONTROLLER_SESSION_STATE_ROUTE.handler({
        mastra: restarted,
        controllerId: 'code',
        sessionId: 'lost-resource',
      } as any)) as { threadId: string };

      expect(createSession).toHaveBeenCalledWith(
        expect.objectContaining({ resourceId: 'lost-resource', resumeOnly: true, requestContext: undefined }),
      );
      expect(state.threadId).toBe('lost-thread');
    });

    it('rebuilds a session named after its first thread with the settings it changed on another thread', async () => {
      const storage = new InMemoryStore();
      const before = makeControllerOn(storage);
      await before.init();
      // Many sessions share one resource; each starts on a thread named after itself.
      const other = await before.createSession({
        resourceId: 'shared',
        id: 'other',
        ownerId: before.id,
        threadId: 'other',
      });
      const session = await before.createSession({
        resourceId: 'shared',
        id: 'sess',
        ownerId: before.id,
        threadId: 'sess',
      });
      await session.thread.create();
      await session.state.set({ yolo: false } as any);
      await other.thread.create();

      const controller = makeControllerOn(storage);
      const restarted = new Mastra({ agentControllers: { code: controller }, storage });
      const state = (await GET_AGENT_CONTROLLER_SESSION_STATE_ROUTE.handler({
        mastra: restarted,
        controllerId: 'code',
        sessionId: 'sess',
      } as any)) as { threadId: string };

      // It resumes on its own thread, as before; that thread holds the session's settings.
      expect(state.threadId).toBe('sess');
      expect((await controller.getSession('sess'))?.state.get()).toMatchObject({ yolo: false });
    });

    it('returns 404 instead of starting a session that was never created', async () => {
      const controller = mastra.getAgentController('code')!;

      await expect(
        GET_AGENT_CONTROLLER_SESSION_STATE_ROUTE.handler({
          mastra,
          controllerId: 'code',
          sessionId: 'missing-resource',
        } as any),
      ).rejects.toMatchObject({ status: 404 });
      expect(await controller.getSession('missing-resource')).toBeUndefined();
      expect(await controller.queryThreads({ resourceId: 'missing-resource' })).toEqual([]);
    });
  });

  describe('SEND_AGENT_CONTROLLER_MESSAGE_ROUTE', () => {
    it('acks a send (reply streams over SSE, not this response)', async () => {
      await CREATE_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra: mastra,
        controllerId: 'code',
        resourceId: 'user-1',
      } as any);
      const res = await SEND_AGENT_CONTROLLER_MESSAGE_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-1',
        message: 'hello',
      } as any);
      expect(res).toEqual({ ok: true });
    });

    it('rejects a send to a session that was never started instead of creating a random thread', async () => {
      const controller = mastra.getAgentController('code')!;

      await expect(
        SEND_AGENT_CONTROLLER_MESSAGE_ROUTE.handler({
          mastra,
          controllerId: 'code',
          sessionId: 'never-started',
          message: 'hello',
        } as any),
      ).rejects.toMatchObject({ status: 404 });
      expect(await controller.getSession('never-started')).toBeUndefined();
      expect(await controller.queryThreads({ resourceId: 'never-started' })).toEqual([]);
    });

    // Scopes are authority: a remote caller never names them. Hosts derive them from
    // trusted request context through the agent's `scopes` function instead.
    it('never passes scopes from the request body to the session', async () => {
      const controller = mastra.getAgentController('code')!;
      await controller.init();
      const session = await controller.createSession({ resourceId: 'user-scopes', id: 'user-scopes', ownerId: 'code' });
      const spy = vi.spyOn(session, 'sendMessage').mockResolvedValue(undefined);

      await expect(
        SEND_AGENT_CONTROLLER_MESSAGE_ROUTE.handler({
          mastra,
          controllerId: 'code',
          sessionId: 'user-scopes',
          message: 'hello',
          scopes: ['org:other'],
        } as any),
      ).resolves.toEqual({ ok: true });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]![0]).not.toHaveProperty('scopes');
    });
  });

  // The messages/steer/follow-up/tool-suspension routes ack immediately and let
  // the session finish the turn in the background. Session methods can still reject (e.g.
  // `sendMessage` rejects when signal submission fails before a stream starts),
  // and an unobserved rejection crashes the process on Node's default
  // `--unhandled-rejections=throw` (see mastra-ai/mastra#19734). The routes must
  // observe the failure: log it and tell the session's subscribers.
  describe('background session failures', () => {
    async function getRouteSession(resourceId: string) {
      const controller = mastra.getAgentController('code')!;
      await controller.init();
      return controller.createSession({ resourceId, id: resourceId, ownerId: controller.id });
    }

    const cases = [
      { name: 'sendMessage', method: 'sendMessage', route: SEND_AGENT_CONTROLLER_MESSAGE_ROUTE },
      { name: 'steer', method: 'steer', route: STEER_AGENT_CONTROLLER_SESSION_ROUTE },
      { name: 'followUp', method: 'followUp', route: FOLLOW_UP_AGENT_CONTROLLER_SESSION_ROUTE },
      {
        name: 'respondToToolSuspension',
        method: 'respondToToolSuspension',
        route: AGENT_CONTROLLER_TOOL_SUSPENSION_ROUTE,
      },
    ] as const;

    for (const { name, method, route } of cases) {
      it(`still acks, logs, and emits an error event when session.${name} rejects`, async () => {
        const session = await getRouteSession(`user-bg-${name}`);
        const failure = new Error('signal failed before stream started');
        vi.spyOn(session, method as any).mockRejectedValue(failure);
        vi.spyOn(session, 'claimToolSuspension').mockReturnValue({
          accepted: true,
          toolCallId: 'call',
          address: {
            threadId: session.thread.requireId(),
            resourceId: session.identity.getResourceId(),
            runId: 'run',
            toolCallId: 'call',
          },
          claimKey: `${session.thread.requireId()}\0run\0call`,
        });
        const errorLog = vi.spyOn(mastra.getLogger(), 'error').mockImplementation(() => {});

        const events: any[] = [];
        const unsubscribe = session.subscribe(event => {
          if (event.type === 'error') events.push(event);
        });

        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => unhandled.push(reason);
        process.on('unhandledRejection', onUnhandled);

        try {
          const res = await route.handler({
            mastra,
            controllerId: 'code',
            sessionId: `user-bg-${name}`,
            message: 'hello',
          } as any);
          expect(res).toEqual({ ok: true });

          // Let the rejection settle and any unhandled-rejection fire.
          await new Promise(resolve => setTimeout(resolve, 0));
          await new Promise(resolve => setTimeout(resolve, 0));

          expect(unhandled).toEqual([]);
          expect(errorLog).toHaveBeenCalledWith(
            expect.stringContaining(name),
            expect.objectContaining({ operation: name, error: failure }),
          );
          expect(events).toEqual([expect.objectContaining({ type: 'error', error: failure })]);
        } finally {
          process.off('unhandledRejection', onUnhandled);
          unsubscribe();
        }
      });
    }
  });

  describe('requestContext forwarding', () => {
    // Identity injected by `server.middleware` arrives on the handler as
    // `requestContext`; the session-write routes must thread it through to the
    // session methods (which pass it to the run engine) or dynamic
    // instructions/tools see an empty context (see mastra-ai/mastra#18916).
    async function getRouteSession(resourceId: string) {
      const controller = mastra.getAgentController('code')!;
      await controller.init();
      // Same get-or-create call the route handlers make, so this returns the
      // exact session instance the handler will operate on.
      return controller.createSession({ resourceId, id: resourceId, ownerId: controller.id });
    }

    function makeRequestContext() {
      const requestContext = new RequestContext();
      requestContext.set('tenantId', 'acme');
      requestContext.set(MASTRA_USER_KEY, { id: 'user-123', name: 'Ada' });
      return requestContext;
    }

    it('forwards requestContext to session.sendMessage', async () => {
      const session = await getRouteSession('user-rc');
      const spy = vi.spyOn(session, 'sendMessage').mockResolvedValue(undefined);
      const requestContext = makeRequestContext();

      await SEND_AGENT_CONTROLLER_MESSAGE_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-rc',
        message: 'hello',
        requestContext,
      } as any);

      expect(spy).toHaveBeenCalledWith({
        content: 'hello',
        requestContext,
        author: { id: 'user-123' },
      });
    });

    it('does not stamp an author without an authenticated user id', async () => {
      const session = await getRouteSession('user-no-author');
      const spy = vi.spyOn(session, 'sendMessage').mockResolvedValue(undefined);
      const requestContext = new RequestContext();
      requestContext.set(MASTRA_USER_KEY, { name: 'Missing id' });

      await SEND_AGENT_CONTROLLER_MESSAGE_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-no-author',
        message: 'hello',
        requestContext,
      } as any);

      expect(spy).toHaveBeenCalledWith({ content: 'hello', requestContext });
    });

    it('forwards the authenticated user as the steer author', async () => {
      const session = await getRouteSession('user-steer-author');
      const spy = vi.spyOn(session, 'steer').mockResolvedValue(undefined);
      const requestContext = makeRequestContext();

      await STEER_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-steer-author',
        message: 'change direction',
        requestContext,
      } as any);

      expect(spy).toHaveBeenCalledWith({
        content: 'change direction',
        requestContext,
        author: { id: 'user-123' },
      });
    });

    it('forwards requestContext to session.thread.switch', async () => {
      const session = await getRouteSession('user-rc');
      const spy = vi.spyOn(session.thread, 'switch').mockResolvedValue(undefined);
      const requestContext = makeRequestContext();

      await SWITCH_AGENT_CONTROLLER_THREAD_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-rc',
        threadId: 'another-thread',
        requestContext,
      } as any);

      expect(spy).toHaveBeenCalledWith({ threadId: 'another-thread', requestContext });
    });

    it('transfers thread ownership to the authenticated user from the request context', async () => {
      const session = await getRouteSession('user-transfer');
      const requestContext = makeRequestContext();

      const res = await TRANSFER_AGENT_CONTROLLER_THREAD_OWNERSHIP_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-transfer',
        threadId: session.thread.getId(),
        requestContext,
      } as any);

      expect(res).toEqual({ ok: true, ownerId: 'user-123' });
      await expect(session.thread.getOwner()).resolves.toBe('user-123');
    });

    it('acknowledges a transfer to the current owner without emitting an ownership change', async () => {
      const session = await getRouteSession('user-transfer-noop');
      const threadId = session.thread.getId()!;
      await session.thread.transferOwnership({ toOwnerId: 'user-123' });
      const events: unknown[] = [];
      session.subscribe(event => {
        if (event.type === 'thread_owner_changed') events.push(event);
      });

      const res = await TRANSFER_AGENT_CONTROLLER_THREAD_OWNERSHIP_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-transfer-noop',
        threadId,
        requestContext: makeRequestContext(),
      } as any);

      expect(res).toEqual({ ok: true, ownerId: 'user-123' });
      expect(events).toEqual([]);
      await expect(session.thread.getOwner()).resolves.toBe('user-123');
    });

    it('returns 404 for an unknown thread', async () => {
      await getRouteSession('user-transfer-missing');

      await expect(
        TRANSFER_AGENT_CONTROLLER_THREAD_OWNERSHIP_ROUTE.handler({
          mastra,
          controllerId: 'code',
          sessionId: 'user-transfer-missing',
          threadId: 'no-such-thread',
          requestContext: makeRequestContext(),
        } as any),
      ).rejects.toMatchObject({ status: 404 });
    });

    it('returns 404 for a thread that belongs to another resource and leaves its owner unchanged', async () => {
      const victim = await getRouteSession('user-transfer-victim');
      const victimThreadId = victim.thread.getId()!;
      const ownerBefore = await victim.thread.getOwner();

      await expect(
        TRANSFER_AGENT_CONTROLLER_THREAD_OWNERSHIP_ROUTE.handler({
          mastra,
          controllerId: 'code',
          sessionId: 'user-transfer-attacker',
          threadId: victimThreadId,
          requestContext: makeRequestContext(),
        } as any),
      ).rejects.toMatchObject({ status: 404 });
      await expect(victim.thread.getOwner()).resolves.toBe(ownerBefore);
    });

    it('requires memory write FGA permission on the thread before transferring', async () => {
      const session = await getRouteSession('user-transfer-fga');
      const threadId = session.thread.getId()!;
      const ownerBefore = await session.thread.getOwner();
      const require = vi.fn().mockRejectedValue(new HTTPException(403, { message: 'denied' }));
      vi.spyOn(mastra, 'getServer').mockReturnValue({ fga: { require } } as any);
      const requestContext = makeRequestContext();
      const user = { id: 'user-123' };
      requestContext.set('user', user);

      await expect(
        TRANSFER_AGENT_CONTROLLER_THREAD_OWNERSHIP_ROUTE.handler({
          mastra,
          controllerId: 'code',
          sessionId: 'user-transfer-fga',
          threadId,
          requestContext,
        } as any),
      ).rejects.toMatchObject({ status: 403 });
      expect(require).toHaveBeenCalledWith(user, {
        resource: { type: 'thread', id: threadId },
        permission: 'memory:write',
        context: expect.objectContaining({ resourceId: 'user-transfer-fga' }),
      });
      await expect(session.thread.getOwner()).resolves.toBe(ownerBefore);
    });

    it('transfers a non-active thread without changing the active thread', async () => {
      const session = await getRouteSession('user-transfer-other');
      const targetThreadId = session.thread.getId()!;
      await session.thread.create({ title: 'Active' });
      const activeThreadId = session.thread.getId()!;
      const activeOwnerBefore = await session.thread.getOwner({ threadId: activeThreadId });
      expect(activeThreadId).not.toBe(targetThreadId);

      const res = await TRANSFER_AGENT_CONTROLLER_THREAD_OWNERSHIP_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-transfer-other',
        threadId: targetThreadId,
        requestContext: makeRequestContext(),
      } as any);

      expect(res).toEqual({ ok: true, ownerId: 'user-123' });
      expect(session.thread.getId()).toBe(activeThreadId);
      await expect(session.thread.getOwner({ threadId: targetThreadId })).resolves.toBe('user-123');
      await expect(session.thread.getOwner({ threadId: activeThreadId })).resolves.toBe(activeOwnerBefore);
      expect(activeOwnerBefore).not.toBe('user-123');
    });

    it('rejects ownership transfer without an authenticated user id', async () => {
      const session = await getRouteSession('user-transfer-anon');
      const spy = vi.spyOn(session.thread, 'transferOwnership');
      const requestContext = new RequestContext();
      requestContext.set(MASTRA_USER_KEY, { name: 'Missing id' });

      await expect(
        TRANSFER_AGENT_CONTROLLER_THREAD_OWNERSHIP_ROUTE.handler({
          mastra,
          controllerId: 'code',
          sessionId: 'user-transfer-anon',
          threadId: session.thread.getId(),
          requestContext,
        } as any),
      ).rejects.toMatchObject({ status: 401 });
      expect(spy).not.toHaveBeenCalled();
    });

    it('forwards requestContext to session.thread.switch when renaming another thread', async () => {
      const session = await getRouteSession('user-rc');
      const spy = vi.spyOn(session.thread, 'switch').mockResolvedValue(undefined);
      vi.spyOn(session.thread, 'rename').mockResolvedValue(undefined);
      const requestContext = makeRequestContext();

      await RENAME_AGENT_CONTROLLER_THREAD_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-rc',
        threadId: 'another-thread',
        title: 'Renamed',
        requestContext,
      } as any);

      expect(spy).toHaveBeenCalledWith({ threadId: 'another-thread', requestContext });
    });

    it('forwards requestContext to session.thread.create', async () => {
      const session = await getRouteSession('user-rc');
      const now = new Date();
      const spy = vi
        .spyOn(session.thread, 'create')
        .mockResolvedValue({ id: 't', resourceId: 'user-rc', title: 'New', createdAt: now, updatedAt: now } as any);
      const requestContext = makeRequestContext();

      await CREATE_AGENT_CONTROLLER_THREAD_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-rc',
        title: 'New',
        requestContext,
      } as any);

      expect(spy).toHaveBeenCalledWith({ title: 'New', requestContext });
    });

    it('forwards requestContext to session.sendNotificationSignal', async () => {
      const session = await getRouteSession('user-rc');
      const spy = vi.spyOn(session, 'sendNotificationSignal').mockResolvedValue({} as any);
      const requestContext = makeRequestContext();

      await SEND_AGENT_CONTROLLER_NOTIFICATION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-rc',
        source: 'test',
        kind: 'info',
        summary: 'hi',
        requestContext,
      } as any);

      expect(spy).toHaveBeenCalledWith(expect.objectContaining({ source: 'test' }), { requestContext });
    });

    it('forwards files to session.sendMessage', async () => {
      const session = await getRouteSession('user-rc');
      const spy = vi.spyOn(session, 'sendMessage').mockResolvedValue(undefined);
      const files = [{ data: 'aGVsbG8=', mediaType: 'image/png', filename: 'shot.png' }];

      await SEND_AGENT_CONTROLLER_MESSAGE_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-rc',
        message: 'see attached',
        files,
      } as any);

      expect(spy).toHaveBeenCalledWith({ content: 'see attached', files, requestContext: undefined });
    });

    it('rejects oversized file attachments in the body schema', () => {
      const schema = SEND_AGENT_CONTROLLER_MESSAGE_ROUTE.bodySchema!;

      const okFile = { data: 'aGVsbG8=', mediaType: 'image/png' };
      expect(schema.safeParse({ message: 'hi', files: [okFile] }).success).toBe(true);

      // Single file over the 14MB base64 cap (10MB binary).
      const oversized = { data: 'a'.repeat(14 * 1024 * 1024 + 1), mediaType: 'image/png' };
      expect(schema.safeParse({ message: 'hi', files: [oversized] }).success).toBe(false);

      // Individually valid files whose combined size exceeds the 28MB total cap.
      const large = { data: 'a'.repeat(10 * 1024 * 1024), mediaType: 'image/png' };
      expect(schema.safeParse({ message: 'hi', files: [large, large, large] }).success).toBe(false);
    });

    it('forwards requestContext to session.steer', async () => {
      const session = await getRouteSession('user-rc');
      const spy = vi.spyOn(session, 'steer').mockResolvedValue(undefined);
      const requestContext = makeRequestContext();

      await STEER_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-rc',
        message: 'change course',
        requestContext,
      } as any);

      expect(spy).toHaveBeenCalledWith({
        content: 'change course',
        files: undefined,
        requestContext,
        author: { id: 'user-123' },
      });
    });

    it('forwards files to session.steer', async () => {
      const session = await getRouteSession('user-rc');
      const spy = vi.spyOn(session, 'steer').mockResolvedValue(undefined);
      const files = [{ data: 'aGVsbG8=', mediaType: 'image/png', filename: 'shot.png' }];

      await STEER_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-rc',
        message: 'look at this instead',
        files,
      } as any);

      expect(spy).toHaveBeenCalledWith({ content: 'look at this instead', files, requestContext: undefined });
    });

    it('forwards requestContext to session.followUp', async () => {
      const session = await getRouteSession('user-rc');
      const spy = vi.spyOn(session, 'followUp').mockResolvedValue(undefined);
      const requestContext = makeRequestContext();

      await FOLLOW_UP_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-rc',
        message: 'and another thing',
        requestContext,
      } as any);

      expect(spy).toHaveBeenCalledWith({ content: 'and another thing', files: undefined, requestContext });
    });

    it('forwards files to session.followUp', async () => {
      const session = await getRouteSession('user-rc');
      const spy = vi.spyOn(session, 'followUp').mockResolvedValue(undefined);
      const files = [{ data: 'aGVsbG8=', mediaType: 'image/png', filename: 'shot.png' }];

      await FOLLOW_UP_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-rc',
        message: 'also this',
        files,
      } as any);

      expect(spy).toHaveBeenCalledWith({ content: 'also this', files, requestContext: undefined });
    });

    it.each([
      ['steer', STEER_AGENT_CONTROLLER_SESSION_ROUTE],
      ['follow-up', FOLLOW_UP_AGENT_CONTROLLER_SESSION_ROUTE],
    ])('applies the message attachment limits to the %s body schema', (_name, route) => {
      const schema = route.bodySchema!;

      expect(schema.safeParse({ message: 'hi' }).success).toBe(true);
      expect(schema.safeParse({ message: 'hi', files: [{ data: 'aGVsbG8=', mediaType: 'image/png' }] }).success).toBe(
        true,
      );

      const oversized = { data: 'a'.repeat(14 * 1024 * 1024 + 1), mediaType: 'image/png' };
      expect(schema.safeParse({ message: 'hi', files: [oversized] }).success).toBe(false);

      const large = { data: 'a'.repeat(10 * 1024 * 1024), mediaType: 'image/png' };
      expect(schema.safeParse({ message: 'hi', files: [large, large, large] }).success).toBe(false);
    });

    it('forwards requestContext to session.respondToToolApproval', async () => {
      const session = await getRouteSession('user-rc');
      vi.spyOn(session.approval, 'isArmed').mockReturnValue(true);
      const spy = vi.spyOn(session, 'respondToToolApproval').mockReturnValue({ accepted: true });
      const requestContext = makeRequestContext();

      await AGENT_CONTROLLER_TOOL_APPROVAL_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-rc',
        toolCallId: 'call-1',
        approved: true,
        requestContext,
      } as any);

      expect(spy).toHaveBeenCalledWith({ toolCallId: 'call-1', decision: 'approve', requestContext });
    });

    it('passes "always allow" through so the category is granted to the thread', async () => {
      const session = await getRouteSession('user-aa');
      vi.spyOn(session.approval, 'isArmed').mockReturnValue(true);
      const spy = vi.spyOn(session, 'respondToToolApproval').mockReturnValue({ accepted: true });

      await AGENT_CONTROLLER_TOOL_APPROVAL_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-aa',
        toolCallId: 'call-1',
        approved: true,
        alwaysAllowCategory: true,
      } as any);

      expect(spy).toHaveBeenCalledWith(expect.objectContaining({ decision: 'always_allow_category' }));
    });

    it('passes "always allow" to an approval restored from history', async () => {
      const session = await getRouteSession('user-ar');
      vi.spyOn(session, 'hasPersistedToolApproval').mockResolvedValue(true);
      const persisted = vi.spyOn(session, 'respondToPersistedToolApproval').mockResolvedValue(undefined);

      await AGENT_CONTROLLER_TOOL_APPROVAL_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-ar',
        toolCallId: 'restored-call',
        approved: true,
        alwaysAllowCategory: true,
      } as any);

      expect(persisted).toHaveBeenCalledWith(expect.objectContaining({ approved: true, alwaysAllowCategory: true }));
    });

    it('rejects "always allow" on a declined approval', () => {
      const result = AGENT_CONTROLLER_TOOL_APPROVAL_ROUTE.bodySchema!.safeParse({
        toolCallId: 'call-1',
        approved: false,
        alwaysAllowCategory: true,
      });
      expect(result.success).toBe(false);
      expect(result.error?.issues[0]?.path).toEqual(['alwaysAllowCategory']);
    });

    it('answers an approval with no parked gate through the stored suspended run', async () => {
      const session = await getRouteSession('user-rc');
      const gate = vi.spyOn(session, 'respondToToolApproval');
      vi.spyOn(session, 'hasPersistedToolApproval').mockResolvedValue(true);
      const persisted = vi.spyOn(session, 'respondToPersistedToolApproval').mockResolvedValue(undefined);
      const requestContext = makeRequestContext();

      await AGENT_CONTROLLER_TOOL_APPROVAL_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-rc',
        toolCallId: 'restored-call',
        approved: false,
        requestContext,
      } as any);

      expect(gate).not.toHaveBeenCalled();
      expect(persisted).toHaveBeenCalledWith({
        toolCallId: 'restored-call',
        approved: false,
        alwaysAllowCategory: undefined,
        requestContext,
      });
    });

    it('forwards requestContext to session.respondToToolSuspension', async () => {
      const session = await getRouteSession('user-rc');
      const address = {
        threadId: session.thread.requireId(),
        resourceId: session.identity.getResourceId(),
        runId: 'run-2',
        toolCallId: 'call-2',
      };
      const claim = vi.spyOn(session, 'claimToolSuspension').mockReturnValue({
        accepted: true,
        toolCallId: address.toolCallId,
        address,
        claimKey: `${address.threadId}\0${address.runId}\0${address.toolCallId}`,
      });
      const spy = vi.spyOn(session, 'respondToToolSuspension').mockResolvedValue(undefined);
      const requestContext = makeRequestContext();

      await AGENT_CONTROLLER_TOOL_SUSPENSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-rc',
        toolCallId: 'call-2',
        runId: 'run-2',
        resumeData: 'Yes',
        requestContext,
      } as any);

      expect(claim).toHaveBeenCalledWith('call-2', 'run-2');
      expect(spy).toHaveBeenCalledWith({ address, resumeData: 'Yes', requestContext });
    });

    it('acks a tool suspension without waiting for the resumed run to finish', async () => {
      const session = await getRouteSession('user-suspension-ack');
      const address = {
        threadId: session.thread.requireId(),
        resourceId: session.identity.getResourceId(),
        runId: 'run-3',
        toolCallId: 'call-3',
      };
      vi.spyOn(session, 'claimToolSuspension').mockReturnValue({
        accepted: true,
        toolCallId: address.toolCallId,
        address,
        claimKey: `${address.threadId}\0${address.runId}\0${address.toolCallId}`,
      });
      vi.spyOn(session, 'respondToToolSuspension').mockReturnValue(new Promise<void>(() => {}));

      const result = await Promise.race([
        AGENT_CONTROLLER_TOOL_SUSPENSION_ROUTE.handler({
          mastra,
          controllerId: 'code',
          sessionId: 'user-suspension-ack',
          toolCallId: 'call-3',
          resumeData: 'Yes',
        } as any),
        new Promise<'timeout'>(resolve => setTimeout(() => resolve('timeout'), 50)),
      ]);

      expect(result).toEqual({ ok: true });
    });
  });

  // mastra-ai/mastra#24779: the ack must reflect whether a pending target claimed the command.
  describe('approval and suspension acks', () => {
    async function getRouteSession(resourceId: string) {
      const controller = mastra.getAgentController('code')!;
      await controller.init();
      return controller.createSession({ resourceId, id: resourceId, ownerId: controller.id });
    }

    const approve = (sessionId: string, toolCallId?: string) =>
      AGENT_CONTROLLER_TOOL_APPROVAL_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId,
        toolCallId,
        approved: true,
      } as any);

    it('accepts the armed call once, then rejects a duplicate decision', async () => {
      const session = await getRouteSession('user-ack-dup');
      const decision = session.approval.arm({ toolName: 'write_file', toolCallId: 'current' });

      expect(await approve('user-ack-dup', 'current')).toEqual({ ok: true });
      await expect(decision).resolves.toMatchObject({ decision: 'approve' });
      vi.spyOn(session, 'hasPersistedToolApproval').mockResolvedValue(false);
      expect(await approve('user-ack-dup', 'current')).toEqual({ ok: false, reason: 'not_pending' });
    });

    it('rejects a stale tool call id and leaves the armed gate in place', async () => {
      const session = await getRouteSession('user-ack-stale');
      session.approval.arm({ toolName: 'write_file', toolCallId: 'current' });
      const persisted = vi.spyOn(session, 'respondToPersistedToolApproval');
      vi.spyOn(session, 'hasPersistedToolApproval').mockResolvedValue(false);

      expect(await approve('user-ack-stale', 'stale')).toEqual({ ok: false, reason: 'stale_tool_call' });
      expect(persisted).not.toHaveBeenCalled();
      expect(session.approval.isArmed({ toolCallId: 'current' })).toBe(true);
    });

    it('rejects an approval without a tool call id when nothing is armed', async () => {
      await getRouteSession('user-ack-none');
      expect(await approve('user-ack-none')).toEqual({ ok: false, reason: 'not_pending' });
    });

    it('rejects a suspension answer when no question is pending', async () => {
      const session = await getRouteSession('user-ack-suspend');
      const spy = vi.spyOn(session, 'respondToToolSuspension');

      const res = await AGENT_CONTROLLER_TOOL_SUSPENSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-ack-suspend',
        toolCallId: 'missing',
        resumeData: 'Yes',
      } as any);

      expect(res).toEqual({ ok: false, reason: 'no_pending_suspension' });
      expect(spy).not.toHaveBeenCalled();
    });

    it('acks only one of two concurrent answers to the same suspension', async () => {
      const session = await getRouteSession('user-ack-race');
      session.suspensions.register({
        threadId: session.thread.requireId(),
        resourceId: session.identity.getResourceId(),
        runId: 'run-1',
        toolCallId: 'q-1',
        toolName: 'ask_user',
      });
      let finish!: () => void;
      const spy = vi
        .spyOn(session, 'respondToToolSuspension')
        .mockReturnValue(new Promise<void>(resolve => (finish = resolve)));
      const answer = () =>
        AGENT_CONTROLLER_TOOL_SUSPENSION_ROUTE.handler({
          mastra,
          controllerId: 'code',
          sessionId: 'user-ack-race',
          toolCallId: 'q-1',
          resumeData: 'Yes',
        } as any);

      const results = await Promise.all([answer(), answer()]);
      expect(results).toEqual([{ ok: true }, { ok: false, reason: 'not_pending' }]);
      expect(spy).toHaveBeenCalledTimes(1);

      finish();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(session.claimToolSuspension('q-1')).toMatchObject({ accepted: true });
    });

    it('acks only one of two concurrent answers to the same persisted approval', async () => {
      const session = await getRouteSession('user-ack-persisted-race');
      vi.spyOn(session, 'hasPersistedToolApproval').mockResolvedValue(true);
      const persisted = vi
        .spyOn(session, 'respondToPersistedToolApproval')
        .mockReturnValue(new Promise<void>(() => {}));

      const results = await Promise.all([
        approve('user-ack-persisted-race', 'restored'),
        approve('user-ack-persisted-race', 'restored'),
      ]);
      expect(results).toEqual([{ ok: true }, { ok: false, reason: 'not_pending' }]);
      expect(persisted).toHaveBeenCalledTimes(1);
    });
  });

  describe('STREAM_AGENT_CONTROLLER_SESSION_ROUTE', () => {
    it('parses displayState=false as false rather than a truthy string', () => {
      expect(STREAM_AGENT_CONTROLLER_SESSION_ROUTE.queryParamSchema.parse({ displayState: 'false' }).displayState).toBe(
        false,
      );
      expect(STREAM_AGENT_CONTROLLER_SESSION_ROUTE.queryParamSchema.parse({ displayState: 'true' }).displayState).toBe(
        true,
      );
    });

    it.each([undefined, 'false', 'true'])(
      'streams run status only on opt-in (withRunStatus=%s)',
      async withRunStatus => {
        const controller = mastra.getAgentController('code')!;
        await controller.init();
        const sessionId = `status-${withRunStatus}`;
        const session = await controller.createSession({ id: sessionId, resourceId: sessionId, ownerId: 'code' });
        const query = STREAM_AGENT_CONTROLLER_SESSION_ROUTE.queryParamSchema.parse({
          displayState: 'false',
          withRunStatus,
        });
        const stream = (await STREAM_AGENT_CONTROLLER_SESSION_ROUTE.handler({
          mastra,
          controllerId: 'code',
          sessionId,
          ...query,
          abortSignal: new AbortController().signal,
        } as any)) as ReadableStream<unknown>;
        const reader = stream.getReader();
        const status = { type: 'run_status', runId: 'order-1', status: 'success' } as const;
        session.emit(status);
        session.emit({ type: 'agent_start' });
        const first = await reader.read();
        await reader.cancel();
        expect(first.value).toEqual(withRunStatus === 'true' ? status : { type: 'agent_start' });
      },
    );

    it('streams failed run status without private provider metadata', async () => {
      const controller = mastra.getAgentController('code')!;
      await controller.init();
      const sessionId = 'failed-status';
      const session = await controller.createSession({ id: sessionId, resourceId: sessionId, ownerId: 'code' });
      const stream = (await STREAM_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId,
        displayState: false,
        withRunStatus: true,
        abortSignal: new AbortController().signal,
      } as any)) as ReadableStream<unknown>;
      const reader = stream.getReader();
      const status = { type: 'run_status', runId: 'order-1', status: 'failed' } as const;
      const identity = { name: 'AI_APICallError', message: 'Bad Request', statusCode: 400 };
      const error = {
        ...identity,
        requestBodyValues: { messages: ['private prompt'] },
        responseHeaders: { 'x-request-id': 'req_123', 'set-cookie': 'private cookie' },
        stack: 'internal stack',
        cause: { message: 'internal cause' },
      };
      session.emit({ ...status, failure: { type: 'error', runId: status.runId, payload: { error } } });
      const { value } = await reader.read();
      await reader.cancel();
      expect(JSON.parse(JSON.stringify(value))).toEqual({
        ...status,
        failure: { type: 'error', runId: status.runId, payload: { error: { ...identity, requestId: 'req_123' } } },
      });
    });

    it('omits display state snapshots when displayState=false but preserves other events', async () => {
      const controller = mastra.getAgentController('code')!;
      await controller.init();
      const session = await controller.createSession({
        resourceId: 'user-no-snapshots',
        id: 'user-no-snapshots',
        ownerId: 'code',
      });
      const stream = (await STREAM_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-no-snapshots',
        displayState: false,
        abortSignal: new AbortController().signal,
      } as any)) as ReadableStream<unknown>;
      const reader = stream.getReader();

      session.emit({ type: 'agent_start' } as any);
      session.emit({ type: 'agent_end' } as any);
      const first = await reader.read();
      const second = await reader.read();
      await reader.cancel();

      expect([first.value, second.value]).toEqual([{ type: 'agent_start' }, { type: 'agent_end' }]);
    });

    it('opens a displayState=false stream on the message in flight, then streams its deltas', async () => {
      const controller = mastra.getAgentController('code')!;
      await controller.init();
      const session = await controller.createSession({
        resourceId: 'user-late-no-snapshots',
        id: 'user-late-no-snapshots',
        ownerId: 'code',
      });
      const message = {
        id: 'assistant-in-flight',
        role: 'assistant',
        createdAt: new Date('2026-01-02T03:04:05.000Z'),
        content: { format: 2, parts: [{ type: 'text', text: '' }] },
      } as any;
      session.emit({ type: 'agent_start' });
      session.emit({ type: 'message_start', message });
      session.emit({ type: 'message_update', id: message.id, event: { type: 'text-delta', delta: 'so far' } });

      const stream = (await STREAM_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-late-no-snapshots',
        displayState: false,
        abortSignal: new AbortController().signal,
      } as any)) as ReadableStream<unknown>;
      const reader = stream.getReader();
      session.emit({ type: 'message_update', id: message.id, event: { type: 'text-delta', delta: ' and on' } });
      const frames: any[] = [];
      while (frames.length < 2) {
        const { value } = await reader.read();
        if (value && typeof value === 'object') frames.push(value);
      }
      await reader.cancel();

      expect(frames).toEqual([
        {
          type: 'message_start',
          message: expect.objectContaining({
            id: 'assistant-in-flight',
            content: expect.objectContaining({ parts: [{ type: 'text', text: 'so far' }] }),
          }),
        },
        { type: 'message_update', id: 'assistant-in-flight', event: { type: 'text-delta', delta: ' and on' } },
      ]);
    });

    // The adapter can hand the route a signal that aborted while earlier middleware ran. Without checking
    // `aborted` up front the session subscription and its 25 s heartbeat stay alive until something cancels the
    // stream, which a client that already left never does. (#28480)
    it('ends the stream when the client left before the stream started', async () => {
      const controller = mastra.getAgentController('code')!;
      await controller.init();
      const session = await controller.createSession({
        resourceId: 'user-gone-early',
        id: 'user-gone-early',
        ownerId: 'code',
      });
      const client = new AbortController();
      client.abort();
      const stream = (await STREAM_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-gone-early',
        abortSignal: client.signal,
      } as any)) as ReadableStream<unknown>;
      const reader = stream.getReader();

      const frames: unknown[] = [];
      for (let next = await reader.read(); !next.done; next = await reader.read()) frames.push(next.value);

      // Frames still waiting for a client that is gone are discarded with it.
      expect(frames).toEqual([]);
    });

    it('still sends live display state changes by default', async () => {
      const controller = mastra.getAgentController('code')!;
      await controller.init();
      const session = await controller.createSession({
        resourceId: 'user-snapshots',
        id: 'user-snapshots',
        ownerId: 'code',
      });
      const stream = (await STREAM_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-snapshots',
        abortSignal: new AbortController().signal,
      } as any)) as ReadableStream<unknown>;
      const reader = stream.getReader();
      const initial = await reader.read();
      session.emit({ type: 'agent_start' } as any);
      const event = await reader.read();
      const snapshot = await reader.read();
      await reader.cancel();

      expect((initial.value as any).type).toBe('display_state_changed');
      expect(event.value).toEqual({ type: 'agent_start' });
      expect((snapshot.value as any).type).toBe('display_state_changed');
    });

    it('delivers session events to the SSE stream', async () => {
      const controller = mastra.getAgentController('code')!;
      await controller.init();
      const session = await controller.createSession({ resourceId: 'user-1', id: 'user-1', ownerId: 'code' });
      const stream = (await STREAM_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-1',
        abortSignal: new AbortController().signal,
      } as any)) as ReadableStream<unknown>;

      const reader = stream.getReader();

      // Emit an event on the session the route subscribed to.
      // Any emit fans out a synthetic display_state_changed to subscribers.
      session.emit({ type: 'agent_start' } as any);

      // The route enqueues raw event objects (the server adapter is responsible
      // for SSE framing). Read past any `:`-prefixed heartbeat comments and
      // workspace lifecycle events until we see our event object.
      let received: any;
      for (let i = 0; i < 10 && received === undefined; i++) {
        const { value } = await reader.read();
        if (value && typeof value === 'object' && (value as any).type === 'agent_start') received = value;
      }
      await reader.cancel();

      expect(received).toBeDefined();
      expect(received.type).toBe('agent_start');
    });

    it('sends the current display state, including the message in flight, as the first event', async () => {
      const controller = mastra.getAgentController('code')!;
      await controller.init();
      const session = await controller.createSession({
        resourceId: 'user-late',
        id: 'user-late',
        ownerId: 'code',
      });
      const message = {
        id: 'assistant-in-flight',
        role: 'assistant',
        createdAt: new Date('2026-01-02T03:04:05.000Z'),
        content: { format: 2, parts: [{ type: 'text', text: '' }] },
      } as any;
      session.emit({ type: 'message_start', message });
      session.emit({ type: 'message_update', id: message.id, event: { type: 'text-delta', delta: 'step two' } });
      // Buffered workspace events are replayed on subscribe; the snapshot must still come first.
      session.emit({ type: 'workspace_status_changed', status: 'ready' } as any);

      const stream = (await STREAM_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-late',
        abortSignal: new AbortController().signal,
      } as any)) as ReadableStream<unknown>;
      const reader = stream.getReader();
      let first: any;
      for (let i = 0; i < 10 && first === undefined; i++) {
        const { value } = await reader.read();
        if (value && typeof value === 'object') first = value;
      }
      await reader.cancel();

      expect(first.type).toBe('display_state_changed');
      expect(first.displayState.currentMessage).toMatchObject({
        id: 'assistant-in-flight',
        content: { parts: [{ type: 'text', text: 'step two' }] },
      });
    });

    it('preserves compact message lifecycle payloads across the SSE boundary', async () => {
      const controller = mastra.getAgentController('code')!;
      await controller.init();
      const session = await controller.createSession({
        resourceId: 'user-live-message',
        id: 'user-live-message',
        ownerId: 'code',
      });
      const stream = (await STREAM_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-live-message',
        abortSignal: new AbortController().signal,
      } as any)) as ReadableStream<unknown>;

      const reader = stream.getReader();
      const message = {
        id: 'assistant-live-1',
        role: 'assistant',
        createdAt: new Date('2026-01-02T03:04:05.000Z'),
        content: { format: 2, parts: [{ type: 'text', text: '' }] },
      } as any;

      session.emit({ type: 'message_start', message });
      session.emit({ type: 'message_update', id: message.id, event: { type: 'text-delta', delta: 'later' } });
      session.emit({ type: 'message_end', id: message.id });

      const received: any[] = [];
      for (let i = 0; i < 20 && received.length < 3; i++) {
        const { value } = await reader.read();
        if (
          value &&
          typeof value === 'object' &&
          ['message_start', 'message_update', 'message_end'].includes((value as any).type)
        ) {
          received.push(value);
        }
      }
      await reader.cancel();

      expect(received).toEqual([
        { type: 'message_start', message },
        { type: 'message_update', id: message.id, event: { type: 'text-delta', delta: 'later' } },
        { type: 'message_end', id: message.id },
      ]);
    });

    it('flattens Error instances on error events so the message survives JSON serialization', async () => {
      const controller = mastra.getAgentController('code')!;
      await controller.init();
      const session = await controller.createSession({ resourceId: 'user-err', id: 'user-err', ownerId: 'code' });
      const stream = (await STREAM_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-err',
        abortSignal: new AbortController().signal,
      } as any)) as ReadableStream<unknown>;

      const reader = stream.getReader();
      session.emit({ type: 'error', error: new Error('model quota exhausted'), errorType: 'provider' } as any);

      let received: any;
      for (let i = 0; i < 10 && received === undefined; i++) {
        const { value } = await reader.read();
        if (value && typeof value === 'object' && (value as any).type === 'error') received = value;
      }
      await reader.cancel();

      expect(received).toBeDefined();
      // Error's message/name are non-enumerable; the wire event must carry them
      // as plain properties so JSON.stringify doesn't send `"error": {}`.
      expect(received.error).toEqual({ name: 'Error', message: 'model quota exhausted' });
      expect(JSON.parse(JSON.stringify(received)).error.message).toBe('model quota exhausted');
      expect(received.errorType).toBe('provider');
    });

    it('carries the same provider details, requested model, codes and reason a saved error keeps', async () => {
      const controller = mastra.getAgentController('code')!;
      await controller.init();
      const session = await controller.createSession({
        resourceId: 'user-err-facts',
        id: 'user-err-facts',
        ownerId: 'code',
      });
      const stream = (await STREAM_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-err-facts',
        abortSignal: new AbortController().signal,
      } as any)) as ReadableStream<unknown>;

      const reader = stream.getReader();
      const responseBody = '{"error":{"type":"permission_error","message":"Your API key does not have permission."}}';
      const providerError = Object.assign(new Error('Bad Request'), {
        name: 'AI_APICallError',
        statusCode: 403,
        responseBody,
        responseHeaders: { 'x-request-id': 'req_123' },
        requestBodyValues: { model: 'claude-opus-4-5', messages: [{ role: 'user', content: 'secret prompt' }] },
      });
      session.emit({ type: 'error', error: providerError, errorType: 'provider' } as any);

      let received: any;
      for (let i = 0; i < 10 && received === undefined; i++) {
        const { value } = await reader.read();
        if (value && typeof value === 'object' && (value as any).type === 'error') received = value;
      }
      await reader.cancel();

      expect(JSON.parse(JSON.stringify(received)).error).toEqual({
        name: 'AI_APICallError',
        message: 'Bad Request',
        statusCode: 403,
        responseBody,
        requestId: 'req_123',
        modelId: 'claude-opus-4-5',
        codes: ['permission_error'],
        reason: 'Your API key does not have permission.',
      });
    });

    it('keeps the stream open when a provider detail of an error cannot be read', async () => {
      const controller = mastra.getAgentController('code')!;
      await controller.init();
      const session = await controller.createSession({
        resourceId: 'user-err-unreadable',
        id: 'user-err-unreadable',
        ownerId: 'code',
      });
      const stream = (await STREAM_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-err-unreadable',
        abortSignal: new AbortController().signal,
      } as any)) as ReadableStream<unknown>;

      const reader = stream.getReader();
      const unreadable = Object.defineProperty(new Error('Bad Request'), 'responseHeaders', {
        get() {
          throw new TypeError('Body has already been consumed.');
        },
      });
      session.emit({ type: 'error', error: unreadable, errorType: 'provider' } as any);
      session.emit({ type: 'agent_end', reason: 'error' } as any);

      const delivered: any[] = [];
      while (delivered.at(-1)?.type !== 'agent_end') {
        const { value } = await reader.read();
        const type = (value as any)?.type;
        if (type === 'error' || type === 'agent_end') delivered.push(value);
      }
      await reader.cancel();

      expect(JSON.parse(JSON.stringify(delivered))).toEqual([
        { type: 'error', error: { name: 'Error', message: 'Bad Request' }, errorType: 'provider' },
        { type: 'agent_end', reason: 'error' },
      ]);
    });

    it('flattens Error instances on every event that carries one, not just on `error`', async () => {
      const controller = mastra.getAgentController('code')!;
      await controller.init();
      const session = await controller.createSession({ resourceId: 'user-ws-err', id: 'user-ws-err', ownerId: 'code' });
      const stream = (await STREAM_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-ws-err',
        abortSignal: new AbortController().signal,
      } as any)) as ReadableStream<unknown>;

      const reader = stream.getReader();
      session.emit({ type: 'workspace_error', error: new Error('clone failed: permission denied') });
      session.emit({ type: 'workspace_status_changed', status: 'error', error: new Error('sandbox unreachable') });

      // The workspace emits its own status changes on the same stream, so match
      // on the error-carrying ones rather than on the first of each type.
      const received = new Map<string, unknown>();
      for (let i = 0; i < 20 && received.size < 2; i++) {
        const { value } = await reader.read();
        if (!value || typeof value !== 'object' || !('type' in value) || !('error' in value) || !value.error) continue;
        const { type } = value;
        if (type === 'workspace_error' || type === 'workspace_status_changed') received.set(type, value);
      }
      await reader.cancel();

      const wired = (type: string) => JSON.parse(JSON.stringify(received.get(type))).error;
      expect(wired('workspace_error')).toEqual({ name: 'Error', message: 'clone failed: permission denied' });
      expect(wired('workspace_status_changed')).toEqual({ name: 'Error', message: 'sandbox unreachable' });
    });

    it('converts display-state Maps to plain objects so tool state survives JSON serialization', async () => {
      const controller = mastra.getAgentController('code')!;
      await controller.init();
      const session = await controller.createSession({ resourceId: 'user-ds', id: 'user-ds', ownerId: 'code' });
      const stream = (await STREAM_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-ds',
        abortSignal: new AbortController().signal,
      } as any)) as ReadableStream<unknown>;

      const reader = stream.getReader();
      session.emit({ type: 'tool_start', toolCallId: 'call-1', toolName: 'read', args: { path: 'a.ts' } });
      session.emit({
        type: 'tool_approval_required',
        toolCallId: 'call-2',
        toolName: 'edit_file',
        args: { path: 'b.ts' },
      });

      type WireDisplay = {
        displayState: {
          activeTools: Record<string, unknown>;
          pendingApprovals: Record<string, unknown>;
        };
      };
      let received: WireDisplay | undefined;
      for (let i = 0; i < 20 && received === undefined; i++) {
        const { value } = await reader.read();
        if (
          value &&
          typeof value === 'object' &&
          'type' in value &&
          value.type === 'display_state_changed' &&
          typeof (value as WireDisplay).displayState.pendingApprovals?.['call-2'] === 'object'
        ) {
          received = value as WireDisplay;
        }
      }
      await reader.cancel();

      expect(received).toBeDefined();
      const wire = JSON.parse(JSON.stringify(received)) as WireDisplay;
      expect(wire.displayState.activeTools['call-1']).toMatchObject({ name: 'read', status: 'running' });
      expect(wire.displayState.pendingApprovals['call-2']).toMatchObject({
        toolName: 'edit_file',
        args: { path: 'b.ts' },
      });
    });

    describe('display-state frames on the wire', () => {
      async function openStream(sessionId: string) {
        const stream = (await STREAM_AGENT_CONTROLLER_SESSION_ROUTE.handler({
          mastra,
          controllerId: 'code',
          sessionId,
          abortSignal: new AbortController().signal,
        } as any)) as ReadableStream<unknown>;
        return stream.getReader();
      }

      /**
       * Drain a stream the way a server adapter writes it (redact, serialize, then
       * parsed back as a client sees it), through the snapshot that follows `agent_end`.
       */
      async function readWire(reader: ReadableStreamDefaultReader<unknown>): Promise<any[]> {
        const frames: any[] = [];
        let ended = false;
        for (let next = await reader.read(); !next.done; next = await reader.read()) {
          if (typeof next.value === 'string') continue;
          const serialized = serializeStreamChunk(redactStreamChunk(next.value as any));
          if (!serialized.ok) throw serialized.error;
          const frame = JSON.parse(serialized.json);
          frames.push(frame);
          if (ended && frame.type === 'display_state_changed') break;
          if (frame.type === 'agent_end') ended = true;
        }
        await reader.cancel();
        return frames;
      }

      /** The display state a client renders right after the `nth` frame of `type`. */
      function displayAfter(frames: any[], type: string, nth = 0) {
        let seen = -1;
        for (let i = 0; i < frames.length; i++) {
          if (frames[i].type === type && ++seen === nth) {
            return frames.slice(i + 1).find(frame => frame.type === 'display_state_changed')!.displayState;
          }
        }
        throw new Error(`no ${type} frame #${nth}`);
      }

      // A client that reads slower than the session emits has frames queued in
      // its stream. The reducer keeps updating the live display state in place
      // (tool status and results, input buffers, file operations), so a queued
      // frame must carry the state from when it was emitted, not a later one.
      it('a slow client still sees each step of a turn, not the state from after later steps', async () => {
        const controller = mastra.getAgentController('code')!;
        await controller.init();
        const session = await controller.createSession({ resourceId: 'user-slow', id: 'user-slow', ownerId: 'code' });
        const reader = await openStream('user-slow');

        session.emit({ type: 'agent_start' });
        session.emit({ type: 'tool_start', toolCallId: 'call-1', toolName: 'write_file', args: { path: 'a.ts' } });
        session.emit({
          type: 'message_start',
          message: {
            id: 'assistant-slow',
            role: 'assistant',
            createdAt: new Date('2026-01-02T03:04:05.000Z'),
            content: {
              format: 2,
              parts: [
                { type: 'text', text: '' },
                {
                  type: 'tool-invocation',
                  toolInvocation: {
                    state: 'call',
                    toolCallId: 'call-1',
                    toolName: 'write_file',
                    args: { path: 'a.ts' },
                  },
                },
              ],
            },
          } as any,
        });
        session.emit({ type: 'tool_end', toolCallId: 'call-1', result: { written: true }, isError: false });
        session.emit({ type: 'tool_input_start', toolCallId: 'call-2', toolName: 'write_file' });
        session.emit({ type: 'tool_input_delta', toolCallId: 'call-2', argsTextDelta: '{"path":' });
        session.emit({ type: 'tool_input_end', toolCallId: 'call-2' });
        session.emit({ type: 'tool_start', toolCallId: 'call-2', toolName: 'write_file', args: { path: 'a.ts' } });
        session.emit({ type: 'tool_end', toolCallId: 'call-2', result: { written: true }, isError: false });
        session.emit({ type: 'agent_end', reason: 'complete' });

        const frames = await readWire(reader);

        expect(displayAfter(frames, 'tool_start').activeTools['call-1']).toEqual({
          name: 'write_file',
          args: { path: 'a.ts' },
          status: 'running',
        });
        expect(displayAfter(frames, 'message_start').currentMessage).toEqual({
          id: 'assistant-slow',
          role: 'assistant',
          createdAt: '2026-01-02T03:04:05.000Z',
          content: {
            format: 2,
            parts: [
              { type: 'text', text: '' },
              {
                type: 'tool-invocation',
                toolInvocation: { state: 'call', toolCallId: 'call-1', toolName: 'write_file', args: { path: 'a.ts' } },
              },
            ],
          },
        });
        const afterFirstWrite = displayAfter(frames, 'tool_end');
        expect(afterFirstWrite.activeTools['call-1']).toMatchObject({ status: 'completed', result: { written: true } });
        expect(afterFirstWrite.modifiedFiles['a.ts'].operations).toEqual(['write_file']);
        expect(displayAfter(frames, 'tool_input_start').toolInputBuffers['call-2']).toEqual({
          text: '',
          toolName: 'write_file',
        });
        expect(displayAfter(frames, 'tool_input_delta').toolInputBuffers['call-2'].text).toBe('{"path":');
        expect(displayAfter(frames, 'tool_end', 1).modifiedFiles['a.ts'].operations).toEqual([
          'write_file',
          'write_file',
        ]);
        expect(displayAfter(frames, 'agent_end').isRunning).toBe(false);
      });

      it('every client of a session gets the same frames, and only that session state', async () => {
        const controller = mastra.getAgentController('code')!;
        await controller.init();
        const sessionA = await controller.createSession({
          resourceId: 'user-fan-a',
          id: 'user-fan-a',
          ownerId: 'code',
        });
        const sessionB = await controller.createSession({
          resourceId: 'user-fan-b',
          id: 'user-fan-b',
          ownerId: 'code',
        });
        const readersA = [await openStream('user-fan-a'), await openStream('user-fan-a')];
        const readerB = await openStream('user-fan-b');

        for (const [session, tool] of [
          [sessionA, 'read_file'],
          [sessionB, 'grep'],
        ] as const) {
          session.emit({ type: 'agent_start' });
          session.emit({ type: 'tool_start', toolCallId: 'call-1', toolName: tool, args: { query: tool } });
          session.emit({ type: 'tool_end', toolCallId: 'call-1', result: `${tool} output`, isError: false });
          session.emit({ type: 'agent_end', reason: 'complete' });
        }

        const [framesA1, framesA2, framesB] = await Promise.all([...readersA, readerB].map(readWire));

        expect(framesA2).toEqual(framesA1);
        expect(displayAfter(framesA1, 'tool_end').activeTools['call-1']).toMatchObject({
          name: 'read_file',
          result: 'read_file output',
        });
        expect(displayAfter(framesB, 'tool_end').activeTools['call-1']).toMatchObject({
          name: 'grep',
          result: 'grep output',
        });
      });

      // Tool results are often parsed JSON from files or web pages, which can
      // carry an own `__proto__` key; the client must still receive it.
      it('a tool result with a __proto__ key reaches the client unchanged', async () => {
        const controller = mastra.getAgentController('code')!;
        await controller.init();
        const session = await controller.createSession({ resourceId: 'user-proto', id: 'user-proto', ownerId: 'code' });
        const reader = await openStream('user-proto');

        const resultJson = '{"before":1,"__proto__":{"injected":true},"after":2}';
        session.emit({ type: 'agent_start' });
        session.emit({ type: 'tool_start', toolCallId: 'call-1', toolName: 'read_json', args: { path: 'a.json' } });
        session.emit({ type: 'tool_end', toolCallId: 'call-1', result: JSON.parse(resultJson), isError: false });
        session.emit({ type: 'agent_end', reason: 'complete' });

        const frames = await readWire(reader);
        const toolEnd = frames.findIndex(frame => frame.type === 'tool_end');
        const snapshot = frames.slice(toolEnd + 1).find(frame => frame.type === 'display_state_changed')!;
        const wire = serializeStreamChunk(snapshot);
        expect(wire.ok && wire.json).toContain(`"result":${resultJson}`);
      });

      // `JSON.stringify` unwraps boxed numbers, strings and booleans, so the
      // display snapshot must agree with the `tool_end` event before it.
      it('a tool result holding boxed primitives reads the same in the event and the display state', async () => {
        const controller = mastra.getAgentController('code')!;
        await controller.init();
        const session = await controller.createSession({ resourceId: 'user-boxed', id: 'user-boxed', ownerId: 'code' });
        const reader = await openStream('user-boxed');

        const result = { count: new Number(7), label: new String('seven'), done: new Boolean(false) };
        session.emit({ type: 'agent_start' });
        session.emit({ type: 'tool_start', toolCallId: 'call-1', toolName: 'count', args: {} });
        session.emit({ type: 'tool_end', toolCallId: 'call-1', result, isError: false });
        session.emit({ type: 'agent_end', reason: 'complete' });

        const frames = await readWire(reader);
        const toolEnd = frames.find(frame => frame.type === 'tool_end')!;
        expect(toolEnd.result).toEqual({ count: 7, label: 'seven', done: false });
        expect(displayAfter(frames, 'tool_end').activeTools['call-1'].result).toEqual(toolEnd.result);
      });

      it('re-emitting a held display_state_changed event sends the state as it is now', async () => {
        const controller = mastra.getAgentController('code')!;
        await controller.init();
        const session = await controller.createSession({ resourceId: 'user-held', id: 'user-held', ownerId: 'code' });
        // Both clients keep up, so every snapshot reaches them.
        const wires = Promise.all([await openStream('user-held'), await openStream('user-held')].map(readWire));

        session.emit({ type: 'tool_start', toolCallId: 'call-1', toolName: 'write_file', args: { path: 'a.ts' } });
        session.emit({ type: 'tool_end', toolCallId: 'call-1', result: 'ok', isError: false });
        const held = { type: 'display_state_changed', displayState: session.displayState.get() } as const;
        session.emit(held);
        await new Promise(resolve => setTimeout(resolve, 0));
        session.displayState.clearModifiedFiles();
        session.emit(held);
        session.emit({ type: 'agent_end', reason: 'complete' });

        for (const frames of await wires) {
          const snapshots = frames.filter(frame => frame.type === 'display_state_changed');
          // Seed, tool_start, tool_end, the held event twice, agent_end.
          expect(snapshots.map(frame => Object.keys(frame.displayState.modifiedFiles))).toEqual([
            [],
            [],
            ['a.ts'],
            ['a.ts'],
            [],
            [],
          ]);
        }
      });
    });

    // A tab whose client reads slower than the session emits (a laptop asleep,
    // a bad network, a dead connection not yet detected, or a server too busy to
    // write) used to hold every frame in memory, each snapshot a full copy of the
    // display state. Frames now wait in a backlog the route bounds.
    describe('a client that reads slower than the session emits', () => {
      // Real runs emit over many event-loop turns, not in one synchronous loop.
      const nextTurn = () => new Promise(resolve => setImmediate(resolve));
      const wire = (frame: unknown) => {
        const serialized = serializeStreamChunk(redactStreamChunk(frame as any));
        if (!serialized.ok) throw serialized.error;
        return serialized.json;
      };

      async function openSession(id: string) {
        const controller = mastra.getAgentController('code')!;
        await controller.init();
        const session = await controller.createSession({ resourceId: id, id, ownerId: 'code' });
        const open = async () => {
          const stream = (await STREAM_AGENT_CONTROLLER_SESSION_ROUTE.handler({
            mastra,
            controllerId: 'code',
            sessionId: id,
            abortSignal: new AbortController().signal,
          } as any)) as ReadableStream<unknown>;
          return stream.getReader();
        };
        return { session, open };
      }

      function recordMetrics() {
        const emitted: { name: string; value: number; labels?: Record<string, string> }[] = [];
        vi.spyOn(mastra, 'metrics', 'get').mockReturnValue({
          emit: (name: string, value: number, labels?: Record<string, string>) => emitted.push({ name, value, labels }),
        } as any);
        return emitted;
      }

      it('a tab that stops reading holds one snapshot, not one per update, and still gets every event in order', async () => {
        const { session, open } = await openSession('user-stalled');
        const metrics = recordMetrics();
        const reader = await open();
        let snapshotsSent = 1; // the seed
        session.subscribe(event => {
          if (event.type === 'display_state_changed') snapshotsSent++;
        });

        const emitted: string[] = [];
        for (let i = 0; i < 500; i++) {
          session.emit({
            type: 'tool_start',
            toolCallId: `call-${i}`,
            toolName: 'read_file',
            args: { path: `${i}.ts` },
          });
          session.emit({ type: 'tool_end', toolCallId: `call-${i}`, result: `contents of ${i}.ts`, isError: false });
          emitted.push(`tool_start:call-${i}`, `tool_end:call-${i}`);
          await nextTurn();
        }

        // The tab wakes up and reads everything it was sent.
        const frames: any[] = [];
        let last: any;
        do {
          const { done, value } = await reader.read();
          expect(done).toBe(false);
          last = value;
          if (typeof last !== 'string') frames.push(last);
        } while (
          !(
            last?.type === 'display_state_changed' &&
            frames.some(f => f.type === 'tool_end' && f.toolCallId === 'call-499')
          )
        );
        await reader.cancel();

        const snapshots = frames.filter(frame => frame.type === 'display_state_changed');
        // Only the snapshots of the last turn were still waiting, not one per update.
        expect(snapshots.length).toBeLessThanOrEqual(2);
        expect(
          frames.filter(frame => frame.type.startsWith('tool_')).map(frame => `${frame.type}:${frame.toolCallId}`),
        ).toEqual(emitted);
        // The last snapshot is the state now, as a tab connecting now is seeded with it.
        const fresh = await open();
        const seed = (await fresh.read()).value;
        await fresh.cancel();
        expect(wire(frames.at(-1))).toBe(wire(seed));
        expect(metrics).toContainEqual({
          name: 'mastra_agent_controller_sse_snapshots_dropped_total',
          value: snapshotsSent - snapshots.length,
          labels: { controllerId: 'code' },
        });
      });

      it('a tab that keeps up gets every frame the session sent, byte for byte', async () => {
        const { session, open } = await openSession('user-keeps-up');
        const reader = await open();

        // What the route sent before it bounded the backlog: every event as it
        // was dispatched, display-state Maps as records.
        const wireEvent = (event: any) =>
          event.type === 'display_state_changed'
            ? {
                ...event,
                displayState: Object.fromEntries(
                  Object.entries(event.displayState).map(([key, value]) => [
                    key,
                    value instanceof Map ? Object.fromEntries(value) : value,
                  ]),
                ),
              }
            : event;
        const expected = [wire(wireEvent({ type: 'display_state_changed', displayState: session.displayState.get() }))];
        session.subscribe(event => {
          expected.push(wire(wireEvent(event)));
        });

        const received: string[] = [];
        const reading = (async () => {
          for (let next = await reader.read(); !next.done; next = await reader.read()) {
            if (typeof next.value !== 'string') received.push(wire(next.value));
          }
        })();

        // A turn with streamed text and, in single synchronous bursts, a tool
        // call that starts and ends and a run that ends with its message.
        const message = {
          id: 'assistant-1',
          role: 'assistant',
          createdAt: new Date('2026-01-02T03:04:05.000Z'),
          content: { format: 2, parts: [{ type: 'text', text: '' }] },
        } as any;
        session.emit({ type: 'agent_start' });
        session.emit({ type: 'message_start', message });
        for (let i = 0; i < 20; i++) {
          session.emit({ type: 'message_update', id: message.id, event: { type: 'text-delta', delta: `word ${i} ` } });
          await new Promise(resolve => setTimeout(resolve, i % 4 === 0 ? 20 : 0));
        }
        session.emit({ type: 'tool_start', toolCallId: 'call-1', toolName: 'grep', args: { query: 'needle' } });
        session.emit({ type: 'tool_end', toolCallId: 'call-1', result: { matches: 3 }, isError: false });
        await nextTurn();
        session.emit({ type: 'message_end', id: message.id });
        session.emit({ type: 'agent_end', reason: 'complete' });
        await new Promise(resolve => setTimeout(resolve, 30));
        await reader.cancel();
        await reading;

        const hash = (frames: string[]) => createHash('sha256').update(frames.join('\n')).digest('hex');
        expect(received).toHaveLength(expected.length);
        expect(hash(received)).toBe(hash(expected));
      });

      it('a tab too far behind is closed, and its reconnect starts from the current state', async () => {
        const { session, open } = await openSession('user-far-behind');
        const metrics = recordMetrics();
        const reader = await open();

        // A long run the tab never reads: 5,200 events, none of which are dropped.
        for (let i = 0; i < 2_600; i++) {
          session.emit({ type: 'tool_start', toolCallId: 'call-1', toolName: 'bash', args: { step: i } });
          session.emit({ type: 'tool_end', toolCallId: 'call-1', result: `step ${i}`, isError: false });
          await nextTurn();
        }

        // The backlog was discarded and the stream ended, so the client reconnects.
        expect(await reader.read()).toEqual({ done: true, value: undefined });
        expect(metrics).toContainEqual({
          name: 'mastra_agent_controller_sse_slow_client_closes_total',
          value: 1,
          labels: { controllerId: 'code', reason: 'max_pending' },
        });

        session.emit({ type: 'tool_start', toolCallId: 'call-2', toolName: 'bash', args: { step: 'after' } });
        const reconnected = await open();
        const seed = (await reconnected.read()).value as any;
        await reconnected.cancel();
        expect(seed.type).toBe('display_state_changed');
        expect(seed.displayState.activeTools['call-1']).toMatchObject({ status: 'completed', result: 'step 2599' });
        expect(seed.displayState.activeTools['call-2']).toMatchObject({ status: 'running' });
      });

      it('a tab that stopped reading over a minute ago is closed even when the session goes quiet', async () => {
        const { session, open } = await openSession('user-asleep');
        const metrics = recordMetrics();
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        try {
          const reader = await open();
          session.emit({ type: 'agent_start' });

          // Heartbeats find the same frames still waiting at 25 s and 50 s.
          vi.advanceTimersByTime(50_000);
          expect(metrics).toEqual([]);
          vi.advanceTimersByTime(25_000);

          expect(metrics).toContainEqual({
            name: 'mastra_agent_controller_sse_slow_client_closes_total',
            value: 1,
            labels: { controllerId: 'code', reason: 'max_wait' },
          });
          expect(await reader.read()).toEqual({ done: true, value: undefined });
        } finally {
          vi.useRealTimers();
        }
      });

      // The age cap measures the oldest frame still waiting. A snapshot that a
      // newer one replaced must not count once the frames before it are read.
      it('a tab that is still reading is not closed for a snapshot that was replaced', async () => {
        const { session, open } = await openSession('user-reading-slowly');
        const metrics = recordMetrics();
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        try {
          const reader = await open();
          expect(((await reader.read()).value as any).type).toBe('display_state_changed');
          session.emit({ type: 'agent_start' });
          await nextTurn();
          vi.advanceTimersByTime(50_000);
          // Its snapshot replaces the one queued with agent_start 50 s ago.
          session.emit({ type: 'tool_start', toolCallId: 'call-1', toolName: 'bash', args: {} });
          expect(((await reader.read()).value as any).type).toBe('agent_start');

          // What is waiting now has waited 25 s.
          vi.advanceTimersByTime(25_000);

          expect(metrics.filter(m => m.name === 'mastra_agent_controller_sse_slow_client_closes_total')).toEqual([]);
          expect(((await reader.read()).value as any).type).toBe('tool_start');
          await reader.cancel();
        } finally {
          vi.useRealTimers();
        }
      });
    });
  });

  describe('LIST_AGENT_CONTROLLER_MODES_ROUTE', () => {
    it('lists the agent controller modes', async () => {
      const res = await LIST_AGENT_CONTROLLER_MODES_ROUTE.handler({ mastra, controllerId: 'code' } as any);
      expect(res).toEqual({
        modes: [
          { id: 'build', name: 'Build' },
          { id: 'plan', name: 'Plan' },
        ],
      });
    });
  });

  describe('GET_AGENT_CONTROLLER_SESSION_STATE_ROUTE', () => {
    it('returns the current mode, model, and thread', async () => {
      const controller = mastra.getAgentController('code')!;
      await controller.init();
      await controller.createSession({ resourceId: 'user-1', id: 'user-1', ownerId: controller.id });

      const res = (await GET_AGENT_CONTROLLER_SESSION_STATE_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-1',
      } as any)) as { modeId: string; threadId?: string; running?: boolean };
      expect(res.modeId).toBe('build');
      expect(typeof res.threadId).toBe('string');
      // Idle session: hydration snapshot reports not running.
      expect(res.running).toBe(false);
    });

    it('reports running: true while a run is active', async () => {
      const controller = mastra.getAgentController('code')!;
      await controller.init();
      const session = await controller.createSession({ resourceId: 'user-1', id: 'user-1', ownerId: controller.id });
      session.displayState.apply({ type: 'agent_start' } as any);

      const res = (await GET_AGENT_CONTROLLER_SESSION_STATE_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-1',
      } as any)) as { running?: boolean };
      expect(res.running).toBe(true);
    });

    it('returns the durable task list for initial UI hydration', async () => {
      const controller = mastra.getAgentController('code')!;
      await controller.init();
      const session = await controller.createSession({ resourceId: 'user-1', id: 'user-1', ownerId: controller.id });
      const threadId = session.thread.requireId();
      const tasks = [
        { id: 'investigate', content: 'Investigate the bug', status: 'completed', activeForm: 'Investigating the bug' },
        { id: 'fix', content: 'Fix the bug', status: 'in_progress', activeForm: 'Fixing the bug' },
      ] as const;
      const threadState = await mastra.getStorage()!.getStore('threadState');
      await threadState!.setState({ threadId, type: 'task', value: tasks });

      const res = (await GET_AGENT_CONTROLLER_SESSION_STATE_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-1',
        threadId,
      } as any)) as { tasks?: unknown };

      expect(res.tasks).toEqual(tasks);
    });

    it('returns tasks for the explicitly requested thread instead of the session current thread', async () => {
      const controller = mastra.getAgentController('code')!;
      await controller.init();
      const session = await controller.createSession({ resourceId: 'user-1', id: 'user-1', ownerId: controller.id });
      const currentThreadId = session.thread.requireId();
      const requestedThread = await session.thread.create({ title: 'Requested thread' });
      await session.thread.switch({ threadId: currentThreadId });
      const tasks = [
        { id: 'requested', content: 'Requested task', status: 'pending', activeForm: 'Working on requested task' },
      ] as const;
      const threadState = await mastra.getStorage()!.getStore('threadState');
      await threadState!.setState({ threadId: requestedThread.id, type: 'task', value: tasks });

      const res = (await GET_AGENT_CONTROLLER_SESSION_STATE_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-1',
        threadId: requestedThread.id,
      } as any)) as { threadId?: string; tasks?: unknown };

      expect(res).toMatchObject({ threadId: requestedThread.id, tasks });
    });

    it('returns an empty task list when the requested thread has no durable task state', async () => {
      const controller = mastra.getAgentController('code')!;
      await controller.init();
      const session = await controller.createSession({ resourceId: 'user-1', id: 'user-1', ownerId: controller.id });
      const requestedThread = await session.thread.create({ title: 'No tasks' });

      const res = (await GET_AGENT_CONTROLLER_SESSION_STATE_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-1',
        threadId: requestedThread.id,
      } as any)) as { tasks?: unknown };

      expect(res.tasks).toEqual([]);
    });
  });

  describe('SET_AGENT_CONTROLLER_SESSION_STATE_ROUTE', () => {
    it('rejects oversized state through the session schema without installing it', async () => {
      const storage = new InMemoryStore();
      const routeStateSchema = z.object({
        modelRoute: z
          .object({
            entries: z.array(z.object({ id: z.string(), label: z.string(), modelId: z.string() })).max(32),
          })
          .optional(),
      });
      const controller = new AgentController<z.infer<typeof routeStateSchema>>({
        id: 'bounded-state',
        storage,
        stateSchema: routeStateSchema,
        workspace: new Workspace({ name: 'test-workspace', skills: ['/tmp/test-skills'] }),
        modes: [{ id: 'build', name: 'Build', default: true, agent: makeAgent() }],
      });
      const boundedMastra = new Mastra({ agentControllers: { 'bounded-state': controller }, storage });
      await CREATE_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra: boundedMastra,
        controllerId: 'bounded-state',
        resourceId: 'user-route-limit',
      } as any);
      const entries = Array.from({ length: 33 }, (_, index) => ({
        id: `route-${index}`,
        label: `Route ${index}`,
        modelId: 'openai/gpt-5.6-sol',
      }));

      await expect(
        SET_AGENT_CONTROLLER_SESSION_STATE_ROUTE.handler({
          mastra: boundedMastra,
          controllerId: 'bounded-state',
          sessionId: 'user-route-limit',
          state: { modelRoute: { entries } },
        } as any),
      ).rejects.toThrow('Invalid state update');

      const session = await controller.getSession('user-route-limit');
      expect(session?.state.get().modelRoute).toBeUndefined();
    });
  });

  describe('LIST_AGENT_CONTROLLER_THREAD_MESSAGES_ROUTE message shape', () => {
    it('returns persisted messages in the MastraDBMessage shape (nested content.parts)', async () => {
      // Given a session/thread with a persisted assistant DB message
      const created = (await CREATE_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        resourceId: 'user-msg-shape',
      } as any)) as { threadId: string };
      const threadId = created.threadId;

      const memory = await mastra.getStorage()!.getStore('memory');
      await memory!.saveMessages({
        messages: [
          {
            id: 'm-assistant-1',
            role: 'assistant',
            threadId,
            resourceId: 'user-msg-shape',
            createdAt: new Date('2026-01-01T00:00:00.000Z'),
            content: {
              format: 2,
              parts: [{ type: 'text', text: 'hello world' }],
            },
          } as any,
        ],
      });

      // When the thread messages are listed over the REST handler
      const res = (await LIST_AGENT_CONTROLLER_THREAD_MESSAGES_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-msg-shape',
        threadId,
      } as any)) as { messages: any[] };

      // Then the response exposes the DB-native nested content (not a flat union array)
      const message = res.messages.find(m => m.id === 'm-assistant-1');
      expect(message).toBeDefined();
      expect(message.role).toBe('assistant');
      expect(Array.isArray(message.content)).toBe(false);
      expect(message.content.format).toBe(2);
      expect(message.content.parts).toEqual([{ type: 'text', text: 'hello world' }]);
      expect(message.createdAt).toBe('2026-01-01T00:00:00.000Z');
    });

    it('delegates unlimited and limited reads to the controller against inherited Mastra storage', async () => {
      const mastraStorage = new InMemoryStore();
      const controller = new AgentController({
        id: 'storage-fallback',
        storage: new InMemoryStore(),
        workspace: new Workspace({ name: 'storage-fallback-workspace', skills: ['/tmp/test-skills'] }),
        modes: [{ id: 'build', name: 'Build', default: true, agent: makeAgent() }],
      });
      const fallbackMastra = new Mastra({
        agentControllers: { 'storage-fallback': controller },
        storage: mastraStorage,
      });
      const memory = await mastraStorage.getStore('memory');
      const threadId = 'storage-fallback-thread';
      await memory!.saveThread({
        thread: {
          id: threadId,
          resourceId: 'storage-user',
          title: 'storage fallback',
          metadata: {},
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
          updatedAt: new Date('2026-01-01T00:00:00.000Z'),
        },
      });
      await memory!.saveMessages({
        messages: [
          ['first', '2026-01-01T00:00:00.000Z'],
          ['second', '2026-01-02T00:00:00.000Z'],
          ['third', '2026-01-03T00:00:00.000Z'],
        ].map(([id, createdAt]) => ({
          id,
          role: 'user',
          threadId,
          resourceId: 'storage-user',
          createdAt: new Date(createdAt),
          content: {
            format: 2,
            parts: [{ type: 'text', text: id }],
            metadata: { category: id === 'second' ? 'discard' : 'keep' },
          },
        })) as any,
      });
      const initStorage = vi.spyOn(controller, 'initStorage');
      const queryThreadMessages = vi.spyOn(controller, 'queryThreadMessages');

      try {
        const unlimited = (await LIST_AGENT_CONTROLLER_THREAD_MESSAGES_ROUTE.handler({
          mastra: fallbackMastra,
          controllerId: 'storage-fallback',
          sessionId: 'storage-user',
          threadId,
        } as any)) as { messages: { id: string }[]; total: number; page: number; perPage: number; hasMore: boolean };
        const paged = (await LIST_AGENT_CONTROLLER_THREAD_MESSAGES_ROUTE.handler({
          mastra: fallbackMastra,
          controllerId: 'storage-fallback',
          sessionId: 'storage-user',
          threadId,
          page: 1,
          perPage: 1,
          orderBy: { field: 'createdAt', direction: 'DESC' },
        } as any)) as { messages: { id: string }[]; total: number; page: number; perPage: number; hasMore: boolean };
        const filtered = (await LIST_AGENT_CONTROLLER_THREAD_MESSAGES_ROUTE.handler({
          mastra: fallbackMastra,
          controllerId: 'storage-fallback',
          sessionId: 'storage-user',
          threadId,
          perPage: false,
          filter: { metadata: { category: 'keep' } },
        } as any)) as { messages: { id: string }[]; total: number; page: number; perPage: false; hasMore: boolean };
        const limited = (await LIST_AGENT_CONTROLLER_THREAD_MESSAGES_ROUTE.handler({
          mastra: fallbackMastra,
          controllerId: 'storage-fallback',
          sessionId: 'storage-user',
          threadId,
          limit: 2,
        } as any)) as { messages: { id: string }[]; total: number; page: number; perPage: number; hasMore: boolean };
        const limitPaged = (await LIST_AGENT_CONTROLLER_THREAD_MESSAGES_ROUTE.handler({
          mastra: fallbackMastra,
          controllerId: 'storage-fallback',
          sessionId: 'storage-user',
          threadId,
          limit: 2,
          page: 0,
        } as any)) as { messages: { id: string }[]; total: number; page: number; perPage: number; hasMore: boolean };

        expect(unlimited).toMatchObject({ total: 3, page: 0, perPage: 40, hasMore: false });
        expect(unlimited.messages.map(message => message.id)).toEqual(['third', 'second', 'first']);
        expect(paged).toMatchObject({ total: 3, page: 1, perPage: 1, hasMore: true });
        expect(paged.messages.map(message => message.id)).toEqual(['second']);
        expect(filtered).toMatchObject({ total: 2, page: 0, perPage: false, hasMore: false });
        expect(filtered.messages.map(message => message.id)).toEqual(['third', 'first']);
        expect(limited).toMatchObject({ total: 3, page: 0, perPage: 2, hasMore: true });
        expect(limited.messages.map(message => message.id)).toEqual(['second', 'third']);
        expect(limitPaged).toMatchObject({ total: 3, page: 0, perPage: 2, hasMore: true });
        expect(limitPaged.messages.map(message => message.id)).toEqual(['second', 'third']);
        expect(queryThreadMessages).toHaveBeenNthCalledWith(1, { threadId, resourceId: 'storage-user' });
        expect(queryThreadMessages).toHaveBeenNthCalledWith(2, {
          threadId,
          resourceId: 'storage-user',
          page: 1,
          perPage: 1,
          orderBy: { field: 'createdAt', direction: 'DESC' },
        });
        expect(queryThreadMessages).toHaveBeenNthCalledWith(3, {
          threadId,
          resourceId: 'storage-user',
          perPage: false,
          filter: { metadata: { category: 'keep' } },
        });
        expect(queryThreadMessages).toHaveBeenNthCalledWith(4, {
          threadId,
          resourceId: 'storage-user',
          perPage: 2,
          page: 0,
          orderBy: { field: 'createdAt', direction: 'DESC' },
        });
        expect(queryThreadMessages).toHaveBeenNthCalledWith(5, {
          threadId,
          resourceId: 'storage-user',
          perPage: 2,
          page: 0,
          orderBy: { field: 'createdAt', direction: 'DESC' },
        });
        expect(initStorage).toHaveBeenCalled();
      } finally {
        initStorage.mockRestore();
        queryThreadMessages.mockRestore();
      }
    });

    it('accepts limit with page as a deprecated perPage alias and rejects other modern options', () => {
      const querySchema = (LIST_AGENT_CONTROLLER_THREAD_MESSAGES_ROUTE as any).queryParamSchema;

      expect(querySchema.parse({ limit: 2, page: 1 })).toMatchObject({ limit: 2, page: 1 });
      expect(querySchema.safeParse({ limit: 2, perPage: 1 }).success).toBe(false);
      expect(querySchema.safeParse({ limit: 2, orderBy: { field: 'createdAt', direction: 'DESC' } }).success).toBe(
        false,
      );
      expect(querySchema.safeParse({ limit: 2, include: [{ id: 'message-1' }] }).success).toBe(false);
      expect(querySchema.safeParse({ limit: 2, filter: { metadata: { category: 'support' } } }).success).toBe(false);
      expect(querySchema.parse({ perPage: 'false' })).toMatchObject({ perPage: false });
    });

    it('forwards request context to memory FGA checks', async () => {
      const created = (await CREATE_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        resourceId: 'fga-user',
      } as any)) as { threadId: string };
      const require = vi.fn().mockResolvedValue(undefined);
      vi.spyOn(mastra, 'getServer').mockReturnValue({ fga: { require } } as any);
      const requestContext = new RequestContext();
      const user = {
        id: 'user-1',
        organizationMembershipId: 'om-1',
        memberships: [{ id: 'om-1', organizationId: 'org-1' }],
      };
      requestContext.set('user', user);

      await LIST_AGENT_CONTROLLER_THREAD_MESSAGES_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'fga-user',
        threadId: created.threadId,
        requestContext,
      } as any);

      expect(require).toHaveBeenCalledWith(user, {
        resource: { type: 'thread', id: created.threadId },
        permission: 'memory:read',
        context: expect.objectContaining({ resourceId: 'fga-user' }),
      });
    });

    it('preserves signal-role messages with their data parts', async () => {
      // Given a session/thread with a persisted signal DB message
      const created = (await CREATE_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        resourceId: 'user-signal-shape',
      } as any)) as { threadId: string };
      const threadId = created.threadId;

      const memory = await mastra.getStorage()!.getStore('memory');
      await memory!.saveMessages({
        messages: [
          {
            id: 'm-signal-1',
            role: 'signal',
            threadId,
            resourceId: 'user-signal-shape',
            createdAt: new Date('2026-01-02T00:00:00.000Z'),
            content: {
              format: 2,
              parts: [
                {
                  type: 'data-signal',
                  data: { id: 's1', type: 'reactive', tagName: 'system-reminder', contents: 'continue' },
                },
              ],
              metadata: { signal: { id: 's1', type: 'reactive', tagName: 'system-reminder' } },
            },
          } as any,
        ],
      });

      // When the thread messages are listed over the REST handler
      const res = (await LIST_AGENT_CONTROLLER_THREAD_MESSAGES_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-signal-shape',
        threadId,
      } as any)) as { messages: any[] };

      // Then the signal row is passed through unflattened with role 'signal'
      const message = res.messages.find(m => m.id === 'm-signal-1');
      expect(message).toBeDefined();
      expect(message.role).toBe('signal');
      expect(message.content.parts[0].type).toBe('data-signal');
    });
  });

  // A thread opened in the Factory UI drew newest-first once the route read through
  // `Memory.recall`, which returns oldest-first whatever `orderBy` asked for and hides
  // system-reminder signals, so a full page came back short and read as the top of history.
  describe('LIST_AGENT_CONTROLLER_THREAD_MESSAGES_ROUTE order and paging', () => {
    const resourceId = 'order-user';
    const threadId = 'order-thread';
    const ids = ['m1', 'm2', 'm3-reminder', 'm4', 'm5', 'm6a', 'm6b'];
    const minute = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, n));

    type ListedPage = { messages: string[]; total: number; page: number; perPage: number | false; hasMore: boolean };

    /**
     * Lists a thread's messages the way an HTTP request does: the query arrives as strings
     * and goes through the route's query schema before the handler sees it.
     */
    function lister(mastra: Mastra, listedThreadId: string) {
      return async (query: Record<string, string>): Promise<ListedPage> => {
        const parsed = await parseRouteQueryParams(LIST_AGENT_CONTROLLER_THREAD_MESSAGES_ROUTE as any, query);
        const res = (await LIST_AGENT_CONTROLLER_THREAD_MESSAGES_ROUTE.handler({
          ...parsed,
          mastra,
          controllerId: 'code',
          sessionId: resourceId,
          threadId: listedThreadId,
          requestContext: new RequestContext(),
        } as any)) as Omit<ListedPage, 'messages'> & { messages: { id: string }[] };
        return { ...res, messages: res.messages.map(message => message.id) };
      };
    }

    const json = (value: unknown) => JSON.stringify(value);

    /**
     * Seeds messages a minute apart, the third a temporal-gap system reminder and the last two
     * sharing a `createdAt`, on a controller that either reads through a real `Memory` or reads
     * its store directly.
     */
    async function setup(withMemory: boolean) {
      const storage = new InMemoryStore();
      const controller = makeControllerOn(storage, withMemory ? new Memory({ storage }) : undefined);
      const mastra = new Mastra({ agentControllers: { code: controller }, storage });
      const store = await storage.getStore('memory');
      await store!.saveThread({
        thread: {
          id: threadId,
          resourceId,
          title: 'order',
          metadata: {},
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
          updatedAt: new Date('2026-01-01T00:00:00.000Z'),
        },
      });
      await store!.saveMessages({
        messages: ids.map((id, index) => {
          const createdAt = minute(Math.min(index + 1, 6));
          if (id === 'm3-reminder') {
            return {
              id,
              role: 'signal',
              threadId,
              resourceId,
              createdAt,
              content: {
                format: 2,
                parts: [
                  {
                    type: 'data-signal',
                    data: { id, type: 'reactive', tagName: 'system-reminder', contents: '2 hours later' },
                  },
                ],
                metadata: { signal: { id, type: 'reactive', tagName: 'system-reminder' } },
              },
            };
          }
          return {
            id,
            role: index % 2 === 0 ? 'user' : 'assistant',
            threadId,
            resourceId,
            createdAt,
            content: { format: 2, parts: [{ type: 'text', text: id }] },
          };
        }) as any,
      });
      return mastra;
    }

    it.each([
      { name: 'memory', withMemory: true },
      { name: 'direct store read', withMemory: false },
    ])('returns the same pages and order as before branching ($name)', async ({ withMemory }) => {
      const list = lister(await setup(withMemory), threadId);
      const asc = json({ field: 'createdAt', direction: 'ASC' });
      const desc = json({ field: 'createdAt', direction: 'DESC' });
      // InMemoryStore keeps insertion order inside a `createdAt` tie in both directions.
      const newestFirst = ['m6a', 'm6b', 'm5', 'm4', 'm3-reminder', 'm2', 'm1'];

      // `listMessages(threadId, 3)` sends `limit=3`: the newest three, oldest first, signals
      // included. The tie group comes back reversed, as the store read always returned it.
      expect(await list({ limit: '3' })).toEqual({
        messages: ['m5', 'm6b', 'm6a'],
        total: 7,
        page: 0,
        perPage: 3,
        hasMore: true,
      });
      expect(await list({ limit: '3', page: '1' })).toEqual({
        messages: ['m2', 'm3-reminder', 'm4'],
        total: 7,
        page: 1,
        perPage: 3,
        hasMore: true,
      });

      // Explicit orderBy is honored in both directions, ties included.
      expect(await list({ perPage: 'false', orderBy: asc })).toEqual({
        messages: ['m1', 'm2', 'm3-reminder', 'm4', 'm5', 'm6a', 'm6b'],
        total: 7,
        page: 0,
        perPage: false,
        hasMore: false,
      });
      expect(await list({ perPage: '2', page: '0', orderBy: desc })).toEqual({
        messages: ['m6a', 'm6b'],
        total: 7,
        page: 0,
        perPage: 2,
        hasMore: true,
      });
      expect(await list({ perPage: '2', page: '2', orderBy: desc })).toEqual({
        messages: ['m3-reminder', 'm2'],
        total: 7,
        page: 2,
        perPage: 2,
        hasMore: true,
      });

      // A date range narrows the page and the count.
      const range = json({ dateRange: { start: minute(2).toISOString(), end: minute(4).toISOString() } });
      expect(await list({ perPage: '2', orderBy: desc, filter: range })).toEqual({
        messages: ['m4', 'm3-reminder'],
        total: 3,
        page: 0,
        perPage: 2,
        hasMore: true,
      });

      // Included messages, with their context, join the page.
      const include = json([{ id: 'm2', withPreviousMessages: 1 }]);
      expect(await list({ perPage: '1', orderBy: desc, include })).toMatchObject({
        messages: ['m6a', 'm2', 'm1'],
        total: 7,
        page: 0,
        perPage: 1,
      });

      // Without orderBy the route has always returned newest first. `listMessages(threadId)`
      // sends `perPage=false`; a request with no `perPage` gets the store's page of 40.
      expect(await list({ perPage: '2' })).toMatchObject({ messages: ['m6a', 'm6b'], total: 7, hasMore: true });
      expect(await list({ perPage: 'false' })).toEqual({
        messages: newestFirst,
        total: 7,
        page: 0,
        perPage: false,
        hasMore: false,
      });
      expect(await list({})).toEqual({ messages: newestFirst, total: 7, page: 0, perPage: 40, hasMore: false });
    });

    // Memory only: without a memory the route refuses branch threads, since the direct store
    // read cannot see the history a branch inherits.
    it('pages a branch thread through the history it inherits, in the same order', async () => {
      const storage = new InMemoryStore();
      const memory = new Memory({ storage });
      const controller = makeControllerOn(storage, memory);
      const mastra = new Mastra({ agentControllers: { code: controller }, storage });
      await memory.saveThread({
        thread: {
          id: threadId,
          resourceId,
          title: 'order',
          metadata: {},
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
          updatedAt: new Date('2026-01-01T00:00:00.000Z'),
        },
      });
      await memory.saveMessages({
        messages: ['m1', 'm2', 'm3'].map((id, index) => ({
          id,
          role: index % 2 === 0 ? 'user' : 'assistant',
          threadId,
          resourceId,
          createdAt: new Date(Date.UTC(2026, 0, 1, 0, index + 1)),
          content: { format: 2, parts: [{ type: 'text', text: id }] },
        })) as any,
      });
      const { thread: branch } = await memory.branchThread({ threadId, branchPointMessageId: 'm2' });
      await memory.saveMessages({
        messages: [
          {
            id: 'b3',
            role: 'user',
            threadId: branch.id,
            resourceId,
            createdAt: new Date(Date.UTC(2026, 0, 1, 0, 10)),
            content: { format: 2, parts: [{ type: 'text', text: 'b3' }] },
          },
        ] as any,
      });

      const list = lister(mastra, branch.id);
      const desc = json({ field: 'createdAt', direction: 'DESC' });

      expect(await list({ limit: '2' })).toEqual({
        messages: ['m2', 'b3'],
        total: 3,
        page: 0,
        perPage: 2,
        hasMore: true,
      });
      expect(await list({ perPage: '2', page: '1', orderBy: desc })).toEqual({
        messages: ['m1'],
        total: 3,
        page: 1,
        perPage: 2,
        hasMore: false,
      });
      expect(await list({ perPage: 'false', orderBy: json({ field: 'createdAt', direction: 'ASC' }) })).toEqual({
        messages: ['m1', 'm2', 'b3'],
        total: 3,
        page: 0,
        perPage: false,
        hasMore: false,
      });
      // An inherited message can be included; one past the branch point is not on this branch.
      expect(
        (await list({ perPage: '1', orderBy: desc, include: json([{ id: 'm1' }, { id: 'm3' }]) })).messages,
      ).toEqual(['b3', 'm1']);
    });
  });

  describe('SWITCH_AGENT_CONTROLLER_MODE_ROUTE', () => {
    it('switches the active mode', async () => {
      await CREATE_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra: mastra,
        controllerId: 'code',
        resourceId: 'user-1',
      } as any);
      const ack = await SWITCH_AGENT_CONTROLLER_MODE_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-1',
        modeId: 'plan',
      } as any);
      expect(ack).toEqual({ ok: true });

      const state = (await GET_AGENT_CONTROLLER_SESSION_STATE_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-1',
      } as any)) as { modeId: string };
      expect(state.modeId).toBe('plan');
    });
  });

  describe('SWITCH_AGENT_CONTROLLER_MODEL_ROUTE', () => {
    it('switches and persists the model and thinking level together', async () => {
      await CREATE_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra: mastra,
        controllerId: 'code',
        resourceId: 'user-1',
      } as any);
      const ack = await SWITCH_AGENT_CONTROLLER_MODEL_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-1',
        modelId: 'openai/gpt-5.5',
        thinkingLevel: 'high',
      } as any);
      expect(ack).toEqual({ ok: true });
      const state = await GET_AGENT_CONTROLLER_SESSION_STATE_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-1',
      } as any);
      expect(state).toMatchObject({ modelId: 'openai/gpt-5.5', settings: { thinkingLevel: 'high' } });
    });

    it.each([undefined, 'high'] as const)(
      'does not acknowledge a canceled switch with thinking level %s',
      async thinkingLevel => {
        const controller = mastra.getAgentController('code')!;
        await controller.init();
        const session = await controller.createSession({ resourceId: 'user-1', id: 'user-1', ownerId: controller.id });
        vi.spyOn(session.model, 'switch').mockRejectedValueOnce(
          new Error('Model switch canceled because the active thread changed'),
        );

        await expect(
          SWITCH_AGENT_CONTROLLER_MODEL_ROUTE.handler({
            mastra,
            controllerId: 'code',
            sessionId: 'user-1',
            modelId: 'openai/gpt-5.5',
            thinkingLevel,
          } as any),
        ).rejects.toThrow('Model switch canceled');
      },
    );

    it('validates the thinking level on the request boundary', () => {
      const schema = SWITCH_AGENT_CONTROLLER_MODEL_ROUTE.bodySchema!;
      expect(schema.safeParse({ modelId: 'openai/gpt-5.5', thinkingLevel: 'invalid' }).success).toBe(false);
      expect(schema.safeParse({ modelId: 'openai/gpt-5.5', thinkingLevel: 'off' }).success).toBe(true);
      expect(schema.safeParse({ modelId: 'openai/gpt-5.5' }).success).toBe(true);
    });

    it('switches the session model', async () => {
      await CREATE_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra: mastra,
        controllerId: 'code',
        resourceId: 'user-1',
      } as any);
      const ack = await SWITCH_AGENT_CONTROLLER_MODEL_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-1',
        modelId: 'anthropic/claude-opus-4-6',
      } as any);
      expect(ack).toEqual({ ok: true });

      const state = (await GET_AGENT_CONTROLLER_SESSION_STATE_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-1',
      } as any)) as { modelId: string };
      expect(state.modelId).toBe('anthropic/claude-opus-4-6');
    });
  });

  describe('LIST_AGENT_CONTROLLER_THREADS_ROUTE', () => {
    it('lists the session threads (at least the auto-created one)', async () => {
      await CREATE_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        resourceId: 'user-1',
      } as any);
      const res = (await LIST_AGENT_CONTROLLER_THREADS_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-1',
      } as any)) as { threads: { id: string }[] };
      expect(Array.isArray(res.threads)).toBe(true);
      expect(res.threads.length).toBeGreaterThanOrEqual(1);
    });

    it('caps the result to `limit`, newest first', async () => {
      await CREATE_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        resourceId: 'user-limit',
      } as any);
      // Create a few more threads so there's something to page.
      const session = await mastra
        .getAgentController('code')!
        .createSession({ resourceId: 'user-limit', id: 'user-limit', ownerId: 'code' });
      for (let i = 0; i < 4; i++) await session.thread.create({ title: `t${i}` });
      const memory = (await mastra.getStorage()!.getStore('memory'))!;
      const listThreads = vi.spyOn(memory, 'listThreads');

      const res = (await LIST_AGENT_CONTROLLER_THREADS_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-limit',
        limit: 2,
      } as any)) as { threads: { id: string; updatedAt?: string }[] };

      expect(res.threads.length).toBe(2);
      // Newest first: the returned slice is non-increasing by updatedAt.
      // Require real timestamps so the ordering check can't pass vacuously.
      expect(res.threads.every(t => typeof t.updatedAt === 'string' && !Number.isNaN(Date.parse(t.updatedAt)))).toBe(
        true,
      );
      const times = res.threads.map(t => Date.parse(t.updatedAt!));
      expect(times[0]).toBeGreaterThanOrEqual(times[1]!);
      // In-memory storage scans once instead of materializing the whole map for each page.
      // Returning the cached session also reads its own thread to sync the model; that read is a single-row lookup.
      const listingCalls = listThreads.mock.calls.filter(([args]) => args.perPage !== 1);
      expect(listingCalls).toHaveLength(1);
      expect(listingCalls[0]?.[0]).toMatchObject({
        perPage: false,
        orderBy: { field: 'updatedAt', direction: 'DESC' },
      });

      const fractional = (await LIST_AGENT_CONTROLLER_THREADS_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-limit',
        limit: 1.2,
      } as any)) as { threads: { id: string }[] };
      expect(fractional.threads.length).toBe(1);

      const subOne = (await LIST_AGENT_CONTROLLER_THREADS_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-limit',
        limit: 0.2,
      } as any)) as { threads: { id: string }[] };
      expect(subOne.threads).toEqual([]);
    });

    it('scopes the result to `tags` so worktrees sharing a resourceId stay isolated', async () => {
      // One resourceId can be shared across git worktrees of the same repo (the
      // id derives from the git URL). Threads are stamped with the session's
      // scoping tags at creation, and the list must filter on every tag.
      await CREATE_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        resourceId: 'user-wt',
      } as any);
      const session = await mastra.getAgentController('code')!.createSession({ resourceId: 'user-wt' });

      await session.state.set({ projectPath: '/repo/worktree-a' } as any);
      await session.thread.create({ title: 'a1' });
      await session.thread.create({ title: 'a2' });
      await session.state.set({ projectPath: '/repo/worktree-b' } as any);
      await session.thread.create({ title: 'b1' });

      const onlyA = (await LIST_AGENT_CONTROLLER_THREADS_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-wt',
        tags: { projectPath: '/repo/worktree-a' },
      } as any)) as { threads: { title?: string; tags?: Record<string, string> }[] };
      expect(onlyA.threads.map(t => t.title).sort()).toEqual(['a1', 'a2']);
      expect(onlyA.threads.every(t => t.tags?.projectPath === '/repo/worktree-a')).toBe(true);

      const onlyB = (await LIST_AGENT_CONTROLLER_THREADS_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-wt',
        tags: { projectPath: '/repo/worktree-b' },
      } as any)) as { threads: { title?: string }[] };
      expect(onlyB.threads.map(t => t.title)).toEqual(['b1']);

      // Without tags, every thread for the resource is returned (including the
      // untagged auto-created startup thread).
      const all = (await LIST_AGENT_CONTROLLER_THREADS_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-wt',
      } as any)) as { threads: unknown[] };
      expect(all.threads.length).toBeGreaterThanOrEqual(3);
    });

    it('drops threads hidden by the branch-aware memory when listing', async () => {
      // A resource can hold threads the caller may not branch-read: pending
      // branches and branches whose ancestors are inaccessible. The list route
      // must filter them out through the same branch authorization used for
      // single-thread reads, not just page the raw resource.
      await CREATE_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        resourceId: 'user-branch',
      } as any);
      const session = await mastra.getAgentController('code')!.createSession({ resourceId: 'user-branch' });
      await session.thread.create({ title: 'visible' });
      const hidden = await session.thread.create({ title: 'pending-branch' });

      const controller = mastra.getAgentController('code')!;
      const visible = (await controller.queryThreads({ resourceId: 'user-branch' })).filter(
        thread => thread.id !== hidden.id,
      );
      const fakeMemory = {
        supportsThreadBranching: true,
        __mastraInspectThreadBranchState: async (threadId: string) =>
          threadId === hidden.id
            ? { state: 'pending' as const, hasReadyDescendants: false }
            : { state: 'ordinary' as const, hasReadyDescendants: false },
        __mastraGetThreadBranchAuthorizationCandidates: async (threadId: string) => [{ id: threadId }],
        // An unreachable history is how a hidden branch surfaces: the walkback
        // does not end at the thread itself, so the read is refused.
        getBranchHistory: async ({ threadId }: { threadId: string }) => ({
          history:
            threadId === hidden.id
              ? []
              : [{ thread: visible.find(thread => thread.id === threadId) ?? { id: threadId } }],
        }),
      };
      (controller as any).resolveMemoryForRequestContext = async () => fakeMemory;

      const res = (await LIST_AGENT_CONTROLLER_THREADS_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-branch',
      } as any)) as { threads: { id: string }[] };
      expect(res.threads.map(thread => thread.id)).toContain(visible[0]!.id);
      expect(res.threads.map(thread => thread.id)).not.toContain(hidden.id);
      delete (controller as any).resolveMemoryForRequestContext;
    });

    it('keeps persisted session preferences out of a thread\u2019s tags', async () => {
      // Preferences that survive a restart (thinking level, notifications) share
      // the flat thread `metadata` bag with the scoping tags. They are string
      // valued, so nothing but the reserved-key filter keeps them from surfacing
      // as tags \u2014 and from being matchable through the `tags` filter.
      await CREATE_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        resourceId: 'user-prefs',
      } as any);
      const session = await mastra.getAgentController('code')!.createSession({ resourceId: 'user-prefs' });
      await session.state.set({ projectPath: '/repo' } as any);
      await session.thread.create({ title: 'p1' });
      await session.state.set({ projectPath: '/repo', thinkingLevel: 'high', notifications: 'bell' } as any);

      // The reserved keys are passed as filter tags with values the thread does
      // not have: they must be dropped before matching, not narrow the result.
      const res = (await LIST_AGENT_CONTROLLER_THREADS_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'user-prefs',
        tags: { projectPath: '/repo', thinkingLevel: 'low', notifications: 'off' },
      } as any)) as { threads: { title?: string; tags?: Record<string, string> }[] };

      const thread = res.threads.find(t => t.title === 'p1');
      expect(thread?.tags).toEqual({ projectPath: '/repo' });
    });

    it.each([
      { key: 'projectPath', storageFilter: { resourceId: 'user-tags', metadata: { projectPath: '/repo/a' } } },
      { key: 'project-path', storageFilter: { resourceId: 'user-tags' } },
    ])(
      'lists only the threads tagged $key, filtering in storage when it accepts the key',
      async ({ key, storageFilter }) => {
        const memory = (await mastra.getStorage()!.getStore('memory'))!;
        const now = new Date();
        for (const [id, path] of [
          ['a1', '/repo/a'],
          ['b1', '/repo/b'],
        ] as const) {
          await memory.saveThread({
            thread: {
              id,
              resourceId: 'user-tags',
              title: id,
              metadata: { [key]: path },
              createdAt: now,
              updatedAt: now,
            },
          });
        }
        const listThreads = vi.spyOn(memory, 'listThreads');

        const res = (await LIST_AGENT_CONTROLLER_THREADS_ROUTE.handler({
          mastra,
          controllerId: 'code',
          sessionId: 'user-tags',
          tags: { [key]: '/repo/a' },
        } as any)) as { threads: { title?: string; tags?: Record<string, string> }[] };

        expect(listThreads).toHaveBeenCalledWith(expect.objectContaining({ filter: storageFilter }));
        expect(res.threads).toEqual([expect.objectContaining({ title: 'a1', tags: { [key]: '/repo/a' } })]);
      },
    );

    it('annotates each thread with its run state (active while a run executes, idle otherwise)', async () => {
      // Thread state comes from the agent thread-stream runtime — the same
      // per-thread active/idle tracking the signals `ifIdle` path uses.
      await CREATE_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        resourceId: 'user-state',
      } as any);
      const session = await mastra.getAgentController('code')!.createSession({ resourceId: 'user-state' });
      const busy = await session.thread.create({ title: 'busy' });

      // Handler reads active state from the controller-wide active-run
      // registry (same source as the `active-runs` endpoint) instead of
      // resolving a per-session agent, so mock that instead of the per-agent
      // `getActiveThreadRunId`. Semantics are identical: a thread is active
      // iff a run is registered for its resourceId + threadId.
      const spy = vi
        .spyOn(Agent.prototype, 'listActiveThreadRuns')
        .mockReturnValue([{ runId: 'run-1', resourceId: 'user-state', threadId: busy.id }]);
      try {
        const res = (await LIST_AGENT_CONTROLLER_THREADS_ROUTE.handler({
          mastra,
          controllerId: 'code',
          sessionId: 'user-state',
        } as any)) as { threads: { id: string; state?: string }[] };

        expect(res.threads.find(t => t.id === busy.id)?.state).toBe('active');
        expect(res.threads.filter(t => t.id !== busy.id).every(t => t.state === 'idle')).toBe(true);
      } finally {
        spy.mockRestore();
      }
    });

    it('does not initialize the configured workspace on read-only GET endpoints', async () => {
      // Regression: GET /threads and GET /threads/:id/messages used to route
      // through createSession, which fires Workspace.init() -> sandbox.start()
      // as a side effect. That stalled reads 5-17s and burned a sandbox slot
      // per page visit. These routes now query storage directly and must not
      // provision the configured workspace, even on the first request against
      // a fresh controller.
      const { mastra: fresh, controller } = makeMastra();
      const workspaceInit = vi.spyOn(Workspace.prototype, 'init');
      const createSession = vi.spyOn(controller, 'createSession');
      try {
        // Seed a thread through storage so the messages endpoint has a target,
        // WITHOUT going through createSession (which would provision).
        await controller.initStorage();
        const memory = await (controller as any).getMemoryStorage();
        const seeded = await memory.saveThread({
          thread: {
            id: 'seeded-thread',
            resourceId: 'read-only',
            title: 'seeded',
            metadata: {},
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        });

        await LIST_AGENT_CONTROLLER_THREADS_ROUTE.handler({
          mastra: fresh,
          controllerId: 'code',
          sessionId: 'read-only',
        } as any);
        await LIST_AGENT_CONTROLLER_THREAD_MESSAGES_ROUTE.handler({
          mastra: fresh,
          controllerId: 'code',
          sessionId: 'read-only',
          threadId: seeded.id,
        } as any);

        expect(workspaceInit).not.toHaveBeenCalled();
        expect(createSession).not.toHaveBeenCalled();
      } finally {
        workspaceInit.mockRestore();
        createSession.mockRestore();
      }
    });

    it('lists authorized active runs controller-wide without creating a session', async () => {
      const controller = mastra.getAgentController('code')!;
      const memory = await mastra.getStorage()!.getStore('memory');
      await memory!.saveThread({ thread: { id: 'thread-a', resourceId: 'workspace-a', title: 'Active run' } });
      const createSession = vi.spyOn(controller, 'createSession');
      const spy = vi
        .spyOn(Agent.prototype, 'listActiveThreadRuns')
        .mockReturnValue([{ runId: 'run-1', resourceId: 'workspace-a', threadId: 'thread-a' }]);
      try {
        const res = await LIST_AGENT_CONTROLLER_ACTIVE_RUNS_ROUTE.handler({
          mastra,
          controllerId: 'code',
        } as any);

        expect(res).toEqual({ runs: [{ runId: 'run-1', resourceId: 'workspace-a', threadId: 'thread-a' }] });
        expect(createSession).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
        createSession.mockRestore();
      }
    });
  });

  describe('session routes with a memory factory that needs the caller', () => {
    const missingUserError = 'Memory factory needs an authenticated user';
    const user = { id: 'user-memory-factory' };

    /**
     * Starts one session on a controller whose memory factory throws without a `user`, as a factory that
     * prepares per-user model credentials does.
     */
    async function setup() {
      const storage = new InMemoryStore();
      const memory = new MockMemory({ storage });
      const seenUsers: unknown[] = [];
      const controller = makeControllerOn(storage, ({ requestContext }) => {
        const caller = requestContext.get('user');
        seenUsers.push(caller);
        if (!caller) throw new Error(missingUserError);
        return memory;
      });
      const mastra = new Mastra({ agentControllers: { code: controller }, storage });
      await controller.init();
      const session = await controller.createSession({
        id: 'caller-session',
        resourceId: 'caller-resource',
        ownerId: controller.id,
        requestContext: makeCallerContext(),
      });
      seenUsers.length = 0;
      return { mastra, controller, session, seenUsers };
    }

    /** Builds the request context an authenticated request carries. */
    function makeCallerContext() {
      const requestContext = new RequestContext();
      requestContext.set('user', user);
      return requestContext;
    }

    const ok = { value: { ok: true } };

    it.each([
      {
        name: 'GET session state',
        route: GET_AGENT_CONTROLLER_SESSION_STATE_ROUTE,
        body: {},
        expected: {
          value: expect.objectContaining({
            sessionId: 'caller-session',
            resourceId: 'caller-resource',
            threadId: expect.any(String),
          }),
        },
      },
      {
        name: 'GET permissions',
        route: GET_AGENT_CONTROLLER_PERMISSIONS_ROUTE,
        body: {},
        expected: { value: { categories: {}, tools: {}, grants: { categories: [], tools: [] } } },
      },
      {
        name: 'GET om',
        route: GET_AGENT_CONTROLLER_OM_RECORD_ROUTE,
        body: {},
        expected: { value: { record: undefined } },
      },
      { name: 'GET goal', route: GET_AGENT_CONTROLLER_GOAL_ROUTE, body: {}, expected: { value: { goal: undefined } } },
      { name: 'POST abort', route: ABORT_AGENT_CONTROLLER_SESSION_ROUTE, body: {}, expected: ok },
      {
        name: 'POST tool-approval',
        route: AGENT_CONTROLLER_TOOL_APPROVAL_ROUTE,
        body: { toolCallId: 'call-1', approved: true },
        expected: { value: { ok: false, reason: 'not_pending' } },
      },
      {
        name: 'POST tool-suspension',
        route: AGENT_CONTROLLER_TOOL_SUSPENSION_ROUTE,
        body: { toolCallId: 'call-1', resumeData: 'yes' },
        expected: { value: { ok: false, reason: 'no_pending_suspension' } },
      },
      {
        name: 'POST steer',
        route: STEER_AGENT_CONTROLLER_SESSION_ROUTE,
        body: { message: 'steer' },
        expected: ok,
        background: 'steer',
      },
      {
        name: 'POST follow-up',
        route: FOLLOW_UP_AGENT_CONTROLLER_SESSION_ROUTE,
        body: { message: 'follow up' },
        expected: ok,
        background: 'followUp',
      },
      { name: 'POST mode', route: SWITCH_AGENT_CONTROLLER_MODE_ROUTE, body: { modeId: 'plan' }, expected: ok },
      {
        name: 'POST model',
        route: SWITCH_AGENT_CONTROLLER_MODEL_ROUTE,
        body: { modelId: 'openai/gpt-4o' },
        expected: ok,
      },
      {
        name: 'POST notifications',
        route: SEND_AGENT_CONTROLLER_NOTIFICATION_ROUTE,
        body: { source: 'ci', kind: 'build', summary: 'done' },
        expected: { value: expect.objectContaining({ decision: 'deliver', notificationId: expect.any(String) }) },
      },
      {
        name: 'POST resource',
        route: SET_AGENT_CONTROLLER_RESOURCE_ID_ROUTE,
        body: { newResourceId: 'caller-resource-2' },
        expected: ok,
      },
      {
        name: 'POST goal',
        route: SET_AGENT_CONTROLLER_GOAL_ROUTE,
        body: { objective: 'ship it' },
        expected: { value: { goal: expect.objectContaining({ objective: 'ship it', status: 'active' }) } },
      },
      {
        name: 'PUT goal',
        route: UPDATE_AGENT_CONTROLLER_GOAL_ROUTE,
        body: { maxRuns: 2 },
        expected: { value: { goal: undefined } },
      },
      { name: 'DELETE goal', route: CLEAR_AGENT_CONTROLLER_GOAL_ROUTE, body: {}, expected: ok },
      {
        name: 'PUT permissions/category',
        route: SET_AGENT_CONTROLLER_CATEGORY_PERMISSION_ROUTE,
        body: { category: 'edit', policy: 'allow' },
        expected: ok,
      },
      {
        name: 'PUT permissions/tool',
        route: SET_AGENT_CONTROLLER_TOOL_PERMISSION_ROUTE,
        body: { toolName: 'view', policy: 'allow' },
        expected: ok,
      },
      {
        name: 'DELETE permissions/grants/categories',
        route: REVOKE_AGENT_CONTROLLER_CATEGORY_GRANT_ROUTE,
        body: { category: 'edit' },
        expected: { value: { ok: true, revoked: false } },
      },
    ] as const)('$name hands the memory factory the caller', async ({ route, body, expected, ...row }) => {
      const { mastra, controller, session, seenUsers } = await setup();
      const accessCheck = vi.spyOn(controller, 'resolveSessionMemory');
      const background = 'background' in row ? vi.spyOn(session, row.background) : undefined;

      const outcome = await (route.handler as (input: unknown) => Promise<unknown>)({
        mastra,
        controllerId: 'code',
        sessionId: 'caller-session',
        requestContext: makeCallerContext(),
        ...body,
      }).then(
        value => ({ value }),
        (error: Error) => ({ error: error.message }),
      );
      // Acked work keeps running after the response and may resolve memory again.
      await Promise.allSettled(background?.mock.results.map(result => result.value) ?? []);

      expect(outcome).toEqual(expected);
      // The run a route starts afterwards also reaches the factory with the user, so check the access check itself.
      expect(accessCheck.mock.calls[0]?.[1]?.get('user')).toBe(user);
      expect(seenUsers).toContain(user);
      expect(seenUsers).not.toContain(undefined);
    });

    // Listing threads resolves memory through the session's thread store, which resolves it once per session
    // without a caller context.
    it.fails('GET resources lists the known resources for a caller whose memory factory needs the user', async () => {
      const { mastra, seenUsers } = await setup();

      const res = await GET_AGENT_CONTROLLER_RESOURCE_IDS_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'caller-session',
        requestContext: makeCallerContext(),
      } as any);

      expect(res).toEqual({ resourceIds: ['caller-resource'] });
      expect(seenUsers).not.toContain(undefined);
    });
  });

  describe('cross-resource thread access is rejected', () => {
    // A handler is authorized for the resourceId in its URL path, but the
    // threadId path param is otherwise unscoped. These routes must not let a
    // session act on a thread owned by a different resourceId.
    async function setupTwoSessions() {
      const victim = (await CREATE_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        resourceId: 'victim',
      } as any)) as { threadId?: string };
      await CREATE_AGENT_CONTROLLER_SESSION_ROUTE.handler({
        mastra,
        controllerId: 'code',
        resourceId: 'attacker',
      } as any);
      return { victimThreadId: victim.threadId! };
    }

    it('DELETE rejects a thread owned by another resource', async () => {
      const { victimThreadId } = await setupTwoSessions();
      await expect(
        DELETE_AGENT_CONTROLLER_THREAD_ROUTE.handler({
          mastra,
          controllerId: 'code',
          sessionId: 'attacker',
          threadId: victimThreadId,
        } as any),
      ).rejects.toThrow('Thread not found');

      // The victim's thread is untouched.
      const victimThreads = (await LIST_AGENT_CONTROLLER_THREADS_ROUTE.handler({
        mastra,
        controllerId: 'code',
        sessionId: 'victim',
      } as any)) as { threads: { id: string }[] };
      expect(victimThreads.threads.some(t => t.id === victimThreadId)).toBe(true);
    });

    it('RENAME rejects a thread owned by another resource', async () => {
      const { victimThreadId } = await setupTwoSessions();
      await expect(
        RENAME_AGENT_CONTROLLER_THREAD_ROUTE.handler({
          mastra,
          controllerId: 'code',
          sessionId: 'attacker',
          threadId: victimThreadId,
          title: 'pwned',
        } as any),
      ).rejects.toThrow('Thread not found');
    });

    it('LIST messages does not disclose a thread owned by another resource', async () => {
      const { victimThreadId } = await setupTwoSessions();
      await expect(
        LIST_AGENT_CONTROLLER_THREAD_MESSAGES_ROUTE.handler({
          mastra,
          controllerId: 'code',
          sessionId: 'attacker',
          threadId: victimThreadId,
        } as any),
      ).rejects.toThrow('Thread not found');
    });

    it('SWITCH rejects a thread owned by another resource', async () => {
      const { victimThreadId } = await setupTwoSessions();
      await expect(
        SWITCH_AGENT_CONTROLLER_THREAD_ROUTE.handler({
          mastra,
          controllerId: 'code',
          sessionId: 'attacker',
          threadId: victimThreadId,
        } as any),
      ).rejects.toThrow('Thread not found');
    });

    it('SESSION STATE rejects a requested thread owned by another resource', async () => {
      const { victimThreadId } = await setupTwoSessions();
      await expect(
        GET_AGENT_CONTROLLER_SESSION_STATE_ROUTE.handler({
          mastra,
          controllerId: 'code',
          sessionId: 'attacker',
          threadId: victimThreadId,
        } as any),
      ).rejects.toThrow(`thread "${victimThreadId}" not found`);
    });

    it('SESSION STATE rejects a requested thread that does not exist', async () => {
      await setupTwoSessions();
      await expect(
        GET_AGENT_CONTROLLER_SESSION_STATE_ROUTE.handler({
          mastra,
          controllerId: 'code',
          sessionId: 'attacker',
          threadId: 'missing-thread',
        } as any),
      ).rejects.toThrow('thread "missing-thread" not found');
    });
  });
});
