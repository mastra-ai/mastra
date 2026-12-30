import { MASTRA_RESOURCE_ID_KEY, RequestContext } from '@mastra/core/request-context';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import type { SourceControlSession } from '../storage/domains/source-control/base.js';
import {
  canViewSourceControlSession,
  createReservedNotificationSourceGuard,
  createSessionAccessGuard,
} from './session-access.js';
import type { SessionResourceLookup } from './session-access.js';
import { fakeRouteAuth } from './test-utils.js';

const PRIVATE_ID = '00000000-0000-4000-8000-0000000000a1';
const SHARED_ID = '00000000-0000-4000-8000-0000000000a2';
/** Shared before resources followed visibility, so it still runs on its owner's resource. */
const UNMOVED_SHARED_ID = '00000000-0000-4000-8000-0000000000a3';
/** From before resources were shared: runs on its own id. */
const LEGACY_PRIVATE_ID = '00000000-0000-4000-8000-0000000000a4';
const FACTORY_ID = '00000000-0000-4000-8000-0000000000f1';
const OTHER_FACTORY_ID = '00000000-0000-4000-8000-0000000000f2';
/** A Factory whose lookup fails, standing in for a storage error on one run's resource. */
const BROKEN_FACTORY_ID = '00000000-0000-4000-8000-0000000000f3';
/** A card phase session the Factory itself owns. */
const FACTORY_OWNED_ID = '00000000-0000-4000-8000-0000000000a5';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function row(sessionId: string, visibility: SourceControlSession['visibility']): SourceControlSession {
  return { sessionId, orgId: 'org-1', userId: 'owner', visibility } as SourceControlSession;
}

const rows = new Map([
  [PRIVATE_ID, row(PRIVATE_ID, 'private')],
  [SHARED_ID, row(SHARED_ID, 'org')],
  [UNMOVED_SHARED_ID, row(UNMOVED_SHARED_ID, 'org')],
  [LEGACY_PRIVATE_ID, row(LEGACY_PRIVATE_ID, 'private')],
  [FACTORY_OWNED_ID, { ...row(FACTORY_OWNED_ID, 'org'), userId: `factory-project:${FACTORY_ID}` }],
]);

// Each session's own thread (thread id === session id) and the resource it sits on.
const threadResources = new Map([
  [PRIVATE_ID, 'owner'],
  [SHARED_ID, FACTORY_ID],
  [UNMOVED_SHARED_ID, 'owner'],
  [LEGACY_PRIVATE_ID, LEGACY_PRIVATE_ID],
  [FACTORY_OWNED_ID, FACTORY_ID],
  // A thread the owner opened from a session, addressed directly as if it were a session.
  ['owner-side-thread', 'owner'],
  // A thread on the teammate's own resource.
  ['teammate-thread', 'teammate'],
]);

const controller: SessionResourceLookup = {
  getSession: async () => undefined,
  queryThreadById: async ({ threadId }) => {
    const resourceId = threadResources.get(threadId);
    return resourceId ? { resourceId } : null;
  },
};

const projects = new Map([
  [FACTORY_ID, 'org-1'],
  [OTHER_FACTORY_ID, 'org-2'],
]);

