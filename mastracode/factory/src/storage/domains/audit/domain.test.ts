import { RequestContext } from '@mastra/core/request-context';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeRouteAuth, mountApiRoutes } from '../../../routes/test-utils.js';
import { createFactoryStorageForTests } from '../../test-utils.js';
import type { AuditDomainOptions } from './domain.js';
import { AuditDomain } from './domain.js';

function auditDomain(
  seed: Awaited<ReturnType<typeof createFactoryStorageForTests>>,
  options?: Partial<AuditDomainOptions>,
) {
  return new AuditDomain({
    auth: fakeRouteAuth(),
    audit: seed.audit,
    projects: seed.projects,
    ...options,
  });
}

/** A request context for an agent turn of `session-1` on `thread-1` whose session state is `state`. */
function agentRequestContext(state: { factoryProjectId?: string; projectRepositoryId?: string }) {
  const requestContext = new RequestContext();
  requestContext.set('controller', {
    sessionId: 'session-1',
    threadId: 'thread-1',
    session: { modeId: 'build', modelId: '' },
    getState: () => state,
  });
  return requestContext;
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('AuditDomain', () => {
  it('persists and mirrors concurrent retries once while keeping distinct actions and tenants', async () => {
    const seed = await createFactoryStorageForTests();
    const mirror = vi.fn(async () => undefined);
    const first = auditDomain(seed, { sinks: [{ id: 'mirror', audit: mirror }] });
    const second = auditDomain(seed, { sinks: [{ id: 'mirror', audit: mirror }] });
    const input = {
      orgId: 'org-1',
      factoryProjectId: 'project-1',
      actorId: 'user-1',
      action: 'factory.run.started' as const,
      targets: [{ type: 'work_item', id: 'item-1' }],
      idempotencyKey: 'kickoff-1',
    };
    const [original, duplicate] = await Promise.all([first.record(input), second.record(input)]);
    expect(original).not.toBeNull();
    expect(duplicate?.id).toBe(original?.id);
    await first.record(input);
    await vi.waitFor(() => expect(mirror).toHaveBeenCalledTimes(1));
    expect((await seed.audit.list({ orgId: 'org-1' })).events).toHaveLength(1);

    await first.record({ ...input, action: 'factory.run.ended' });
    await first.record({ ...input, orgId: 'org-2' });
    await first.record({ ...input, factoryProjectId: 'project-2' });
    await vi.waitFor(() => expect(mirror).toHaveBeenCalledTimes(4));
  });

  it('records locally before notifying configured sinks', async () => {
    const seed = await createFactoryStorageForTests();
    const audit = vi.fn(async () => undefined);
    const domain = auditDomain(seed, { sinks: [{ id: 'mirror', audit }] });

    const row = await domain.record({
      orgId: 'org-1',
      actorId: 'user-1',
      action: 'factory.work_item.created',
      targets: [{ type: 'work_item', id: 'wi-1' }],
    });

    expect(row).not.toBeNull();
    await vi.waitFor(() => expect(audit).toHaveBeenCalledWith({ event: row }));
    expect((await seed.audit.list({ orgId: 'org-1' })).events).toHaveLength(1);
  });

  it('isolates sink failures and continues notifying other sinks', async () => {
    const seed = await createFactoryStorageForTests();
    const good = vi.fn(async () => undefined);
    const domain = auditDomain(seed, {
      sinks: [
        { id: 'bad', audit: async () => Promise.reject(new Error('down')) },
        { id: 'good', audit: good },
      ],
    });

    await expect(
      domain.record({ orgId: 'org-1', actorId: 'user-1', action: 'test', targets: [] }),
    ).resolves.not.toBeNull();
    await vi.waitFor(() => expect(good).toHaveBeenCalledTimes(1));
    await vi.waitFor(() =>
      expect(console.warn).toHaveBeenCalledWith('[Audit] Audit integration failed', expect.anything()),
    );
  });

  it('does not notify sinks when local persistence fails', async () => {
    const seed = await createFactoryStorageForTests();
    const audit = vi.fn(async () => undefined);
    vi.spyOn(seed.audit, 'record').mockRejectedValueOnce(new Error('db down'));
    const domain = auditDomain(seed, { sinks: [{ id: 'mirror', audit }] });

    await expect(domain.record({ orgId: 'org-1', actorId: 'user-1', action: 'test', targets: [] })).resolves.toBeNull();
    expect(audit).not.toHaveBeenCalled();
  });

  it('rejects duplicate or empty sink ids', async () => {
    const seed = await createFactoryStorageForTests();
    expect(() => auditDomain(seed, { sinks: [{ id: '' }] })).toThrow('Audit integration id must not be empty');
    expect(() => auditDomain(seed, { sinks: [{ id: 'a' }, { id: 'a' }] })).toThrow(
      "Duplicate audit integration id 'a'",
    );
  });

  it('resolves request actor and context when emitting a human event', async () => {
    const seed = await createFactoryStorageForTests();
    const domain = auditDomain(seed);
    const app = new Hono();
    app.post('/emit', async c => {
      c.set('factoryAuthUser' as never, { workosId: 'user-1', organizationId: 'org-1' } as never);
      await domain.emit({
        context: c,
        input: {
          action: 'test',
          factoryProjectId: 'project-1',
          projectRepositoryId: 'project-repository-1',
          targets: [],
        },
      });
      return c.json({ ok: true });
    });

    await app.request('/emit', {
      method: 'POST',
      headers: { 'x-forwarded-for': '10.0.0.1, 10.0.0.2', 'user-agent': 'vitest' },
    });

    const [event] = (await seed.audit.list({ orgId: 'org-1' })).events;
    expect(event).toMatchObject({
      actorId: 'user-1',
      factoryProjectId: 'project-1',
      projectRepositoryId: 'project-repository-1',
      context: { location: '10.0.0.1', userAgent: 'vitest' },
    });
  });

  it('records the active model on agent events when available', async () => {
    const seed = await createFactoryStorageForTests();
    const domain = auditDomain(seed, {
      agentTenant: () => ({ orgId: 'org-1', userId: 'user-1' }),
    });
    const requestContext = new RequestContext();
    requestContext.set('controller', {
      threadId: 'thread-1',
      session: { modeId: 'review', modelId: 'anthropic/claude-sonnet-4-5' },
      getState: () => ({ factoryProjectId: 'project-1' }),
    });

    await domain.emitAgent({
      requestContext,
      input: {
        action: 'factory.agent.commit',
        targets: [{ type: 'worktree', id: '/tmp/worktree' }],
      },
    });

    const [event] = (await seed.audit.list({ orgId: 'org-1' })).events;
    expect(event).toMatchObject({
      actorId: 'agent:thread-1',
      actorType: 'agent',
      metadata: { startedBy: 'user-1', modelId: 'anthropic/claude-sonnet-4-5' },
    });
  });

  const realRow = { orgId: 'org-1', factoryProjectId: 'project-real', projectRepositoryId: 'repo-link-real' };
  it.each([
    {
      name: 'files a forged state project under the session row project',
      state: { factoryProjectId: 'project-forged', projectRepositoryId: 'repo-link-forged' },
      row: realRow,
      recorded: { factoryProjectId: 'project-real', projectRepositoryId: 'repo-link-real' },
    },
    {
      name: 'restores the project of a session rebuilt without one from the session row',
      state: {},
      row: realRow,
      recorded: { factoryProjectId: 'project-real', projectRepositoryId: 'repo-link-real' },
    },
    {
      name: 'keeps the state project when the session has no row',
      state: { factoryProjectId: 'project-state', projectRepositoryId: 'repo-link-state' },
      row: null,
      recorded: { factoryProjectId: 'project-state', projectRepositoryId: 'repo-link-state' },
    },
    {
      name: 'records nothing when the session row belongs to another organization',
      state: { factoryProjectId: 'project-state' },
      row: { ...realRow, orgId: 'org-2' },
      recorded: null,
    },
    {
      name: 'records nothing when the session row has no project',
      state: { factoryProjectId: 'project-forged', projectRepositoryId: 'repo-link-forged' },
      row: { ...realRow, factoryProjectId: null },
      recorded: null,
    },
    {
      name: 'records nothing when the session row cannot be read',
      state: { factoryProjectId: 'project-forged' },
      row: new Error('db down'),
      recorded: null,
    },
  ])('$name', async ({ state, row, recorded }) => {
    const seed = await createFactoryStorageForTests();
    const domain = auditDomain(seed, {
      agentTenant: () => ({ orgId: 'org-1', userId: 'user-1' }),
      sessions: {
        getBySessionId: async sessionId => {
          if (row instanceof Error) throw row;
          return sessionId === 'session-1' ? row : null;
        },
      },
    });

    await domain.emitAgent({
      requestContext: agentRequestContext(state),
      input: { action: 'factory.agent.commit', targets: [{ type: 'worktree', id: '/tmp/worktree' }] },
    });

    const { events } = await seed.audit.list({ orgId: 'org-1' });
    expect(
      events.map(({ factoryProjectId, projectRepositoryId }) => ({ factoryProjectId, projectRepositoryId })),
    ).toEqual(recorded ? [recorded] : []);
  });

  it('serves exactly the project audit route', async () => {
    const seed = await createFactoryStorageForTests();
    expect(
      auditDomain(seed)
        .routes()
        .map(item => item.path),
    ).toEqual(['/web/factory/projects/:id/audit']);
  });

  it('guards project audit routes by auth, organization, and project ownership', async () => {
    const seed = await createFactoryStorageForTests();
    const project = await seed.projects.create({
      orgId: 'other-org',
      userId: 'user-1',
      input: { name: 'Other project' },
    });
    const buildApp = (domain: AuditDomain, user?: { workosId: string; organizationId?: string }) => {
      const app = new Hono();
      app.use('*', async (c, next) => {
        if (user) c.set('factoryAuthUser' as never, user as never);
        await next();
      });
      mountApiRoutes(app as never, domain.routes());
      return app;
    };
    const domain = auditDomain(seed);

    expect((await buildApp(domain).request(`/web/factory/projects/${project.id}/audit`)).status).toBe(401);
    expect(
      (await buildApp(domain, { workosId: 'user-1' }).request(`/web/factory/projects/${project.id}/audit`)).status,
    ).toBe(403);
    expect(
      (
        await buildApp(domain, { workosId: 'user-1', organizationId: 'org-1' }).request(
          '/web/factory/projects/not-a-uuid/audit',
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await buildApp(domain, { workosId: 'user-1', organizationId: 'org-1' }).request(
          `/web/factory/projects/${project.id}/audit`,
        )
      ).status,
    ).toBe(404);
  });

  it('serves the audit trail of only the projects its project lookup finds', async () => {
    const seed = await createFactoryStorageForTests();
    const create = (name: string) => seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name } });
    const served = await create('Served project');
    const hidden = await create('Hidden project');
    // A host such as Mastra Platform serves one project's Factory from a database other projects share.
    const domain = auditDomain(seed, {
      projects: {
        ensureReady: () => seed.projects.ensureReady(),
        get: async args => (args.id === served.id ? seed.projects.get(args) : null),
      },
    });
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('factoryAuthUser' as never, { workosId: 'user-1', organizationId: 'org-1' } as never);
      await next();
    });
    mountApiRoutes(app as never, domain.routes());

    expect((await app.request(`/web/factory/projects/${served.id}/audit`)).status).toBe(200);
    expect((await app.request(`/web/factory/projects/${hidden.id}/audit`)).status).toBe(404);
  });

  it('enriches audit actors with resolvable user profiles', async () => {
    const seed = await createFactoryStorageForTests();
    const project = await seed.projects.create({
      orgId: 'org-1',
      userId: 'user-1',
      input: { name: 'Acme project' },
    });
    const getUser = vi.fn(async (userId: string) => ({
      id: userId,
      name: userId === 'user-1' ? 'Ada Lovelace' : 'Grace Hopper',
      avatarUrl: `https://avatars.example/${userId}.png`,
    }));
    const domain = auditDomain(seed, {
      users: { getUser },
    });
    await domain.record({
      orgId: 'org-1',
      actorId: 'user-1',
      action: 'factory.work_item.updated',
      targets: [{ type: 'work_item', id: 'item-1', name: 'Fix login' }],
      factoryProjectId: project.id,
    });
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('factoryAuthUser' as never, { workosId: 'user-1', organizationId: 'org-1' } as never);
      await next();
    });
    mountApiRoutes(app as never, domain.routes());

    const response = await app.request(
      `/web/factory/projects/${project.id}/audit?actorIds=user-2,factory-rule-dispatcher`,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      actors: {
        'user-1': {
          id: 'user-1',
          name: 'Ada Lovelace',
          avatarUrl: 'https://avatars.example/user-1.png',
        },
        'user-2': {
          id: 'user-2',
          name: 'Grace Hopper',
          avatarUrl: 'https://avatars.example/user-2.png',
        },
      },
    });
    expect(getUser.mock.calls.flat()).toEqual(expect.arrayContaining(['user-1', 'user-2']));
    expect(getUser).not.toHaveBeenCalledWith('factory-rule-dispatcher');
  });

  it('captures the acting user profile in emitted metadata for later resolution', async () => {
    const seed = await createFactoryStorageForTests();
    const domain = auditDomain(seed);
    const app = new Hono();
    app.post('/emit', async c => {
      c.set(
        'factoryAuthUser' as never,
        {
          workosId: 'user-1',
          organizationId: 'org-1',
          name: 'Ada Lovelace',
          avatarUrl: 'https://avatars.example/ada.png',
        } as never,
      );
      await domain.emit({
        context: c,
        input: { action: 'factory.work_item.updated', targets: [{ type: 'work_item', id: 'wi-1' }] },
      });
      return c.json({ ok: true });
    });

    await app.request('/emit', { method: 'POST' });

    const [event] = (await seed.audit.list({ orgId: 'org-1' })).events;
    expect(event?.metadata).toMatchObject({
      __actorProfile: { name: 'Ada Lovelace', avatarUrl: 'https://avatars.example/ada.png' },
    });
  });

  it('prefers actor profiles stamped in event metadata over the user provider', async () => {
    const seed = await createFactoryStorageForTests();
    const project = await seed.projects.create({
      orgId: 'org-1',
      userId: 'user-1',
      input: { name: 'Acme project' },
    });
    const getUser = vi.fn(async () => null);
    const domain = auditDomain(seed, { users: { getUser } });
    await domain.record({
      orgId: 'org-1',
      actorId: 'user-1',
      action: 'factory.work_item.updated',
      targets: [{ type: 'work_item', id: 'item-1', name: 'Fix login' }],
      factoryProjectId: project.id,
      metadata: {
        __actorProfile: { name: 'Ada Lovelace', avatarUrl: 'https://avatars.example/ada.png' },
      },
    });
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('factoryAuthUser' as never, { workosId: 'user-1', organizationId: 'org-1' } as never);
      await next();
    });
    mountApiRoutes(app as never, domain.routes());

    const response = await app.request(`/web/factory/projects/${project.id}/audit`);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      actors: {
        'user-1': {
          id: 'user-1',
          name: 'Ada Lovelace',
          avatarUrl: 'https://avatars.example/ada.png',
        },
      },
    });
    expect(getUser).not.toHaveBeenCalled();
  });

  it('normalizes project audit filters before listing', async () => {
    const seed = await createFactoryStorageForTests();
    const project = await seed.projects.create({
      orgId: 'org-1',
      userId: 'user-1',
      input: { name: 'Acme project' },
    });
    const domain = auditDomain(seed);
    const list = vi.spyOn(domain, 'list').mockResolvedValue({ events: [], nextCursor: undefined });
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('factoryAuthUser' as never, { workosId: 'user-1', organizationId: 'org-1' } as never);
      await next();
    });
    mountApiRoutes(app as never, domain.routes());
    const query = new URLSearchParams({
      namespaces: 'run, git,worktree,',
      actor: 'user-2',
      before: '2026-07-15T00:00:00.000Z_event-9',
      limit: '25',
    });

    expect((await app.request(`/web/factory/projects/${project.id}/audit?${query}`)).status).toBe(200);
    expect(list).toHaveBeenCalledWith({
      orgId: 'org-1',
      factoryProjectId: project.id,
      actions: [
        'factory.run.started',
        'factory.run.ended',
        'factory.run.approved',
        'factory.run.dismissed',
        'factory.run.retry',
        'factory.run.queued',
        'factory.run.rejected',
        'factory.git.commit',
        'factory.git.push',
        'factory.git.pr_opened',
      ],
      actorId: 'user-2',
      before: '2026-07-15T00:00:00.000Z_event-9',
      limit: 25,
    });

    const unknown = await app.request(`/web/factory/projects/${project.id}/audit?namespaces=worktree`);
    expect(unknown.status).toBe(400);
    expect(list).toHaveBeenCalledTimes(1);

    await app.request(`/web/factory/projects/${project.id}/audit?limit=lots`);
    expect(list.mock.calls[1]?.[0].limit).toBeUndefined();
  });

  it('narrows to the requested registry actions and never falls back to an unfiltered page', async () => {
    const seed = await createFactoryStorageForTests();
    const project = await seed.projects.create({
      orgId: 'org-1',
      userId: 'user-1',
      input: { name: 'Acme project' },
    });
    const domain = auditDomain(seed);
    const list = vi.spyOn(domain, 'list').mockResolvedValue({ events: [], nextCursor: undefined });
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('factoryAuthUser' as never, { workosId: 'user-1', organizationId: 'org-1' } as never);
      await next();
    });
    mountApiRoutes(app as never, domain.routes());
    const audit = (query: Record<string, string>) =>
      app.request(`/web/factory/projects/${project.id}/audit?${new URLSearchParams(query)}`);

    expect((await audit({ actions: 'factory.run.started, factory.run.bogus' })).status).toBe(200);
    expect(list.mock.calls[0]?.[0].actions).toEqual(['factory.run.started']);

    expect((await audit({ actions: 'factory.run.started,factory.git.push', namespaces: 'run' })).status).toBe(200);
    expect(list.mock.calls[1]?.[0].actions).toEqual(['factory.run.started']);

    const unknown = await audit({ actions: 'factory.run.bogus' });
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toEqual({ error: 'unknown_actions' });
    expect((await audit({ actions: 'factory.git.push', namespaces: 'run' })).status).toBe(400);
    expect(list).toHaveBeenCalledTimes(2);
  });
});