function buildApp(
  user?: {
    workosId: string;
    organizationId: string;
    apiKeyPermissions?: string[];
    organizationRoles?: Record<string, string[]>;
  },
  options: { authEnabled?: boolean; live?: Record<string, { resourceId: string; threadId: string | null }> } = {},
) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    if (user) c.set('factoryAuthUser' as never, user as never);
    c.set('requestContext' as never, new RequestContext() as never);
    await next();
  });
  app.use(
    '*',
    createSessionAccessGuard({
      auth: fakeRouteAuth({
        enabled: options.authEnabled,
        isOrganizationAdmin: async (organizationId, userId) => organizationId === 'org-1' && userId === 'admin',
      }),
      sessions: { getBySessionId: async id => rows.get(id) ?? null },
      projects: {
        get: async ({ orgId, id }) => {
          // `factory_projects.id` is a uuid column: Postgres rejects anything else instead of finding no row.
          if (!UUID.test(id)) throw new Error(`invalid input syntax for type uuid: "${id}"`);
          if (id === BROKEN_FACTORY_ID) throw new Error('connection terminated');
          return projects.get(id) === orgId ? ({ id, orgId } as never) : null;
        },
      },
      controller: () => ({
        ...controller,
        getSession: async id => {
          const live = options.live?.[id];
          return live && { identity: { getResourceId: () => live.resourceId }, thread: { getId: () => live.threadId } };
        },
      }),
    }),
  );
  // Downstream handlers echo the body the way the Mastra server adapter reads
  // it (`request.raw.clone()` in getParams), proving the guard left it unread.
  const adapterBody = async (c: Context) => {
    const request = c.req.raw.clone();
    if (c.req.header('content-type')?.includes('multipart/form-data')) {
      return Object.fromEntries(await request.formData());
    }
    return JSON.parse(await request.text());
  };
  app.post('/api/agent-controller/:controllerId/sessions', async c =>
    c.json({ reached: true, body: await adapterBody(c) }),
  );
  app.post('/api/agent-controller/:controllerId/sessions/:sessionId/resource', async c =>
    c.json({ reached: true, body: await adapterBody(c) }),
  );
  app.all('/api/agent-controller/:controllerId/sessions/*', c => c.json({ reached: true }));
  // Memory handlers check thread ownership against the bound resource; echo it.
  app.all('/api/memory/*', c =>
    c.json({ reached: true, bound: (c.get('requestContext' as never) as RequestContext).get(MASTRA_RESOURCE_ID_KEY) }),
  );
  app.get('/api/agent-controller/:controllerId/active-runs', c =>
    c.json({
      runs: [
        { runId: 'run-owner', resourceId: 'owner', threadId: PRIVATE_ID },
        { runId: 'run-factory', resourceId: FACTORY_ID, threadId: SHARED_ID },
        { runId: 'run-legacy', resourceId: LEGACY_PRIVATE_ID, threadId: LEGACY_PRIVATE_ID },
        { runId: 'run-teammate', resourceId: 'teammate', threadId: 'thread-teammate' },
        // Slack runs: a DM runs on the sender's user id, a chat-only channel on a `channel:` resource.
        { runId: 'run-slack-dm', resourceId: 'user_01KN7GDHE5MMQ23SRB1XHFX2EJ', threadId: 'thread-slack-dm' },
        { runId: 'run-slack-channel', resourceId: 'channel:slack:C0123456789', threadId: 'thread-slack-channel' },
        ...(c.req.query('broken')
          ? [{ runId: 'run-broken', resourceId: BROKEN_FACTORY_ID, threadId: 'thread-broken' }]
          : []),
      ],
    }),
  );
  app.get('/web/config/om', c => c.json({ reached: true }));
  app.post('/web/config/om/:role/model', async c => c.json({ reached: true, body: await adapterBody(c) }));
  app.put('/web/config/session-model', c => c.json({ reached: true }));
  return app;
}

const owner = buildApp({ workosId: 'owner', organizationId: 'org-1' });
const teammate = buildApp({ workosId: 'teammate', organizationId: 'org-1' });
const admin = buildApp({ workosId: 'admin', organizationId: 'org-1' });
const outsider = buildApp({ workosId: 'outsider', organizationId: 'org-2' });

const post = (app: Hono, path: string, body: unknown) =>
  app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const put = (app: Hono, path: string, body: unknown) =>
  app.request(path, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

/** A form body: the server adapter JSON-parses each field that parses, so structured values travel as JSON text. */
const multipart = (app: Hono, method: 'POST' | 'PUT', path: string, fields: Record<string, unknown>) => {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) {
    form.set(name, typeof value === 'string' ? value : JSON.stringify(value));
  }
  return app.request(path, { method, body: form });
};

describe('canViewSourceControlSession', () => {
  it('lets the owner and same-org teammates see org sessions, and only the owner see private ones', () => {
    expect(canViewSourceControlSession(row(SHARED_ID, 'org'), { orgId: 'org-1', userId: 'teammate' })).toBe(true);
    expect(canViewSourceControlSession(row(PRIVATE_ID, 'private'), { orgId: 'org-1', userId: 'owner' })).toBe(true);
    expect(canViewSourceControlSession(row(PRIVATE_ID, 'private'), { orgId: 'org-1', userId: 'teammate' })).toBe(false);
    expect(canViewSourceControlSession(row(SHARED_ID, 'org'), { orgId: 'org-2', userId: 'owner' })).toBe(false);
  });
});

describe('createSessionAccessGuard', () => {
  it('keeps a read-scoped key to watching sessions, never opening one', async () => {
    const reader = buildApp({ workosId: 'teammate', organizationId: 'org-1', apiKeyPermissions: ['factory:read'] });
    const open = (body: Record<string, unknown>) =>
      reader.request('/api/agent-controller/code/sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    // Opening can start a session or a thread, or switch the shared session's thread, so it's refused whatever it names.
    for (const body of [
      { sessionId: SHARED_ID },
      { sessionId: SHARED_ID, threadId: 'another-thread' },
      { sessionId: FACTORY_OWNED_ID },
      { sessionId: '00000000-0000-4000-8000-0000000000b1' },
      { resourceId: FACTORY_ID },
      {},
    ]) {
      const res = await open(body);
      expect(res.status, JSON.stringify(body)).toBe(403);
      await expect(res.json()).resolves.toEqual({
        error: 'read_only',
        message: 'Your access to this Factory is read-only.',
      });
    }
    // Watching goes through the session's GET routes.
    expect((await reader.request(`/api/agent-controller/code/sessions/${SHARED_ID}/stream`)).status).toBe(200);

    // A writing key isn't held back.
    const writer = buildApp({ workosId: 'teammate', organizationId: 'org-1', apiKeyPermissions: ['factory:write'] });
    const res = await writer.request('/api/agent-controller/code/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: SHARED_ID, threadId: 'another-thread' }),
    });
    expect(res.status).toBe(200);
  });

  it('lets a viewer open a session where it is, but not move it onto another thread or start one', async () => {
    const viewer = { workosId: 'teammate', organizationId: 'org-1', organizationRoles: { 'org-1': ['viewer'] } };
    const member = { ...viewer, organizationRoles: { 'org-1': ['member'] } };
    // SHARED_ID runs on a thread its writer moved it to; FACTORY_OWNED_ID has stopped.
    const live = { [SHARED_ID]: { resourceId: FACTORY_ID, threadId: 'newer-thread' } };
    const open = (user: typeof viewer, body: Record<string, unknown>) =>
      buildApp(user, { live }).request('/api/agent-controller/code/sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    for (const body of [
      { sessionId: SHARED_ID },
      { sessionId: SHARED_ID, threadId: 'newer-thread' },
      // A stopped session comes back onto its own stored thread.
      { sessionId: FACTORY_OWNED_ID, threadId: FACTORY_OWNED_ID },
      { sessionId: FACTORY_OWNED_ID, threadId: FACTORY_OWNED_ID, resourceId: FACTORY_ID },
    ]) {
      expect((await open(viewer, body)).status, JSON.stringify(body)).toBe(200);
    }

    for (const body of [
      // Moves the running session onto another thread, for everyone watching it.
      { sessionId: SHARED_ID, threadId: SHARED_ID },
      { sessionId: SHARED_ID, threadId: 'another-thread' },
      // Would start a thread, or bind whichever the session picks.
      { sessionId: FACTORY_OWNED_ID, threadId: 'another-thread' },
      { sessionId: FACTORY_OWNED_ID },
      // Another session's thread, even on the same resource, or one on a resource the body names.
      { sessionId: FACTORY_OWNED_ID, threadId: SHARED_ID },
      { sessionId: FACTORY_OWNED_ID, threadId: PRIVATE_ID },
      { sessionId: FACTORY_OWNED_ID, threadId: 'teammate-thread', resourceId: 'teammate' },
      { sessionId: FACTORY_OWNED_ID, threadId: FACTORY_OWNED_ID, resourceId: 'teammate' },
      { sessionId: SHARED_ID, resourceId: 'teammate' },
      // Would start a session.
      { sessionId: '00000000-0000-4000-8000-0000000000b1' },
      { resourceId: FACTORY_ID },
      {},
    ]) {
      const res = await open(viewer, body);
      expect(res.status, JSON.stringify(body)).toBe(403);
      await expect(res.json()).resolves.toEqual({
        error: 'read_only',
        message: 'Your access to this Factory is read-only.',
      });
    }

    // A running session on no thread would create one when opened.
    for (const body of [{ sessionId: SHARED_ID }, { sessionId: SHARED_ID, threadId: SHARED_ID }]) {
      const res = await buildApp(viewer, {
        live: { [SHARED_ID]: { resourceId: FACTORY_ID, threadId: null } },
      }).request('/api/agent-controller/code/sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(res.status, `threadless ${JSON.stringify(body)}`).toBe(403);
    }

    // Another person's private session stays hidden rather than refused.
    expect((await open(viewer, { sessionId: PRIVATE_ID, threadId: 'x' })).status).toBe(404);
    // A member moves sessions between threads as before.
    expect((await open(member, { sessionId: SHARED_ID, threadId: 'another-thread' })).status).toBe(200);
  });

  const sessionRoutes = [
    ['GET', 'stream'],
    ['POST', 'messages'],
    ['GET', 'threads'],
    ['GET', 'threads/thread-1/messages'],
    ['PUT', 'state'],
    ['GET', ''],
  ] as const;
  const sessionPath = (id: string, suffix = '') =>
    `/api/agent-controller/code/sessions/${id}${suffix ? `/${suffix}` : ''}`;

  it.each(sessionRoutes)("404s a teammate's %s /%s on a private session", async (method, suffix) => {
    const res = await teammate.request(sessionPath(PRIVATE_ID, suffix), { method });
    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toEqual({ error: 'Session not found' });
  });

  it.each(sessionRoutes)('lets the owner reach %s /%s on their private session', async (method, suffix) => {
    expect((await owner.request(sessionPath(PRIVATE_ID, suffix), { method })).status).toBe(200);
  });

  it('lets teammates reach a shared session on its Factory, but not across organizations', async () => {
    expect((await teammate.request(sessionPath(SHARED_ID, 'threads'))).status).toBe(200);
    expect((await outsider.request(sessionPath(SHARED_ID, 'threads'))).status).toBe(404);
  });

  it("404s a teammate on a shared session still on its owner's resource, whose threads list every owner session", async () => {
    expect((await teammate.request(sessionPath(UNMOVED_SHARED_ID, 'threads'))).status).toBe(404);
    expect((await owner.request(sessionPath(UNMOVED_SHARED_ID, 'threads'))).status).toBe(200);
  });

  it("404s a teammate addressing one of the owner's threads as a session", async () => {
    expect((await teammate.request(sessionPath('owner-side-thread', 'threads'))).status).toBe(404);
    expect((await owner.request(sessionPath('owner-side-thread', 'threads'))).status).toBe(200);
  });

  it("403s a teammate changing a shared session's model or thinking level, while they still steer it", async () => {
    const switchModel = { modelId: 'openai/gpt-5-mini' };
    expect((await post(teammate, sessionPath(SHARED_ID, 'model'), switchModel)).status).toBe(403);
    const refused = await put(teammate, sessionPath(SHARED_ID, 'state'), { state: { thinkingLevel: 'high' } });
    expect(refused.status).toBe(403);
    await expect(refused.json()).resolves.toEqual({ error: 'Only the session’s owner can change its model' });
    expect((await put(teammate, sessionPath(SHARED_ID, 'state'), { state: { thinkingLevel: null } })).status).toBe(403);

    expect(
      (await put(teammate, sessionPath(SHARED_ID, 'state'), { state: { factoryProjectId: FACTORY_ID } })).status,
    ).toBe(200);
    expect((await post(teammate, sessionPath(SHARED_ID, 'messages'), { content: 'Ship it' })).status).toBe(200);
    expect((await post(owner, sessionPath(SHARED_ID, 'model'), switchModel)).status).toBe(200);
    expect((await put(owner, sessionPath(SHARED_ID, 'state'), { state: { thinkingLevel: 'high' } })).status).toBe(200);
    expect((await post(teammate, sessionPath('teammate-scratch', 'model'), switchModel)).status).toBe(200);
  });

  it("403s a teammate choosing a shared session's pack or model, and 404s a stranger", async () => {
    const choice = {
      resourceId: FACTORY_ID,
      sessionId: SHARED_ID,
      threadId: SHARED_ID,
      selection: { kind: 'pack', packId: 'review' },
    };
    const refused = await put(teammate, '/web/config/session-model', choice);
    expect(refused.status).toBe(403);
    await expect(refused.json()).resolves.toEqual({ error: 'Only the session’s owner can change its model' });
    expect((await put(outsider, '/web/config/session-model', choice)).status).toBe(404);
    expect((await put(owner, '/web/config/session-model', choice)).status).toBe(200);
  });

  it('lets an org admin, and only an admin, change the model of a session the Factory owns', async () => {
    const switchModel = { modelId: 'openai/gpt-5-mini' };
    const choice = {
      resourceId: FACTORY_ID,
      sessionId: FACTORY_OWNED_ID,
      threadId: FACTORY_OWNED_ID,
      selection: { kind: 'pack', packId: 'review' },
    };
    expect((await post(admin, sessionPath(FACTORY_OWNED_ID, 'model'), switchModel)).status).toBe(200);
    expect(
      (await put(admin, sessionPath(FACTORY_OWNED_ID, 'state'), { state: { thinkingLevel: 'high' } })).status,
    ).toBe(200);
    expect((await put(admin, '/web/config/session-model', choice)).status).toBe(200);

    const refused = await post(teammate, sessionPath(FACTORY_OWNED_ID, 'model'), switchModel);
    expect(refused.status).toBe(403);
    await expect(refused.json()).resolves.toEqual({
      error: 'Only an organization admin can change the model of a session the Factory owns',
    });
    expect((await put(teammate, '/web/config/session-model', choice)).status).toBe(403);
    expect((await post(teammate, sessionPath(FACTORY_OWNED_ID, 'messages'), { content: 'Ship it' })).status).toBe(200);
    expect((await post(outsider, sessionPath(FACTORY_OWNED_ID, 'model'), switchModel)).status).toBe(404);
  });

  it("403s an org admin changing a teammate's shared session model: that session bills its owner", async () => {
    expect((await post(admin, sessionPath(SHARED_ID, 'model'), { modelId: 'openai/gpt-5-mini' })).status).toBe(403);
  });

  it('passes through a session on its own id that no Factory session row claims', async () => {
    expect((await teammate.request(sessionPath('teammate-scratch', 'stream'))).status).toBe(200);
  });

  it('reads a multipart body the way the server adapter does, so form fields cannot slip past the checks', async () => {
    const state = sessionPath(SHARED_ID, 'state');
    expect((await multipart(teammate, 'PUT', state, { state: { thinkingLevel: 'high' } })).status).toBe(403);
    expect((await multipart(owner, 'PUT', state, { state: { thinkingLevel: 'high' } })).status).toBe(200);

    const create = '/api/agent-controller/code/sessions';
    expect((await multipart(teammate, 'POST', create, { sessionId: 'new-session', resourceId: 'owner' })).status).toBe(
      404,
    );
    const rekey = sessionPath('teammate-scratch', 'resource');
    expect((await multipart(teammate, 'POST', rekey, { newResourceId: 'owner' })).status).toBe(404);
    const allowed = await multipart(teammate, 'POST', rekey, { newResourceId: FACTORY_ID });
    await expect(allowed.json()).resolves.toEqual({ reached: true, body: { newResourceId: FACTORY_ID } });
  });

  it('guards get-or-create by the session and resource it names, leaving the body readable', async () => {
    const create = '/api/agent-controller/code/sessions';
    expect((await post(teammate, create, { sessionId: PRIVATE_ID, resourceId: 'teammate' })).status).toBe(404);
    expect((await post(teammate, create, { resourceId: PRIVATE_ID })).status).toBe(404);
    expect((await post(teammate, create, { sessionId: 'new-session', resourceId: 'owner' })).status).toBe(404);
    expect((await post(teammate, create, { sessionId: 'new-session', resourceId: FACTORY_ID })).status).toBe(200);
    expect((await post(outsider, create, { sessionId: 'new-session', resourceId: FACTORY_ID })).status).toBe(404);

    const allowed = await post(owner, create, { sessionId: PRIVATE_ID, resourceId: 'owner' });
    expect(allowed.status).toBe(200);
    await expect(allowed.json()).resolves.toEqual({
      reached: true,
      body: { sessionId: PRIVATE_ID, resourceId: 'owner' },
    });
  });

  it('guards memory-settings routes by the session they name', async () => {
    expect((await teammate.request(`/web/config/om?sessionId=${PRIVATE_ID}`)).status).toBe(404);
    expect((await owner.request(`/web/config/om?sessionId=${PRIVATE_ID}`)).status).toBe(200);
    expect((await teammate.request('/web/config/om')).status).toBe(200);
    expect(
      (await post(teammate, '/web/config/om/observer/model', { sessionId: PRIVATE_ID, modelId: 'x' })).status,
    ).toBe(404);
    const allowed = await post(owner, '/web/config/om/observer/model', { sessionId: PRIVATE_ID, modelId: 'x' });
    expect(allowed.status).toBe(200);
    await expect(allowed.json()).resolves.toMatchObject({ body: { modelId: 'x' } });
  });

  it('denies a signed-out caller addressing a session', async () => {
    expect((await buildApp().request(sessionPath(PRIVATE_ID, 'stream'))).status).toBe(404);
  });

  it('passes everything through when auth is disabled', async () => {
    const open = buildApp(undefined, { authEnabled: false });
    expect((await open.request(sessionPath(PRIVATE_ID, 'stream'))).status).toBe(200);
    expect((await open.request('/api/memory/threads?resourceId=owner')).status).toBe(200);
  });

  it("refuses to re-key a session onto another person's resource", async () => {
    const path = sessionPath('teammate-scratch', 'resource');
    expect((await post(teammate, path, { newResourceId: 'owner' })).status).toBe(404);
    expect((await post(teammate, path, { newResourceId: LEGACY_PRIVATE_ID })).status).toBe(404);
    expect((await post(outsider, path, { newResourceId: FACTORY_ID })).status).toBe(404);

    const shared = await post(teammate, path, { newResourceId: FACTORY_ID });
    await expect(shared.json()).resolves.toEqual({ reached: true, body: { newResourceId: FACTORY_ID } });
    expect((await post(teammate, path, { newResourceId: 'teammate' })).status).toBe(200);
  });

  it("404s memory routes naming another person's resource or a private session's own id", async () => {
    expect((await teammate.request('/api/memory/threads?resourceId=owner')).status).toBe(404);
    expect((await teammate.request(`/api/memory/threads/t-1?resourceId=${LEGACY_PRIVATE_ID}`)).status).toBe(404);
    expect((await post(teammate, '/api/memory/threads', { resourceId: 'owner' })).status).toBe(404);
    expect((await outsider.request(`/api/memory/threads?resourceId=${FACTORY_ID}`)).status).toBe(404);

    const own = await owner.request('/api/memory/threads?resourceId=owner');
    await expect(own.json()).resolves.toEqual({ reached: true, bound: 'owner' });
    const factory = await teammate.request(`/api/memory/threads?resourceId=${FACTORY_ID}`);
    await expect(factory.json()).resolves.toEqual({ reached: true, bound: FACTORY_ID });
  });

  it('binds memory requests without a resourceId to the caller, so a bare threadId cannot reach another resource', async () => {
    const res = await teammate.request('/api/memory/threads/t-1');
    await expect(res.json()).resolves.toEqual({ reached: true, bound: 'teammate' });
  });

  it('rejects a query and body naming different sessions or resources, since handlers may read either', async () => {
    const om = `/web/config/om/observer/model?sessionId=${SHARED_ID}`;
    expect((await post(teammate, om, { sessionId: PRIVATE_ID, modelId: 'x' })).status).toBe(400);
    const memory = `/api/memory/threads?resourceId=${FACTORY_ID}`;
    expect((await post(teammate, memory, { resourceId: 'owner' })).status).toBe(400);
    // Both resources reachable by the caller still conflict: the bound resource must be unambiguous.
    expect((await post(owner, memory, { resourceId: 'owner' })).status).toBe(400);

    const same = await post(owner, '/api/memory/threads?resourceId=owner', { resourceId: 'owner' });
    await expect(same.json()).resolves.toEqual({ reached: true, bound: 'owner' });
  });

  it('hides runs on resources the caller cannot reach from the active-runs list', async () => {
    const runIds = async (app: Hono) =>
      (
        (await (await app.request('/api/agent-controller/code/active-runs')).json()) as { runs: { runId: string }[] }
      ).runs.map(run => run.runId);

    expect(await runIds(teammate)).toEqual(['run-factory', 'run-teammate']);
    expect(await runIds(owner)).toEqual(['run-owner', 'run-factory', 'run-legacy']);
    expect(await runIds(outsider)).toEqual([]);
  });

  it("hides other people's Slack DM and channel runs, and still shows the sender their own DM run", async () => {
    const path = '/api/agent-controller/code/active-runs';
    const res = await teammate.request(path);
    expect(res.status).toBe(200);
    const { runs } = (await res.json()) as { runs: { runId: string }[] };
    expect(runs.map(run => run.runId)).toEqual(['run-factory', 'run-teammate']);

    const sender = buildApp({ workosId: 'user_01KN7GDHE5MMQ23SRB1XHFX2EJ', organizationId: 'org-1' });
    const own = (await (await sender.request(path)).json()) as { runs: { runId: string }[] };
    expect(own.runs.map(run => run.runId)).toEqual(['run-factory', 'run-slack-dm']);
  });

  it("answers 404 for another person's user id without asking the Factory store about it", async () => {
    expect((await teammate.request('/api/memory/threads?resourceId=owner')).status).toBe(404);
    expect((await post(teammate, '/api/agent-controller/code/sessions', { resourceId: 'owner' })).status).toBe(404);
  });

  it('drops a run whose resource cannot be checked instead of failing the whole active-runs list', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const res = await owner.request('/api/agent-controller/code/active-runs?broken=1');
      expect(res.status).toBe(200);
      const { runs } = (await res.json()) as { runs: { runId: string }[] };
      expect(runs.map(run => run.runId)).toEqual(['run-owner', 'run-factory', 'run-legacy']);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('[Factory Sessions]'),
        expect.objectContaining({ resourceId: BROKEN_FACTORY_ID, error: expect.any(Error) }),
      );
    } finally {
      warn.mockRestore();
    }
  });
});

describe('createReservedNotificationSourceGuard', () => {
  const notifications = '/api/agent-controller/code/sessions/session-1/notifications';
  const guarded = () => {
    const app = new Hono();
    app.use('*', createReservedNotificationSourceGuard());
    // Echoes the body the way the Mastra server adapter reads it, proving the guard left it readable.
    app.post('/api/agent-controller/:controllerId/sessions/:sessionId/notifications', async c => {
      const request = c.req.raw.clone();
      const body = c.req.header('content-type')?.includes('multipart/form-data')
        ? Object.fromEntries(await request.formData())
        : JSON.parse(await request.text());
      return c.json({ reached: true, body });
    });
    return app;
  };
  const forged = { kind: 'message', summary: 'hi', attributes: { 'from-session': 'victim' } };

  it('refuses a factory-session notification sent as JSON or as a form', async () => {
    const app = guarded();
    for (const response of [
      await post(app, notifications, { ...forged, source: 'factory-session' }),
      await multipart(app, 'POST', notifications, { ...forged, source: 'factory-session' }),
    ]) {
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        error: "Only Factory's messaging tools can send factory-session notifications",
      });
    }
  });

  // Stores match `source` exactly, so these never reach the rate check as Factory session messages.
  it.each(['github', ' factory-session', 'Factory-Session'])(
    'passes a notification with source %j through, body intact',
    async source => {
      const response = await post(guarded(), notifications, { ...forged, source });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ reached: true, body: { ...forged, source } });
    },
  );
});
