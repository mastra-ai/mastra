import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { FactorySandbox } from '@mastra/core/workspace';
import type { FactorySandboxBuilds, FactorySandboxContext } from '@mastra/core/workspace';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import { boardDefinitionOf } from '../boards/stored-board.js';
import { workBoard } from '../boards/work.js';
import { EnvironmentBuildRunner } from '../environment/build-runner.js';
import { scheduleIdFor } from '../environment/build-schedule.js';
import { ENVIRONMENT_BUILD_WORKFLOW_ID } from '../environment/build-workflow.js';
import { IntakeSweep } from '../integrations/intake-sweep-workflow.js';
import type { FactoryStorageTestSeed } from '../storage/test-utils.js';
import { createFactoryStorageForTests } from '../storage/test-utils.js';
import { FACTORY_ROUTE_CONTRACTS } from './contracts.js';
import { ProjectRoutes } from './projects.js';
import { fakeRouteAuth, mountApiRoutes } from './test-utils.js';

vi.mock('../integrations/github/commits.js', () => ({ getBranchHead: vi.fn(async () => 'f'.repeat(40)) }));

const projectRoutes = (
  seed: FactoryStorageTestSeed,
  versionControlIntegrationIds?: string[],
  sessionRetirement?: ConstructorParameters<typeof ProjectRoutes>[0]['sessionRetirement'],
  resolveRepository?: ConstructorParameters<typeof ProjectRoutes>[0]['resolveRepository'],
  overrides?: Partial<ConstructorParameters<typeof ProjectRoutes>[0]>,
) =>
  new ProjectRoutes({
    auth: fakeRouteAuth(),
    projects: seed.projects,
    sourceControl: seed.sourceControl,
    versionControlIntegrationIds,
    sessionRetirement,
    resolveRepository,
    ...overrides,
  }).routes();

describe('ProjectRoutes', () => {
  it('creates, lists, reads, updates, and deletes a project without integrations', async () => {
    const seed = await createFactoryStorageForTests();
    const app = new Hono();
    app.use('*', async (context, next) => {
      context.set('factoryAuthUser' as never, { workosId: 'user-1', organizationId: 'org-1' } as never);
      await next();
    });
    mountApiRoutes(app as never, projectRoutes(seed));

    const createdResponse = await app.request('/web/factory/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: ' Platform ', description: ' Core services ' }),
    });
    expect(createdResponse.status).toBe(201);
    const created = (await createdResponse.json()) as {
      project: { id: string; name: string; description: string; modelScope: string };
    };
    expect(created.project).toMatchObject({ name: 'Platform', description: 'Core services', modelScope: 'hybrid' });

    const listed = (await (await app.request('/web/factory/projects')).json()) as { projects: Array<{ id: string }> };
    expect(listed.projects.map(project => project.id)).toEqual([created.project.id]);
    expect((await app.request(`/web/factory/projects/${created.project.id}`)).status).toBe(200);

    const updatedResponse = await app.request(`/web/factory/projects/${created.project.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Platform engineering',
        description: null,
        modelScope: 'user',
      }),
    });
    expect(updatedResponse.status).toBe(200);
    expect((await updatedResponse.json()) as unknown).toMatchObject({
      project: { name: 'Platform engineering', description: null, modelScope: 'user' },
    });

    expect((await app.request(`/web/factory/projects/${created.project.id}`, { method: 'DELETE' })).status).toBe(204);
    expect((await app.request(`/web/factory/projects/${created.project.id}`)).status).toBe(404);
  });

  it("still creates an organization's second project, warning once per process that it is deprecated", async () => {
    vi.resetModules();
    const { ProjectRoutes: FreshProjectRoutes } = await import('./projects.js');
    const seed = await createFactoryStorageForTests();
    const app = new Hono();
    app.use('*', async (context, next) => {
      const organizationId = context.req.header('x-org') ?? 'org-1';
      context.set('factoryAuthUser' as never, { workosId: 'user-1', organizationId } as never);
      await next();
    });
    mountApiRoutes(
      app as never,
      new FreshProjectRoutes({
        auth: fakeRouteAuth(),
        projects: seed.projects,
        sourceControl: seed.sourceControl,
      }).routes(),
    );
    const create = (name: string, org = 'org-1') =>
      app.request('/web/factory/projects', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-org': org },
        body: JSON.stringify({ name }),
      });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const deprecations = () =>
      warn.mock.calls.filter(([message]) => String(message).includes('more than one Factory project'));

    try {
      expect((await create('Platform')).status).toBe(201);
      expect((await create('Acme', 'org-2')).status).toBe(201);
      expect(deprecations()).toEqual([]);

      expect((await create('Payments')).status).toBe(201);
      expect((await create('Growth')).status).toBe(201);
      expect(deprecations()).toEqual([
        [
          '[Mastra Factory] Creating more than one Factory project in an organization is deprecated: each organization will have one Factory project. The project is still created; see the README "One project per Factory" section.',
        ],
      ]);

      const listed = (await (await app.request('/web/factory/projects')).json()) as {
        projects: Array<{ name: string }>;
      };
      expect(listed.projects.map(project => project.name).sort()).toEqual(['Growth', 'Payments', 'Platform']);
    } finally {
      warn.mockRestore();
    }
  });

  it("hands a deleted factory's Jira projects back so another factory can take all their issues", async () => {
    const seed = await createFactoryStorageForTests();
    const create = (name: string) => seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name } });
    const platform = await create('Platform');
    const payments = await create('Payments');
    const growth = await create('Growth');
    const bind = (factoryProjectId: string, labels: string[] | null) =>
      seed.intake.setSharedBinding({
        orgId: 'org-1',
        integrationId: 'jira',
        sourceId: '10000',
        factoryProjectId,
        labels,
      });
    await bind(platform.id, null);
    await bind(payments.id, ['payments']);
    const app = new Hono();
    app.use('*', async (context, next) => {
      context.set('factoryAuthUser' as never, { workosId: 'user-1', organizationId: 'org-1' } as never);
      await next();
    });
    mountApiRoutes(app as never, projectRoutes(seed, undefined, undefined, undefined, { intake: seed.intake }));

    expect((await app.request(`/web/factory/projects/${platform.id}`, { method: 'DELETE' })).status).toBe(204);

    expect(await bind(growth.id, null)).toEqual({ conflicts: [] });
    expect(
      (await seed.intake.listBindings({ orgId: 'org-1' })).map(({ factoryProjectId }) => factoryProjectId).sort(),
    ).toEqual([payments.id, growth.id].sort());
  });

  it('treats the removed slackWorkItemsEnabled setting from an old client as an unknown field', async () => {
    const seed = await createFactoryStorageForTests();
    const project = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Platform' } });
    const app = new Hono();
    app.use('*', async (context, next) => {
      context.set('factoryAuthUser' as never, { workosId: 'user-1', organizationId: 'org-1' } as never);
      await next();
    });
    mountApiRoutes(app as never, projectRoutes(seed));
    const patch = (body: unknown) =>
      app.request(`/web/factory/projects/${project.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    // Sent alone it is an empty update.
    expect((await patch({ slackWorkItemsEnabled: true })).status).toBe(400);

    // Sent with other fields it is ignored.
    const mixed = await patch({ name: 'Renamed', slackWorkItemsEnabled: true });
    expect(mixed.status).toBe(200);
    const { project: updated } = (await mixed.json()) as { project: Record<string, unknown> };
    expect(updated.name).toBe('Renamed');
    expect(updated).not.toHaveProperty('slackWorkItemsEnabled');
  });

  it('accepts and ignores the retired automation switches from an old client, and changes no board', async () => {
    const seed = await createFactoryStorageForTests();
    const project = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Platform' } });
    const scope = { orgId: 'org-1', factoryProjectId: project.id };
    await seed.boards.insertIfMissing(scope, boardDefinitionOf(workBoard), 'factory');
    const boardBefore = await seed.boards.get(scope, 'work');
    const app = new Hono();
    app.use('*', async (context, next) => {
      context.set('factoryAuthUser' as never, { workosId: 'user-1', organizationId: 'org-1' } as never);
      await next();
    });
    mountApiRoutes(app as never, projectRoutes(seed));
    const patch = (body: unknown) =>
      app.request(`/web/factory/projects/${project.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    // An old Board settings toggle still gets a 200, so it does not show an error; the board's
    // phases own automation now, so nothing is stored or returned.
    for (const field of ['autoApprovePlans', 'autoRunEnabled', 'selfReviewEnabled']) {
      const alone = await patch({ [field]: true });
      expect(alone.status, field).toBe(200);
      expect(((await alone.json()) as { project: Record<string, unknown> }).project).not.toHaveProperty(field);

      const mixed = await patch({ name: `Renamed ${field}`, [field]: true });
      expect(mixed.status, field).toBe(200);
      const { project: updated } = (await mixed.json()) as { project: Record<string, unknown> };
      expect(updated.name).toBe(`Renamed ${field}`);
      expect(updated).not.toHaveProperty(field);
    }
    expect(await seed.projects.retiredAutomationSettings({ orgId: 'org-1', id: project.id })).toEqual({
      autoRunEnabled: false,
      selfReviewEnabled: false,
    });
    expect(await seed.boards.get(scope, 'work')).toEqual(boardBefore);
  });

  it('accepts and ignores the retired reviewTestChecksEnabled switch from an old client', async () => {
    const seed = await createFactoryStorageForTests();
    const project = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Platform' } });
    const app = new Hono();
    app.use('*', async (context, next) => {
      context.set('factoryAuthUser' as never, { workosId: 'user-1', organizationId: 'org-1' } as never);
      await next();
    });
    mountApiRoutes(app as never, projectRoutes(seed));
    const patch = (body: unknown) =>
      app.request(`/web/factory/projects/${project.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    // The review skill decides whether to publish its test check, so the old toggle
    // gets a 200 and changes nothing.
    const alone = await patch({ reviewTestChecksEnabled: true });
    expect(alone.status).toBe(200);
    expect(((await alone.json()) as { project: Record<string, unknown> }).project).not.toHaveProperty(
      'reviewTestChecksEnabled',
    );

    const mixed = await patch({ name: 'Renamed', reviewTestChecksEnabled: false });
    expect(mixed.status).toBe(200);
    const { project: updated } = (await mixed.json()) as { project: Record<string, unknown> };
    expect(updated.name).toBe('Renamed');
    expect(updated).not.toHaveProperty('reviewTestChecksEnabled');
    expect(await seed.projects.get({ orgId: 'org-1', id: project.id })).not.toHaveProperty('reviewTestChecksEnabled');
  });

  it('requires an organization and scopes project access by organization', async () => {
    const seed = await createFactoryStorageForTests();
    const project = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Private' } });
    const buildApp = (user?: { workosId: string; organizationId?: string }) => {
      const app = new Hono();
      app.use('*', async (context, next) => {
        if (user) context.set('factoryAuthUser' as never, user as never);
        await next();
      });
      mountApiRoutes(app as never, projectRoutes(seed));
      return app;
    };

    expect((await buildApp().request('/web/factory/projects')).status).toBe(401);
    expect((await buildApp({ workosId: 'user-1' }).request('/web/factory/projects')).status).toBe(403);
    const otherOrg = buildApp({ workosId: 'user-2', organizationId: 'org-2' });
    expect((await otherOrg.request(`/web/factory/projects/${project.id}`)).status).toBe(404);
    expect(
      (
        await otherOrg.request(`/web/factory/projects/${project.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ modelScope: 'factory' }),
        })
      ).status,
    ).toBe(404);
  });

  it('requires an organization admin to change the model scope', async () => {
    const seed = await createFactoryStorageForTests();
    const project = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Shared' } });
    const isOrganizationAdmin = vi.fn(async () => false);
    const app = new Hono();
    app.use('*', async (context, next) => {
      context.set('factoryAuthUser' as never, { workosId: 'member', organizationId: 'org-1' } as never);
      await next();
    });
    mountApiRoutes(
      app as never,
      projectRoutes(seed, undefined, undefined, undefined, { auth: fakeRouteAuth({ isOrganizationAdmin }) }),
    );
    const patch = (body: Record<string, unknown>) =>
      app.request(`/web/factory/projects/${project.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    const denied = await patch({ modelScope: 'user' });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ error: 'forbidden' });
    expect(isOrganizationAdmin).toHaveBeenCalledWith('org-1', 'member');
    expect((await seed.projects.getById({ id: project.id }))?.modelScope).toBe('hybrid');

    expect((await patch({ name: 'Renamed' })).status).toBe(200);

    isOrganizationAdmin.mockResolvedValue(true);
    expect((await patch({ modelScope: 'user' })).status).toBe(200);
    expect((await seed.projects.getById({ id: project.id }))?.modelScope).toBe('user');

    isOrganizationAdmin.mockResolvedValue(false);
    expect((await patch({ modelScope: 'hybrid' })).status).toBe(403);
    expect((await seed.projects.getById({ id: project.id }))?.modelScope).toBe('user');

    isOrganizationAdmin.mockResolvedValue(true);
    expect((await patch({ modelScope: 'hybrid' })).status).toBe(200);
    expect((await seed.projects.getById({ id: project.id }))?.modelScope).toBe('hybrid');
  });

  it('lets a member who is not an organization admin create a Factory on its default model', async () => {
    const seed = await createFactoryStorageForTests();
    const app = new Hono();
    app.use('*', async (context, next) => {
      context.set('factoryAuthUser' as never, { workosId: 'member', organizationId: 'org-1' } as never);
      await next();
    });
    mountApiRoutes(
      app as never,
      projectRoutes(seed, undefined, undefined, undefined, {
        auth: fakeRouteAuth({ isOrganizationAdmin: async () => false }),
      }),
    );

    const created = await app.request('/web/factory/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Shared', defaultModelId: 'anthropic/claude-opus-5.5' }),
    });
    expect(created.status).toBe(201);
    const defaultPack = {
      defaultModelId: 'anthropic/claude-opus-5.5',
      defaultModelPackId: 'default',
      modelPacks: [{ id: 'default', models: [{ modelId: 'anthropic/claude-opus-5.5' }] }],
    };
    const { project } = (await created.json()) as { project: { id: string } };
    expect(project).toMatchObject(defaultPack);
    expect(await seed.projects.getById({ id: project.id })).toMatchObject(defaultPack);
  });

  it('creates a project in the requested model scope and rejects unknown scopes', async () => {
    const seed = await createFactoryStorageForTests();
    const app = new Hono();
    app.use('*', async (context, next) => {
      context.set('factoryAuthUser' as never, { workosId: 'user-1', organizationId: 'org-1' } as never);
      await next();
    });
    mountApiRoutes(app as never, projectRoutes(seed));
    const create = (body: Record<string, unknown>) =>
      app.request('/web/factory/projects', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    const created = await create({ name: 'Personal', modelScope: 'user' });
    expect(created.status).toBe(201);
    const { project } = (await created.json()) as { project: { id: string; modelScope: string } };
    expect(project.modelScope).toBe('user');
    expect((await seed.projects.getById({ id: project.id }))?.modelScope).toBe('user');

    expect((await create({ name: 'Bad', modelScope: 'org' })).status).toBe(400);
  });

  it('retires active repository sessions before destructive project deletion', async () => {
    const seed = await createFactoryStorageForTests();
    const project = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Platform' } });
    const github = seed.sourceControl.forIntegration('github');
    const installation = await github.installations.upsert({
      orgId: 'org-1',
      connectedByUserId: 'user-1',
      externalId: 'gh-1',
    });
    const repository = await github.repositories.upsert({
      orgId: 'org-1',
      input: {
        installationId: installation.id,
        externalId: 'repo-1',
        slug: 'acme/api',
        defaultBranch: 'main',
      },
    });
    const connection = await github.connections.create({
      orgId: 'org-1',
      factoryProjectId: project.id,
      installationId: installation.id,
      createdByUserId: 'user-1',
    });
    const link = await github.projectRepositories.link({
      orgId: 'org-1',
      connectionId: connection.id,
      repositoryId: repository.id,
      teardownCommand: 'pnpm local teardown',
    });
    await github.sessions.create({
      sessionId: 'session-1',
      projectRepositoryId: link.id,
      orgId: 'org-1',
      userId: 'user-1',
      branch: 'feat/x',
      baseBranch: 'main',
    });
    const retireProjectRepositorySessions = vi.fn(async () => {
      expect(await github.sessions.listByProjectRepository({ projectRepositoryId: link.id })).toHaveLength(1);
    });
    const app = new Hono();
    app.use('*', async (context, next) => {
      context.set('factoryAuthUser' as never, { workosId: 'user-1', organizationId: 'org-1' } as never);
      await next();
    });
    mountApiRoutes(app as never, projectRoutes(seed, ['github'], { retireProjectRepositorySessions } as any));

    const response = await app.request(`/web/factory/projects/${project.id}`, { method: 'DELETE' });

    expect(response.status).toBe(204);
    expect(retireProjectRepositorySessions).toHaveBeenCalledOnce();
    expect(retireProjectRepositorySessions.mock.calls[0]?.[0]).toMatchObject({
      sourceControl: { integrationId: 'github' },
      orgId: 'org-1',
      projectRepositoryId: link.id,
    });
  });

  it('rejects destructive project deletion when materialized sessions cannot be retired', async () => {
    const seed = await createFactoryStorageForTests();
    const project = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Platform' } });
    const github = seed.sourceControl.forIntegration('github');
    const installation = await github.installations.upsert({
      orgId: 'org-1',
      connectedByUserId: 'user-1',
      externalId: 'gh-1',
    });
    const repository = await github.repositories.upsert({
      orgId: 'org-1',
      input: {
        installationId: installation.id,
        externalId: 'repo-1',
        slug: 'acme/api',
        defaultBranch: 'main',
      },
    });
    const connection = await github.connections.create({
      orgId: 'org-1',
      factoryProjectId: project.id,
      installationId: installation.id,
      createdByUserId: 'user-1',
    });
    const link = await github.projectRepositories.link({
      orgId: 'org-1',
      connectionId: connection.id,
      repositoryId: repository.id,
      teardownCommand: 'pnpm local teardown',
    });
    const session = await github.sessions.create({
      sessionId: 'session-1',
      projectRepositoryId: link.id,
      orgId: 'org-1',
      userId: 'user-1',
      branch: 'feat/x',
      baseBranch: 'main',
    });
    await github.sessions.setSandbox({
      id: session.id,
      sandboxId: 'sandbox-1',
      sandboxWorkdir: '/workspace/acme/api/session-1',
    });
    const app = new Hono();
    app.use('*', async (context, next) => {
      context.set('factoryAuthUser' as never, { workosId: 'user-1', organizationId: 'org-1' } as never);
      await next();
    });
    mountApiRoutes(app as never, projectRoutes(seed, ['github']));

    const response = await app.request(`/web/factory/projects/${project.id}`, { method: 'DELETE' });

    expect(response.status).toBe(409);
    expect(await seed.projects.get({ orgId: 'org-1', id: project.id })).not.toBeNull();
    expect(await github.sessions.getBySessionId('session-1')).not.toBeNull();
  });

  it('links installations and repositories from multiple source-control providers', async () => {
    const seed = await createFactoryStorageForTests();
    const project = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Platform' } });
    const github = seed.sourceControl.forIntegration('github');
    const gitlab = seed.sourceControl.forIntegration('gitlab');
    const githubInstallation = await github.installations.upsert({
      orgId: 'org-1',
      connectedByUserId: 'user-1',
      externalId: 'gh-1',
      accountName: 'acme',
    });
    const gitlabInstallation = await gitlab.installations.upsert({
      orgId: 'org-1',
      connectedByUserId: 'user-1',
      externalId: 'gl-1',
      accountName: 'acme-group',
    });
    const resolveRepository = vi.fn(
      async ({
        orgId,
        installationId,
        externalId,
        slug,
      }: Parameters<NonNullable<ConstructorParameters<typeof ProjectRoutes>[0]['resolveRepository']>>[0]) =>
        github.repositories.upsert({
          orgId,
          input: { installationId, externalId, slug, defaultBranch: 'main' },
        }),
    );
    const gitlabRepository = await gitlab.repositories.upsert({
      orgId: 'org-1',
      input: {
        installationId: gitlabInstallation.id,
        externalId: 'repo-2',
        slug: 'acme/web',
        defaultBranch: 'trunk',
      },
    });
    const app = new Hono();
    app.use('*', async (context, next) => {
      context.set('factoryAuthUser' as never, { workosId: 'user-1', organizationId: 'org-1' } as never);
      await next();
    });
    mountApiRoutes(app as never, projectRoutes(seed, ['github', 'gitlab'], undefined, resolveRepository));

    const connect = async (integrationId: string, installationId: string) => {
      const response = await app.request(`/web/factory/projects/${project.id}/source-control-connections`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ integrationId, installationId }),
      });
      expect(response.status).toBe(201);
      return ((await response.json()) as { connection: { id: string } }).connection;
    };
    const githubConnection = await connect('github', githubInstallation.id);
    const gitlabConnection = await connect('gitlab', gitlabInstallation.id);

    const link = async (connectionId: string, repositoryId: string, branch: string) => {
      const response = await app.request(
        `/web/factory/projects/${project.id}/source-control-connections/${connectionId}/repositories`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            repositoryId,
            branch,
            setupCommand: 'pnpm install',
            teardownCommand: 'pnpm local worktree teardown',
          }),
        },
      );
      expect(response.status).toBe(201);
      return ((await response.json()) as { projectRepository: { id: string } }).projectRepository;
    };
    const githubLinkResponse = await app.request(
      `/web/factory/projects/${project.id}/source-control-connections/${githubConnection.id}/repositories`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          repository: { externalId: 'repo-1', slug: 'acme/api' },
          branch: 'release',
          setupCommand: 'pnpm install',
          teardownCommand: 'pnpm local worktree teardown',
        }),
      },
    );
    expect(githubLinkResponse.status).toBe(201);
    const githubLink = ((await githubLinkResponse.json()) as { projectRepository: { id: string } }).projectRepository;
    expect(resolveRepository).toHaveBeenCalledWith({
      integrationId: 'github',
      orgId: 'org-1',
      userId: 'user-1',
      installationId: githubInstallation.id,
      externalId: 'repo-1',
      slug: 'acme/api',
    });
    await link(gitlabConnection.id, gitlabRepository.id, 'trunk');

    const listResponse = await app.request(`/web/factory/projects/${project.id}/source-control-connections`);
    expect(listResponse.status).toBe(200);
    const listed = (await listResponse.json()) as {
      connections: Array<{ integrationId: string; repositories: Array<{ repository: { slug: string } }> }>;
    };
    expect(listed.connections.map(connection => connection.integrationId).sort()).toEqual(['github', 'gitlab']);
    expect(
      listed.connections.flatMap(connection => connection.repositories.map(link => link.repository.slug)).sort(),
    ).toEqual(['acme/api', 'acme/web']);

    const updateResponse = await app.request(`/web/factory/projects/${project.id}/repositories/${githubLink.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ branch: 'stable', setupCommand: null, teardownCommand: 'docker compose down' }),
    });
    expect(updateResponse.status).toBe(200);
    expect((await updateResponse.json()) as unknown).toMatchObject({
      projectRepository: {
        branch: 'stable',
        setupCommand: null,
        teardownCommand: 'docker compose down',
        repository: { slug: 'acme/api' },
      },
    });
  });

  it('rejects cross-organization and cross-installation project links', async () => {
    const seed = await createFactoryStorageForTests();
    const project = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Platform' } });
    const github = seed.sourceControl.forIntegration('github');
    const installation = await github.installations.upsert({
      orgId: 'org-1',
      connectedByUserId: 'user-1',
      externalId: 'gh-1',
    });
    const otherInstallation = await github.installations.upsert({
      orgId: 'org-1',
      connectedByUserId: 'user-1',
      externalId: 'gh-2',
    });
    const otherOrgInstallation = await github.installations.upsert({
      orgId: 'org-2',
      connectedByUserId: 'user-2',
      externalId: 'gh-3',
    });
    const repository = await github.repositories.upsert({
      orgId: 'org-1',
      input: {
        installationId: otherInstallation.id,
        externalId: 'repo-1',
        slug: 'acme/other',
        defaultBranch: 'main',
      },
    });
    const app = new Hono();
    app.use('*', async (context, next) => {
      context.set('factoryAuthUser' as never, { workosId: 'user-1', organizationId: 'org-1' } as never);
      await next();
    });
    mountApiRoutes(app as never, projectRoutes(seed, ['github']));

    expect(
      (
        await app.request(`/web/factory/projects/${project.id}/source-control-connections`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ integrationId: 'github', installationId: otherOrgInstallation.id }),
        })
      ).status,
    ).toBe(404);

    const connection = await github.connections.create({
      orgId: 'org-1',
      factoryProjectId: project.id,
      installationId: installation.id,
      createdByUserId: 'user-1',
    });
    expect(
      (
        await app.request(
          `/web/factory/projects/${project.id}/source-control-connections/${connection.id}/repositories`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              repositoryId: repository.id,
            }),
          },
        )
      ).status,
    ).toBe(404);
  });

  // Repro for "stuck on page loader after uninstalling + reinstalling the
  // GitHub App": when GitHub returns 404 for a known installation the factory
  // prunes the installation row (see integrations/github/routes.ts) but the
  // connection + project_repository rows are left behind pointing at the now-
  // deleted installation id. Reinstalling in GitHub does NOT resurrect that
  // installation id, so the stale connection is orphaned forever.
  //
  // The web UI hydrates every project via
  //   GET /web/factory/projects/:id/source-control-connections
  // through useFactoriesQuery. If that endpoint 500s for a single project the
  // whole query rejects and the app never leaves its page loader.
  //
  // Today, that GET throws:
  //   Error: Project source-control connection not found for this
  //   organization and integration.
  // because projects.ts iterates connections.list (which does not filter by
  // installation existence) and then calls projectRepositories.list, which
  // calls requireConnection, which throws when the installation is gone.
  it.each([
    ['notifies the repository-linked hook', () => undefined],
    [
      'still links when the repository-linked hook throws',
      () => {
        throw new Error('backlog import unavailable');
      },
    ],
  ])('%s', async (_name, behavior) => {
    const seed = await createFactoryStorageForTests();
    const project = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Platform' } });
    const github = seed.sourceControl.forIntegration('github');
    const installation = await github.installations.upsert({
      orgId: 'org-1',
      connectedByUserId: 'user-1',
      externalId: 'gh-1',
      accountName: 'acme',
    });
    const repository = await github.repositories.upsert({
      orgId: 'org-1',
      input: { installationId: installation.id, externalId: 'repo-1', slug: 'acme/api', defaultBranch: 'main' },
    });
    const onProjectRepositoryLinked = vi.fn(behavior);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const app = new Hono();
    app.use('*', async (context, next) => {
      context.set('factoryAuthUser' as never, { workosId: 'user-1', organizationId: 'org-1' } as never);
      await next();
    });
    mountApiRoutes(app as never, projectRoutes(seed, ['github'], undefined, undefined, { onProjectRepositoryLinked }));
    const connectResponse = await app.request(`/web/factory/projects/${project.id}/source-control-connections`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ integrationId: 'github', installationId: installation.id }),
    });
    const { connection } = (await connectResponse.json()) as { connection: { id: string } };

    const linkResponse = await app.request(
      `/web/factory/projects/${project.id}/source-control-connections/${connection.id}/repositories`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          repositoryId: repository.id,
          branch: 'main',
        }),
      },
    );

    expect(linkResponse.status).toBe(201);
    expect(onProjectRepositoryLinked).toHaveBeenCalledWith({
      orgId: 'org-1',
      projectRepository: expect.objectContaining({ repositoryId: repository.id, connectionId: connection.id }),
    });
    warn.mockRestore();
  });

  it('rolls back a repository link when backlog persistence fails and accepts the same retry', async () => {
    const seed = await createFactoryStorageForTests();
    await seed.intake.saveConfig({ orgId: 'org-1', config: { github: { enabled: true, sourceIds: ['acme/web'] } } });
    const project = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Platform' } });
    const github = seed.sourceControl.forIntegration('github');
    const installation = await github.installations.upsert({
      orgId: 'org-1',
      connectedByUserId: 'user-1',
      externalId: 'gh-1',
      accountName: 'acme',
    });
    const repository = await github.repositories.upsert({
      orgId: 'org-1',
      input: { installationId: installation.id, externalId: 'repo-1', slug: 'acme/api', defaultBranch: 'main' },
    });
    const sweep = new IntakeSweep('github', seed.integrations, {
      intervals: {},
      discover: async () => [],
      execute: async () => {},
    });
    let fail = true;
    const selection = vi.spyOn(seed.intake, 'addSources');
    const persistLink = vi.fn<NonNullable<ConstructorParameters<typeof ProjectRoutes>[0]['persistLink']>>(
      async (ops, { projectRepository }) => {
        expect(selection.mock.calls.at(-1)?.[1]).toBe(ops);
        await sweep.request([projectRepository.id], ops);
        if (fail) throw new Error('queue unavailable');
      },
    );
    const app = new Hono();
    app.use('*', async (context, next) => {
      context.set('factoryAuthUser' as never, { workosId: 'user-1', organizationId: 'org-1' } as never);
      await next();
    });
    mountApiRoutes(
      app as never,
      projectRoutes(seed, ['github'], undefined, undefined, { intake: seed.intake, persistLink }),
    );
    const connectResponse = await app.request(`/web/factory/projects/${project.id}/source-control-connections`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ integrationId: 'github', installationId: installation.id }),
    });
    const { connection } = (await connectResponse.json()) as { connection: { id: string } };

    const link = () =>
      app.request(`/web/factory/projects/${project.id}/source-control-connections/${connection.id}/repositories`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ repositoryId: repository.id, branch: 'main' }),
      });

    expect((await link()).status).toBe(500);
    expect(await sweep.pending()).toBe(false);
    expect((await seed.intake.getConfig({ orgId: 'org-1', integrationIds: ['github'] })).github?.sourceIds).toEqual([
      'acme/web',
    ]);
    fail = false;
    expect(await github.projectRepositories.list({ orgId: 'org-1', connectionId: connection.id })).toEqual([]);
    expect((await link()).status).toBe(201);
    expect(persistLink).toHaveBeenCalledTimes(2);
    expect(await sweep.pending()).toBe(true);
    expect(await github.projectRepositories.list({ orgId: 'org-1', connectionId: connection.id })).toHaveLength(1);
  });

  it.each([
    ['brings in its issues by default', {}, ['acme/web', 'acme/api']],
    ['leaves issue intake alone when the caller opts out', { selectIntake: false }, ['acme/web']],
  ])('linking a GitHub repository %s', async (_name, options, expected) => {
    const seed = await createFactoryStorageForTests();
    await seed.intake.saveConfig({ orgId: 'org-1', config: { github: { enabled: true, sourceIds: ['acme/web'] } } });
    const project = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Platform' } });
    const github = seed.sourceControl.forIntegration('github');
    const installation = await github.installations.upsert({
      orgId: 'org-1',
      connectedByUserId: 'user-1',
      externalId: 'gh-1',
      accountName: 'acme',
    });
    const repository = await github.repositories.upsert({
      orgId: 'org-1',
      input: { installationId: installation.id, externalId: 'repo-1', slug: 'acme/api', defaultBranch: 'main' },
    });
    const app = new Hono();
    app.use('*', async (context, next) => {
      context.set('factoryAuthUser' as never, { workosId: 'user-1', organizationId: 'org-1' } as never);
      await next();
    });
    mountApiRoutes(app as never, projectRoutes(seed, ['github'], undefined, undefined, { intake: seed.intake }));
    const connectResponse = await app.request(`/web/factory/projects/${project.id}/source-control-connections`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ integrationId: 'github', installationId: installation.id }),
    });
    const { connection } = (await connectResponse.json()) as { connection: { id: string } };

    const linkResponse = await app.request(
      `/web/factory/projects/${project.id}/source-control-connections/${connection.id}/repositories`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ repositoryId: repository.id, branch: 'main', ...options }),
      },
    );

    expect(linkResponse.status).toBe(201);
    const { github: selection } = await seed.intake.getConfig({ orgId: 'org-1', integrationIds: ['github'] });
    expect(selection).toEqual({ enabled: true, sourceIds: expected });
  });

  it('does not 500 when a linked GitHub installation was pruned (uninstalled)', async () => {
    const seed = await createFactoryStorageForTests();
    const project = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Platform' } });
    const github = seed.sourceControl.forIntegration('github');
    const installation = await github.installations.upsert({
      orgId: 'org-1',
      connectedByUserId: 'user-1',
      externalId: 'gh-1',
      accountName: 'acme',
    });
    const repository = await github.repositories.upsert({
      orgId: 'org-1',
      input: {
        installationId: installation.id,
        externalId: 'repo-1',
        slug: 'acme/api',
        defaultBranch: 'main',
      },
    });

    const app = new Hono();
    app.use('*', async (context, next) => {
      context.set('factoryAuthUser' as never, { workosId: 'user-1', organizationId: 'org-1' } as never);
      await next();
    });
    mountApiRoutes(app as never, projectRoutes(seed, ['github']));

    const connectResponse = await app.request(`/web/factory/projects/${project.id}/source-control-connections`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ integrationId: 'github', installationId: installation.id }),
    });
    expect(connectResponse.status).toBe(201);
    const { connection } = (await connectResponse.json()) as { connection: { id: string } };

    const linkResponse = await app.request(
      `/web/factory/projects/${project.id}/source-control-connections/${connection.id}/repositories`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          repositoryId: repository.id,
          branch: 'main',
        }),
      },
    );
    expect(linkResponse.status).toBe(201);

    // Sanity: hydration works before the app is uninstalled.
    const healthy = await app.request(`/web/factory/projects/${project.id}/source-control-connections`);
    expect(healthy.status).toBe(200);

    // Simulate the pruning that happens in integrations/github/routes.ts when
    // GitHub returns 404 for the installation (i.e. the user uninstalled the
    // GitHub App from their org/account).
    await github.installations.delete({ orgId: 'org-1', id: installation.id });

    // This is the request the web UI fires on every page load. It must not
    // 500, or useFactoriesQuery rejects and the page hangs on the loader.
    const stale = await app.request(`/web/factory/projects/${project.id}/source-control-connections`);
    expect(stale.status).toBe(200);
    const staleBody = (await stale.json()) as { connections: Array<{ id: string }> };
    // Orphaned connection is either omitted or returned in a
    // needs-reconnect shape — either is fine, but the request MUST succeed.
    expect(Array.isArray(staleBody.connections)).toBe(true);

    const list = await app.request('/web/factory/projects');
    expect(list.status).toBe(200);
    expect(await list.json()).toMatchObject({ projects: [{ id: project.id, repositories: [] }] });
  });

  describe('repositories in the project list', () => {
    async function factoriesWithRepositories(factoryCount: number) {
      const seed = await createFactoryStorageForTests();
      const github = seed.sourceControl.forIntegration('github');
      const gitlab = seed.sourceControl.forIntegration('gitlab');
      const githubInstallation = await github.installations.upsert({
        orgId: 'org-1',
        connectedByUserId: 'user-1',
        externalId: 'gh-1',
      });
      const gitlabInstallation = await gitlab.installations.upsert({
        orgId: 'org-1',
        connectedByUserId: 'user-1',
        externalId: 'gl-1',
      });
      const factories = [];
      for (let index = 0; index < factoryCount; index++) {
        const project = await seed.projects.create({
          orgId: 'org-1',
          userId: 'user-1',
          input: { name: `Factory ${index}` },
        });
        const links = [];
        for (const [handle, installationId, slug, branch] of [
          [github, githubInstallation.id, `acme/api-${index}`, 'release'],
          [gitlab, gitlabInstallation.id, `acme/web-${index}`, null],
        ] as const) {
          const connection = await handle.connections.create({
            orgId: 'org-1',
            factoryProjectId: project.id,
            installationId,
            createdByUserId: 'user-1',
          });
          const repository = await handle.repositories.upsert({
            orgId: 'org-1',
            input: { installationId, externalId: `${slug}-id`, slug, defaultBranch: 'main' },
          });
          const link = await handle.projectRepositories.link({
            orgId: 'org-1',
            connectionId: connection.id,
            repositoryId: repository.id,
            branch,
          });
          links.push({ connection, repository, link });
        }
        factories.push({ project, links });
      }
      const app = new Hono();
      app.use('*', async (context, next) => {
        context.set('factoryAuthUser' as never, { workosId: 'user-1', organizationId: 'org-1' } as never);
        await next();
      });
      mountApiRoutes(app as never, projectRoutes(seed, ['github', 'gitlab']));
      return { seed, app, factories };
    }

    it('lists each factory with its linked repositories and nothing about the installations', async () => {
      const { seed, app, factories } = await factoriesWithRepositories(1);
      const [{ project, links }] = factories;
      const empty = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Empty' } });
      const otherOrgGithub = seed.sourceControl.forIntegration('github');
      const otherOrgInstallation = await otherOrgGithub.installations.upsert({
        orgId: 'org-2',
        connectedByUserId: 'user-2',
        externalId: 'gh-2',
      });
      const otherOrgProject = await seed.projects.create({
        orgId: 'org-2',
        userId: 'user-2',
        input: { name: 'Other' },
      });
      const otherOrgConnection = await otherOrgGithub.connections.create({
        orgId: 'org-2',
        factoryProjectId: otherOrgProject.id,
        installationId: otherOrgInstallation.id,
        createdByUserId: 'user-2',
      });
      const otherOrgRepository = await otherOrgGithub.repositories.upsert({
        orgId: 'org-2',
        input: {
          installationId: otherOrgInstallation.id,
          externalId: 'secret',
          slug: 'rival/secret',
          defaultBranch: 'main',
        },
      });
      await otherOrgGithub.projectRepositories.link({
        orgId: 'org-2',
        connectionId: otherOrgConnection.id,
        repositoryId: otherOrgRepository.id,
      });

      const response = await app.request('/web/factory/projects');
      expect(response.status).toBe(200);
      const body = (await response.json()) as { projects: Array<{ id: string; repositories: unknown[] }> };
      expect(FACTORY_ROUTE_CONTRACTS.projectList.responseSchema.safeParse(body).success).toBe(true);
      expect(body.projects.map(({ id }) => id).sort()).toEqual([project.id, empty.id].sort());
      const [githubLink, gitlabLink] = links;
      expect(body.projects.find(({ id }) => id === project.id)?.repositories).toEqual([
        {
          projectRepositoryId: githubLink!.link.id,
          connectionId: githubLink!.connection.id,
          integrationId: 'github',
          repositoryId: githubLink!.repository.id,
          externalId: 'acme/api-0-id',
          slug: 'acme/api-0',
          defaultBranch: 'main',
          branch: 'release',
        },
        {
          projectRepositoryId: gitlabLink!.link.id,
          connectionId: gitlabLink!.connection.id,
          integrationId: 'gitlab',
          repositoryId: gitlabLink!.repository.id,
          externalId: 'acme/web-0-id',
          slug: 'acme/web-0',
          defaultBranch: 'main',
          branch: null,
        },
      ]);
      expect(body.projects.find(({ id }) => id === empty.id)?.repositories).toEqual([]);
      expect(JSON.stringify(body)).not.toContain('rival/secret');

      const connections = (await (
        await app.request(`/web/factory/projects/${project.id}/source-control-connections`)
      ).json()) as {
        connections: Array<{
          integrationId: string;
          installation: { externalId: string };
          repositories: Array<{ id: string; repository: { slug: string } | null }>;
        }>;
      };
      expect(
        connections.connections.map(connection => ({
          integrationId: connection.integrationId,
          installation: connection.installation.externalId,
          links: connection.repositories.map(link => [link.id, link.repository?.slug]),
        })),
      ).toEqual([
        { integrationId: 'github', installation: 'gh-1', links: [[githubLink!.link.id, 'acme/api-0']] },
        { integrationId: 'gitlab', installation: 'gl-1', links: [[gitlabLink!.link.id, 'acme/web-0']] },
      ]);
    });

    it('reads the same number of queries for one factory as for many', async () => {
      const queriesForProjectList = async (factoryCount: number) => {
        const { seed, app } = await factoriesWithRepositories(factoryCount);
        const findMany = vi.spyOn(seed.storage.ops, 'findMany');
        const findOne = vi.spyOn(seed.storage.ops, 'findOne');
        const response = await app.request('/web/factory/projects');
        expect(response.status).toBe(200);
        const body = (await response.json()) as { projects: Array<{ repositories: unknown[] }> };
        expect(body.projects).toHaveLength(factoryCount);
        expect(body.projects.every(({ repositories }) => repositories.length === 2)).toBe(true);
        return findMany.mock.calls.length + findOne.mock.calls.length;
      };

      const one = await queriesForProjectList(1);
      expect(await queriesForProjectList(5)).toBe(one);
    });
  });

  it('rejects invalid create and update payloads', async () => {
    const seed = await createFactoryStorageForTests();
    const app = new Hono();
    app.use('*', async (context, next) => {
      context.set('factoryAuthUser' as never, { workosId: 'user-1', organizationId: 'org-1' } as never);
      await next();
    });
    mountApiRoutes(app as never, projectRoutes(seed));

    expect(
      (
        await app.request('/web/factory/projects', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: '   ' }),
        })
      ).status,
    ).toBe(400);
    const malformed = await app.request('/web/factory/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{',
    });
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({ error: 'invalid_project' });
    expect((await app.request('/web/factory/projects/not-a-uuid')).status).toBe(404);

    const project = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Valid' } });
    expect(
      (
        await app.request(`/web/factory/projects/${project.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(400);

    const invalidScope = await app.request(`/web/factory/projects/${project.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ modelScope: 'org' }),
    });
    expect(invalidScope.status).toBe(400);
    expect(await invalidScope.json()).toEqual({ error: 'invalid_project' });
  });

  it('lets only an organization admin save model packs, sent together with a default pack that exists', async () => {
    const seed = await createFactoryStorageForTests();
    const isOrganizationAdmin = vi.fn(async () => false);
    const app = new Hono();
    app.use('*', async (context, next) => {
      context.set('factoryAuthUser' as never, { workosId: 'member', organizationId: 'org-1' } as never);
      await next();
    });
    mountApiRoutes(
      app as never,
      projectRoutes(seed, undefined, undefined, undefined, { auth: fakeRouteAuth({ isOrganizationAdmin }) }),
    );
    const project = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Valid' } });
    const patch = (body: Record<string, unknown>) =>
      app.request(`/web/factory/projects/${project.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const build = {
      id: 'build',
      name: 'Build',
      models: [
        { modelId: 'anthropic/claude-opus-5.5', thinkingLevel: 'medium' },
        { modelId: 'openai/gpt-5.6-sol', thinkingLevel: 'high' },
      ],
    };
    const packs = { modelPacks: [build], defaultModelPackId: 'build' };

    const denied = await patch(packs);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({
      error: 'forbidden',
      message: 'Organization administrator access is required to change the model packs.',
    });
    expect((await seed.projects.getById({ id: project.id }))?.modelPacks).toEqual([]);

    const deniedDefault = await patch({ defaultModelId: 'openai/gpt-5.6-sol' });
    expect(deniedDefault.status).toBe(403);
    expect(await deniedDefault.json()).toMatchObject({
      error: 'forbidden',
      message: 'Organization administrator access is required to change the default model.',
    });
    expect((await seed.projects.getById({ id: project.id }))?.defaultModelId).toBeNull();

    isOrganizationAdmin.mockResolvedValue(true);
    for (const body of [
      { modelPacks: [build] },
      { defaultModelPackId: 'build' },
      { modelPacks: [build], defaultModelPackId: 'missing' },
    ]) {
      const rejected = await patch(body);
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toEqual({ error: 'invalid_project' });
    }

    const saved = await patch(packs);
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({
      project: { ...packs, defaultModelId: 'anthropic/claude-opus-5.5', defaultThinkingLevel: 'medium' },
    });
    const read = await app.request(`/web/factory/projects/${project.id}`);
    expect(await read.json()).toMatchObject({ project: packs });

    const renamedDefault = await patch({ defaultModelId: 'openai/gpt-5.6-sol' });
    expect(await renamedDefault.json()).toMatchObject({
      project: {
        defaultModelId: 'openai/gpt-5.6-sol',
        modelPacks: [{ ...build, models: [{ modelId: 'openai/gpt-5.6-sol', thinkingLevel: 'medium' }] }],
      },
    });
  });

  describe('environment', () => {
    /** A provider with two integer settings, strict about unknown keys. */
    class StubFactorySandbox extends FactorySandbox<{ cpuCount?: number; memoryMb?: number }> {
      readonly provider = 'stub';
      readonly settings = {
        type: 'object',
        properties: {
          // A schema default is advertised to the UI and never written by factory (D8).
          cpuCount: { type: 'integer', minimum: 1, maximum: 64, default: 2 },
          memoryMb: { type: 'integer', minimum: 512 },
        },
        additionalProperties: false,
      } as const;
      create(_ctx: FactorySandboxContext) {
        throw new Error('not constructed in route tests');
      }
    }

    async function seedEnvironment(sandbox: FactorySandbox = new StubFactorySandbox()) {
      const seed = await createFactoryStorageForTests();
      const project = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Env' } });
      const github = seed.sourceControl.forIntegration('github');
      const installation = await github.installations.upsert({
        orgId: 'org-1',
        connectedByUserId: 'user-1',
        externalId: 'gh-1',
        accountName: 'acme',
      });
      const connection = await github.connections.create({
        orgId: 'org-1',
        factoryProjectId: project.id,
        installationId: installation.id,
        createdByUserId: 'user-1',
      });
      const links = [];
      for (const slug of ['acme/docs', 'acme/api', 'acme/web']) {
        const repository = await github.repositories.upsert({
          orgId: 'org-1',
          input: { installationId: installation.id, externalId: slug, slug, defaultBranch: 'main' },
        });
        links.push(
          await github.projectRepositories.link({
            orgId: 'org-1',
            connectionId: connection.id,
            repositoryId: repository.id,
            branch: 'main',
            setupCommand: 'pnpm i',
          }),
        );
      }
      const app = new Hono();
      app.use('*', async (context, next) => {
        context.set('factoryAuthUser' as never, { workosId: 'user-1', organizationId: 'org-1' } as never);
        await next();
      });
      mountApiRoutes(app as never, projectRoutes(seed, ['github'], undefined, undefined, { sandbox }));
      return { seed, project, github, links, app };
    }

    const patch = (app: Hono, projectId: string, body: unknown) =>
      app.request(`/web/factory/projects/${projectId}/environment`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    it.each([null, '/custom-workspace'])(
      'preserves the project workdir %s across source-control initialization',
      async workdir => {
        const { seed, project, app, github, links } = await seedEnvironment();
        expect((await patch(app, project.id, { sandboxWorkingDirectory: '/initial-workspace' })).status).toBe(200);
        expect((await patch(app, project.id, { sandboxWorkingDirectory: workdir })).status).toBe(200);

        for (let attempt = 0; attempt < 2; attempt += 1) {
          await seed.sourceControl.init();
          const response = await app.request(`/web/factory/projects/${project.id}/environment`);
          expect(response.status).toBe(200);
          expect(await response.json()).toMatchObject({ environment: { sandboxWorkingDirectory: workdir } });
          expect(await seed.projects.getById({ id: project.id })).toMatchObject({ sandboxWorkingDirectory: workdir });
        }
        expect(await github.projectRepositories.get({ orgId: 'org-1', id: links[0]!.id })).toMatchObject({
          branch: 'main',
        });
      },
    );

    it('reads the provider schema and empty settings with the ordered repositories, and writes settings, order and membership', async () => {
      const { seed, project, links, app, github } = await seedEnvironment();

      const read = await app.request(`/web/factory/projects/${project.id}/environment`);
      expect(read.status).toBe(200);
      const initial = (await read.json()) as { environment: Record<string, unknown> };
      expect(initial.environment).toMatchObject({
        sandbox: {
          provider: 'stub',
          settingsSchema: { type: 'object', additionalProperties: false },
          capabilities: { template: false, builds: { available: false, history: false } },
        },
        settings: {},
        sandboxWorkingDirectory: null,
        workspaceSetupCommand: null,
        activeTemplateId: null,
        activeTemplateHeads: null,
      });
      expect(
        Object.keys(
          (initial.environment.sandbox as { settingsSchema: { properties: object } }).settingsSchema.properties,
        ),
      ).toEqual(['cpuCount', 'memoryMb']);
      // An unset setting is absent from the stored document; nothing is written on read.
      expect(await seed.projects.getById({ id: project.id })).toMatchObject({ sandboxSettings: null });
      expect(
        (initial.environment.repositories as Array<Record<string, unknown>>).map(r => [
          r.slug,
          r.position,
          r.inEnvironment,
          r.lastBuildStatus,
        ]),
      ).toEqual([
        ['acme/docs', 1, true, 'unbuilt'],
        ['acme/api', 2, true, 'unbuilt'],
        ['acme/web', 3, true, 'unbuilt'],
      ]);

      const updated = await patch(app, project.id, {
        sandboxWorkingDirectory: '/home/user',
        settings: { cpuCount: 8 },
        workspaceSetupCommand: 'pnpm -r build',
        repositories: [
          { projectRepositoryId: links[2]!.id, position: 1 },
          { projectRepositoryId: links[0]!.id, position: 2, inEnvironment: false, setupCommand: null },
          { projectRepositoryId: links[1]!.id, position: 3, teardownCommand: 'docker compose down' },
        ],
      });
      expect(updated.status).toBe(200);
      const after = (await updated.json()) as { environment: Record<string, unknown> };
      expect(after.environment).toMatchObject({
        sandboxWorkingDirectory: '/home/user',
        settings: { cpuCount: 8 },
        workspaceSetupCommand: 'pnpm -r build',
      });
      expect(await seed.projects.getById({ id: project.id })).toMatchObject({ sandboxSettings: { cpuCount: 8 } });
      expect(
        (after.environment.repositories as Array<Record<string, unknown>>).map(r => [
          r.slug,
          r.position,
          r.inEnvironment,
          r.setupCommand,
          r.teardownCommand,
        ]),
      ).toEqual([
        ['acme/web', 1, true, 'pnpm i', null],
        ['acme/docs', 2, false, null, null],
        ['acme/api', 3, true, 'pnpm i', 'docker compose down'],
      ]);
      // Existing per-link fields are untouched by the environment route.
      const stored = await github.projectRepositories.get({ orgId: 'org-1', id: links[0]!.id });
      expect(stored).toMatchObject({ branch: 'main' });

      // Re-reading returns the same shape the PATCH returned.
      const reread = (await (await app.request(`/web/factory/projects/${project.id}/environment`)).json()) as unknown;
      expect(reread).toEqual(after);

      // Build-status fields in the body are ignored, not written.
      const mixed = await patch(app, project.id, {
        settings: { memoryMb: 1024 },
        repositories: [{ projectRepositoryId: links[1]!.id, inEnvironment: false, lastBuildStatus: 'failed' }],
      });
      expect(mixed.status).toBe(200);
      expect(await github.projectRepositories.get({ orgId: 'org-1', id: links[1]!.id })).toMatchObject({
        inEnvironment: false,
        lastBuildStatus: 'unbuilt',
      });

      // The patch merged onto the stored document.
      expect(await seed.projects.getById({ id: project.id })).toMatchObject({
        sandboxSettings: { cpuCount: 8, memoryMb: 1024 },
      });

      // A key the user never set is absent even though the schema declares a default for it.
      await patch(app, project.id, { settings: { cpuCount: null } });
      expect((await seed.projects.getById({ id: project.id }))?.sandboxSettings).toEqual({ memoryMb: 1024 });
      await patch(app, project.id, { settings: { cpuCount: 8 } });

      // null removes a key and hands it back to the provider default; an empty document is stored as null.
      const cleared = await patch(app, project.id, { settings: { cpuCount: null } });
      expect(cleared.status).toBe(200);
      expect(((await cleared.json()) as { environment: Record<string, unknown> }).environment).toMatchObject({
        settings: { memoryMb: 1024 },
      });
      await patch(app, project.id, { settings: { memoryMb: null } });
      expect(await seed.projects.getById({ id: project.id })).toMatchObject({ sandboxSettings: null });
      expect(
        (
          (await (await app.request(`/web/factory/projects/${project.id}/environment`)).json()) as {
            environment: Record<string, unknown>;
          }
        ).environment.settings,
      ).toEqual({});
    });

    it('rejects settings the provider schema refuses, naming the field', async () => {
      const { project, app, seed } = await seedEnvironment();
      await patch(app, project.id, { settings: { cpuCount: 4 } });

      for (const [settings, field] of [
        [{ cpuCount: 'two' }, 'cpuCount'],
        [{ cpuCount: 65 }, 'cpuCount'],
        [{ memoryMb: 256 }, 'memoryMb'],
        // Ajv reports the extra key in its message, not the path.
        [{ unknown: 1 }, 'additional properties'],
      ] as const) {
        const response = await patch(app, project.id, { settings });
        expect(response.status, JSON.stringify(settings)).toBe(400);
        const body = (await response.json()) as { error: string; issues: Array<{ message: string; path: unknown[] }> };
        expect(body.error).toBe('invalid_environment');
        expect(JSON.stringify(body.issues)).toContain(field);
      }
      // A rejected merge leaves the stored document untouched.
      expect(await seed.projects.getById({ id: project.id })).toMatchObject({ sandboxSettings: { cpuCount: 4 } });
    });

    it('drops stored keys the current provider does not declare instead of refusing every later update', async () => {
      const { seed, project, app } = await seedEnvironment();
      await patch(app, project.id, { settings: { cpuCount: 4, memoryMb: 1024 } });

      // The host restarts on a provider with a different schema; the E2B-style document is still stored.
      class ImageFactorySandbox extends FactorySandbox<{ baseImage?: string }> {
        readonly provider = 'image';
        readonly settings = {
          type: 'object',
          properties: { baseImage: { type: 'string' } },
          additionalProperties: false,
        } as const;
        create(_ctx: FactorySandboxContext) {
          throw new Error('not constructed in route tests');
        }
      }
      const switched = new Hono();
      switched.use('*', async (context, next) => {
        context.set('factoryAuthUser' as never, { workosId: 'user-1', organizationId: 'org-1' } as never);
        await next();
      });
      mountApiRoutes(
        switched as never,
        projectRoutes(seed, ['github'], undefined, undefined, { sandbox: new ImageFactorySandbox() }),
      );

      // The stale keys are pruned the first time they make the merge fail; the new value lands.
      const response = await patch(switched, project.id, { settings: { baseImage: 'node:22' } });
      expect(response.status).toBe(200);
      expect(await seed.projects.getById({ id: project.id })).toMatchObject({
        sandboxSettings: { baseImage: 'node:22' },
      });

      // A key the patch itself sets is never pruned: an unknown key in the patch is still refused.
      const refused = await patch(switched, project.id, { settings: { cpuCount: 2 } });
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ error: 'invalid_environment' });
      expect(await seed.projects.getById({ id: project.id })).toMatchObject({
        sandboxSettings: { baseImage: 'node:22' },
      });

      // A patch that is itself invalid reports its own issues, not the pruning.
      const invalid = await patch(switched, project.id, { settings: { baseImage: 7 } });
      expect(invalid.status).toBe(400);
      expect(JSON.stringify(await invalid.json())).toContain('baseImage');
    });

    it('drops a stored value the schema now rejects instead of refusing every later update', async () => {
      const { seed, project, app } = await seedEnvironment();
      // Stored under an older, looser schema: below the current 512 minimum.
      await seed.projects.update({
        orgId: 'org-1',
        id: project.id,
        input: { sandboxSettings: { cpuCount: 4, memoryMb: 256 } },
      });

      const response = await patch(app, project.id, { settings: { cpuCount: 8 } });
      expect(response.status).toBe(200);
      expect((await seed.projects.getById({ id: project.id }))?.sandboxSettings).toEqual({ cpuCount: 8 });

      // A patch that sets the rejected value itself is still refused.
      const refused = await patch(app, project.id, { settings: { memoryMb: 256 } });
      expect(refused.status).toBe(400);
    });

    describe('a setting whose schema became a list of choices', () => {
      /** Offers CPU as a list, the way a provider does once a free range turns out to be wrong. */
      class ChoiceFactorySandbox extends FactorySandbox<{ cpuCount?: number; label?: string }> {
        readonly provider = 'stub';
        readonly settings = {
          type: 'object',
          properties: {
            cpuCount: { type: 'integer', default: 2, oneOf: [{ const: 1 }, { const: 2 }, { const: 4 }, { const: 8 }] },
            label: { type: 'string' },
          },
          additionalProperties: false,
        } as const;
        create(_ctx: FactorySandboxContext) {
          throw new Error('not constructed in route tests');
        }
      }
      const read = async (app: Hono, projectId: string) =>
        (await (await app.request(`/web/factory/projects/${projectId}/environment`)).json()).environment.settings;

      it.each([3, 64, 0])(
        'drops a stored %i that is not a choice when the environment is read, so the default applies, and saves that',
        async stored => {
          const { seed, project, app } = await seedEnvironment(new ChoiceFactorySandbox());
          await seed.projects.update({
            orgId: 'org-1',
            id: project.id,
            input: { sandboxSettings: { cpuCount: stored, label: 'kept' } },
          });

          expect(await read(app, project.id)).toEqual({ label: 'kept' });
          expect((await seed.projects.getById({ id: project.id }))?.sandboxSettings).toEqual({ label: 'kept' });
        },
      );

      it('clears the stored settings when the only stored value is not a choice', async () => {
        const { seed, project, app } = await seedEnvironment(new ChoiceFactorySandbox());
        await seed.projects.update({ orgId: 'org-1', id: project.id, input: { sandboxSettings: { cpuCount: 3 } } });

        expect(await read(app, project.id)).toEqual({});
        expect((await seed.projects.getById({ id: project.id }))?.sandboxSettings).toBeNull();
      });

      it('leaves an offered value alone', async () => {
        const { seed, project, app } = await seedEnvironment(new ChoiceFactorySandbox());
        await seed.projects.update({ orgId: 'org-1', id: project.id, input: { sandboxSettings: { cpuCount: 4 } } });
        const before = (await seed.projects.getById({ id: project.id }))?.updatedAt;

        expect(await read(app, project.id)).toEqual({ cpuCount: 4 });
        expect((await seed.projects.getById({ id: project.id }))?.updatedAt).toEqual(before);
      });

      it('still refuses a save that sets a value that is not a choice', async () => {
        const { project, app } = await seedEnvironment(new ChoiceFactorySandbox());

        expect((await patch(app, project.id, { settings: { cpuCount: 3 } })).status).toBe(400);
      });
    });

    it('reports no sandbox and refuses settings when the factory has none configured', async () => {
      const seed = await createFactoryStorageForTests();
      const project = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Env' } });
      const app = new Hono();
      app.use('*', async (context, next) => {
        context.set('factoryAuthUser' as never, { workosId: 'user-1', organizationId: 'org-1' } as never);
        await next();
      });
      mountApiRoutes(app as never, projectRoutes(seed));

      const read = (await (await app.request(`/web/factory/projects/${project.id}/environment`)).json()) as {
        environment: { sandbox: { provider: string }; settings: object };
      };
      expect(read.environment.sandbox).toEqual({
        provider: 'none',
        settingsSchema: { type: 'object', properties: {}, additionalProperties: false },
        capabilities: { template: false, builds: { available: false, history: false } },
      });
      expect(read.environment.settings).toEqual({});

      const refused = await patch(app, project.id, { settings: { cpuCount: 2 } });
      expect(refused.status).toBe(400);
      expect(await refused.json()).toEqual({ error: 'no_sandbox' });
      expect((await patch(app, project.id, { sandboxWorkingDirectory: '/home/user' })).status).toBe(200);
    });

    it('rejects invalid payloads without writing anything', async () => {
      const { project, links, app } = await seedEnvironment();
      const before = (await (await app.request(`/web/factory/projects/${project.id}/environment`)).json()) as unknown;

      const cases: unknown[] = [
        {},
        { settings: 'cpu' },
        { settings: { cpuCount: 'two' } },
        { sandboxWorkingDirectory: 'relative/path' },
        { repositories: [{ projectRepositoryId: links[0]!.id, position: 2 }] },
        // A reorder that lists only some of the project's links.
        {
          repositories: [
            { projectRepositoryId: links[0]!.id, position: 1 },
            { projectRepositoryId: links[1]!.id, position: 2 },
          ],
        },
        {
          repositories: [
            { projectRepositoryId: links[0]!.id, position: 1 },
            { projectRepositoryId: links[1]!.id, position: 1 },
          ],
        },
        {
          repositories: [
            { projectRepositoryId: links[0]!.id, position: 1 },
            { projectRepositoryId: links[0]!.id, position: 2 },
          ],
        },
        {
          repositories: [{ projectRepositoryId: links[0]!.id, position: 1 }, { projectRepositoryId: links[1]!.id }],
        },
      ];
      for (const body of cases) {
        const response = await patch(app, project.id, body);
        expect(response.status, JSON.stringify(body)).toBe(400);
        expect(await response.json()).toMatchObject({ error: 'invalid_environment' });
      }

      const foreign = await patch(app, project.id, {
        settings: { cpuCount: 2 },
        repositories: [{ projectRepositoryId: '00000000-0000-4000-8000-000000000000', inEnvironment: false }],
      });
      expect(foreign.status).toBe(404);

      const after = (await (await app.request(`/web/factory/projects/${project.id}/environment`)).json()) as unknown;
      expect(after).toEqual(before);
    });

    describe('builds', () => {
      const SHA = 'f'.repeat(40);
      type Settings = Record<string, unknown>;
      class BuildingSandbox extends FactorySandbox<Settings> {
        readonly provider = 'building';
        readonly settings = {
          type: 'object',
          properties: { cpuCount: { type: 'integer', minimum: 1 } },
          additionalProperties: false,
        } as const;
        readonly starts: Array<{ sessionId: string; settings: Settings }> = [];
        readonly reads: Array<{ buildId: string; heads: Record<string, string | undefined> }> = [];
        withHistory = false;
        /** Extra provider output, as a user's setup command might print it. */
        printed = '';
        /** Log pages the fake serves, one per read, from offset 0. */
        logPages: string[][] = [];
        readonly builds: FactorySandboxBuilds<Settings> = {
          start: async (ctx, settings) => {
            this.starts.push({ sessionId: ctx.sessionId, settings });
            return { buildId: 'tpl-1:build-1', status: 'building', templateId: 'tpl-1' };
          },
          get: async (ctx, _settings, buildId, options) => {
            this.reads.push({
              buildId,
              heads: { api: await ctx.resolveHead!('https://github.com/acme/api.git') },
            });
            if (this.logPages.length && options?.logsOffset !== undefined) {
              let start = 0;
              const page = this.logPages.find(lines => (start += lines.length) > options.logsOffset!) ?? [];
              return { buildId, status: 'failed', error: 'setup failed', ...(page.length ? { logs: page } : {}) };
            }
            return this.printed
              ? {
                  buildId,
                  status: 'failed',
                  error: `setup failed: ${this.printed}`,
                  // Like real providers, the log only comes back when asked for.
                  ...(options?.logsOffset === 0 ? { logs: [this.printed] } : {}),
                }
              : { buildId, status: 'ready', templateId: 'tpl-1' };
          },
          list: async () =>
            this.withHistory
              ? [
                  { buildId: 'tpl-1:build-1', status: 'ready' as const, templateId: 'tpl-1' },
                  {
                    buildId: 'tpl-1:build-0',
                    status: 'failed' as const,
                    error: 'clone https://x-access-token:ghs_secret@github.com/acme/api.git failed',
                    logs: ['git clone https://x-access-token:ghs_secret@github.com/acme/api.git', 'fatal: 403'],
                  },
                  { buildId: 'tpl%201:b', status: 'ready' as const, templateId: 'tpl-1' },
                  ...(this.printed
                    ? [
                        {
                          buildId: 'tpl-1:build-2',
                          status: 'failed' as const,
                          error: this.printed,
                          logs: [this.printed],
                        },
                      ]
                    : []),
                ]
              : [],
        };
        create(): never {
          throw new Error('not constructed in route tests');
        }
      }

      async function seedBuilding(
        sandbox = new BuildingSandbox(),
        sleep: (ms: number) => Promise<void> = async () => {},
      ) {
        const seed = await createFactoryStorageForTests();
        const project = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Env' } });
        const github = seed.sourceControl.forIntegration('github');
        const installation = await github.installations.upsert({
          orgId: 'org-1',
          connectedByUserId: 'user-1',
          externalId: 'gh-1',
        });
        const connection = await github.connections.create({
          orgId: 'org-1',
          factoryProjectId: project.id,
          installationId: installation.id,
          createdByUserId: 'user-1',
        });
        const repository = await github.repositories.upsert({
          orgId: 'org-1',
          input: { installationId: installation.id, externalId: 'acme/api', slug: 'acme/api', defaultBranch: 'main' },
        });
        await github.projectRepositories.link({
          orgId: 'org-1',
          connectionId: connection.id,
          repositoryId: repository.id,
        });
        let mastra: Mastra | undefined;
        const runner = new EnvironmentBuildRunner(
          {
            sandbox,
            projects: seed.projects,
            sandboxEnvs: seed.sandboxEnvs,
            sourceControl: {
              storage: github,
              versionControl: { getRepositoryAccess: async () => ({ token: 't', cloneUrl: 'u' }) as never },
            },
          },
          { getMastra: () => mastra, sleep },
        );
        mastra = new Mastra({
          logger: false,
          storage: new InMemoryStore({ id: `routes-builds-${project.id}` }),
          workflows: { [ENVIRONMENT_BUILD_WORKFLOW_ID]: runner.workflow },
          notifications: { dispatch: { enabled: false } },
        });
        await runner.probeSchedules();
        const app = new Hono();
        app.use('*', async (context, next) => {
          context.set('factoryAuthUser' as never, { workosId: 'user-1', organizationId: 'org-1' } as never);
          await next();
        });
        mountApiRoutes(
          app as never,
          projectRoutes(seed, ['github'], undefined, undefined, { sandbox, environmentBuilds: runner }),
        );
        return { seed, project, app, sandbox, runner, mastra };
      }

      const read = async (app: Hono, projectId: string) =>
        (
          (await (await app.request(`/web/factory/projects/${projectId}/environment`)).json()) as {
            environment: Record<string, any>;
          }
        ).environment;

      const until = async (check: () => Promise<boolean>) => {
        for (let i = 0; i < 100 && !(await check()); i += 1) await new Promise(r => setTimeout(r, 20));
      };

      it('masks Build variable values in provider build errors and logs', async () => {
        const { app, project, sandbox, seed } = await seedBuilding();
        await seed.sandboxEnvs.set(
          'org-1',
          project.id,
          { name: 'NPM_TOKEN', value: 'npm-sentinel-77', appliesTo: 'build' },
          'user-1',
        );
        sandbox.withHistory = true;
        sandbox.printed = 'auth failed for npm-sentinel-77';

        const history = await app.request(`/web/factory/projects/${project.id}/environment/builds`);
        expect(history.status).toBe(200);
        const historyText = await history.text();
        expect(historyText).not.toContain('npm-sentinel-77');
        expect(JSON.parse(historyText).builds.at(-1)).toEqual({
          buildId: 'tpl-1:build-2',
          status: 'failed',
          error: 'auth failed for ***',
          logs: ['auth failed for ***'],
        });

        const detail = await app.request(
          `/web/factory/projects/${project.id}/environment/builds/${encodeURIComponent('tpl-1:build-2')}?logsOffset=0`,
        );
        expect(detail.status).toBe(200);
        const detailText = await detail.text();
        expect(detailText).not.toContain('npm-sentinel-77');
        expect(JSON.parse(detailText).build).toMatchObject({
          error: 'setup failed: auth failed for ***',
          logs: ['auth failed for ***'],
        });
      });

      it('reports triggers and the last build on GET without calling the provider', async () => {
        const { app, project, sandbox } = await seedBuilding();
        const environment = await read(app, project.id);
        expect(environment.sandbox.capabilities.builds).toEqual({ available: true, history: true });
        expect(environment.buildTriggers).toEqual({
          schedule: { enabled: false, cron: null, timezone: null, scheduleAvailable: true },
          push: { enabled: false, debounceMinutes: 30 },
        });
        expect(environment.build).toBeNull();
        expect(environment.buildRequested).toBeUndefined();
        expect(sandbox.reads).toEqual([]);
      });

      it('builds now, serves live status by id with heads from the stored template, then lists history', async () => {
        const { app, project, sandbox, seed } = await seedBuilding();
        const started = await app.request(`/web/factory/projects/${project.id}/environment/build`, { method: 'POST' });
        expect(started.status).toBe(200);
        expect(await started.json()).toEqual({
          outcome: 'started',
          buildId: 'tpl-1:build-1',
          templateId: 'tpl-1',
        });
        expect(sandbox.starts).toEqual([{ sessionId: `environment-build:${project.id}`, settings: {} }]);
        await until(async () => (await seed.projects.getById({ id: project.id }))?.activeTemplateId === 'tpl-1');
        expect(await seed.projects.getById({ id: project.id })).toMatchObject({
          activeTemplateId: 'tpl-1',
          activeTemplateHeads: { 'acme/api': SHA },
          lastBuildId: 'tpl-1:build-1',
        });
        expect((await read(app, project.id)).build).toMatchObject({ buildId: 'tpl-1:build-1' });

        const detail = await app.request(
          `/web/factory/projects/${project.id}/environment/builds/${encodeURIComponent('tpl-1:build-1')}`,
        );
        expect(detail.status).toBe(200);
        expect(await detail.json()).toEqual({
          build: { buildId: 'tpl-1:build-1', status: 'ready', templateId: 'tpl-1' },
        });
        // The route decoded the composite id and resolved heads from the pinned template, not GitHub.
        expect(sandbox.reads.at(-1)).toEqual({ buildId: 'tpl-1:build-1', heads: { api: SHA } });

        // The route passes `logsOffset` through and returns that one page; the caller pages on.
        sandbox.logPages = [['line 1', 'line 2'], ['line 3']];
        const page = async (query: string) => {
          const res = await app.request(
            `/web/factory/projects/${project.id}/environment/builds/${encodeURIComponent('tpl-1:build-1')}${query}`,
          );
          return { status: res.status, build: ((await res.json()) as { build?: { logs?: string[] } }).build };
        };
        expect((await page('?logsOffset=0')).build?.logs).toEqual(['line 1', 'line 2']);
        expect((await page('?logsOffset=2')).build?.logs).toEqual(['line 3']);
        expect((await page('?logsOffset=3')).build?.logs).toBeUndefined();
        // A status poll reads no log at all.
        expect((await page('')).build?.logs).toBeUndefined();
        expect((await page('?logsOffset=-1')).status).toBe(400);
        expect((await page('?logsOffset=abc')).status).toBe(400);
        sandbox.logPages = [];

        sandbox.withHistory = true;
        const history = await app.request(`/web/factory/projects/${project.id}/environment/builds`);
        expect(history.status).toBe(200);
        // Provider output is shown to the user with clone credentials stripped.
        expect(await history.json()).toEqual({
          builds: [
            { buildId: 'tpl-1:build-1', status: 'ready', templateId: 'tpl-1' },
            {
              buildId: 'tpl-1:build-0',
              status: 'failed',
              error: 'clone https://***@github.com/acme/api.git failed',
              logs: ['git clone https://***@github.com/acme/api.git', 'fatal: 403'],
            },
            { buildId: 'tpl%201:b', status: 'ready', templateId: 'tpl-1' },
          ],
        });

        // An id with a percent sign survives the path once, decoded by the router alone.
        const odd = await app.request(
          `/web/factory/projects/${project.id}/environment/builds/${encodeURIComponent('tpl%201:b')}`,
        );
        expect(odd.status).toBe(200);
        expect(sandbox.reads.at(-1)?.buildId).toBe('tpl%201:b');

        // An id the project does not own is never forwarded to the provider,
        // which would otherwise answer for any build on the host's account.
        const readsBefore = sandbox.reads.length;
        const foreign = await app.request(
          `/web/factory/projects/${project.id}/environment/builds/${encodeURIComponent('tpl-9:build-9')}`,
        );
        expect(foreign.status).toBe(404);
        expect(await foreign.json()).toEqual({ error: 'Build not found' });
        expect(sandbox.reads).toHaveLength(readsBefore);
      });

      it('builds on save once a template exists, and only when a template input changed', async () => {
        const { app, project, sandbox, seed } = await seedBuilding();
        const github = seed.sourceControl.forIntegration('github');
        const [link] = await github.projectRepositories.listByProject({ orgId: 'org-1', factoryProjectId: project.id });
        const settle = () => new Promise(resolve => setTimeout(resolve, 50));
        const setupCommands = () => sandbox.starts.length;
        const saveSetup = (setupCommand: string) =>
          patch(app, project.id, { repositories: [{ projectRepositoryId: link!.id, setupCommand }] });

        // Before the first build, saving only stores the change.
        expect((await saveSetup('pnpm i')).status).toBe(200);
        await settle();
        expect(setupCommands()).toBe(0);

        const built = await app.request(`/web/factory/projects/${project.id}/environment/build`, { method: 'POST' });
        expect(await built.json()).toMatchObject({ outcome: 'started' });
        await until(async () => (await seed.projects.getById({ id: project.id }))?.activeTemplateId === 'tpl-1');
        await settle();
        expect(setupCommands()).toBe(1);

        // A changed setup command rebuilds the template; the same save again does not.
        expect((await saveSetup('pnpm i && pnpm build')).status).toBe(200);
        await until(async () => setupCommands() === 2);
        expect(setupCommands()).toBe(2);
        await settle();
        expect((await saveSetup('pnpm i && pnpm build')).status).toBe(200);
        await settle();
        expect(setupCommands()).toBe(2);

        // So do the other environment fields and the repository's own edit route.
        expect((await patch(app, project.id, { workspaceSetupCommand: 'pnpm lint' })).status).toBe(200);
        await until(async () => setupCommands() === 3);
        await settle();
        const edited = await app.request(`/web/factory/projects/${project.id}/repositories/${link!.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ setupCommand: 'pnpm i' }),
        });
        expect(edited.status).toBe(200);
        await until(async () => setupCommands() === 4);
        expect(setupCommands()).toBe(4);
        await settle();
        expect(await seed.projects.getById({ id: project.id })).toMatchObject({ buildStartUncertain: false });

        // Unlinking the last repository leaves no environment to build.
        const unlinked = await app.request(`/web/factory/projects/${project.id}/repositories/${link!.id}`, {
          method: 'DELETE',
        });
        expect(unlinked.status).toBe(204);
        await settle();
        expect(setupCommands()).toBe(4);
      });

      it('rebuilds once a deleted source-control connection took its repositories out of the environment', async () => {
        const { app, project, sandbox, seed } = await seedBuilding();
        const github = seed.sourceControl.forIntegration('github');
        const installation = await github.installations.upsert({
          orgId: 'org-1',
          connectedByUserId: 'user-1',
          externalId: 'gh-2',
        });
        const second = await github.connections.create({
          orgId: 'org-1',
          factoryProjectId: project.id,
          installationId: installation.id,
          createdByUserId: 'user-1',
        });
        const repository = await github.repositories.upsert({
          orgId: 'org-1',
          input: { installationId: installation.id, externalId: 'acme/web', slug: 'acme/web', defaultBranch: 'main' },
        });
        await github.projectRepositories.link({
          orgId: 'org-1',
          connectionId: second.id,
          repositoryId: repository.id,
        });
        const built = await app.request(`/web/factory/projects/${project.id}/environment/build`, { method: 'POST' });
        expect(await built.json()).toMatchObject({ outcome: 'started' });
        await until(async () => (await seed.projects.getById({ id: project.id }))?.activeTemplateId === 'tpl-1');
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(sandbox.starts).toHaveLength(1);

        const deleted = await app.request(
          `/web/factory/projects/${project.id}/source-control-connections/${second.id}`,
          { method: 'DELETE' },
        );
        expect(deleted.status).toBe(204);
        await until(async () => sandbox.starts.length === 2);
        expect(sandbox.starts).toHaveLength(2);
      });

      it('builds a change saved while a build ran once that build is over', async () => {
        const sandbox = new BuildingSandbox();
        let held = true;
        const get = sandbox.builds.get;
        sandbox.builds.get = async (ctx, settings, buildId) =>
          held ? { buildId, status: 'building' } : get(ctx, settings, buildId);
        const { app, project, seed } = await seedBuilding(sandbox, () => new Promise(r => setTimeout(r, 5)));
        const github = seed.sourceControl.forIntegration('github');
        const [link] = await github.projectRepositories.listByProject({ orgId: 'org-1', factoryProjectId: project.id });

        const built = await app.request(`/web/factory/projects/${project.id}/environment/build`, { method: 'POST' });
        expect(await built.json()).toMatchObject({ outcome: 'started' });
        await until(async () => (await seed.projects.getById({ id: project.id }))?.lastBuildId === 'tpl-1:build-1');
        // Saved while the first build runs: it is never raced by a second one.
        const saved = await patch(app, project.id, {
          repositories: [{ projectRepositoryId: link!.id, setupCommand: 'pnpm i' }],
        });
        expect(saved.status).toBe(200);
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(sandbox.starts).toHaveLength(1);

        held = false;
        await until(async () => sandbox.starts.length === 2);
        expect(sandbox.starts).toHaveLength(2);
        await until(async () => (await seed.projects.getById({ id: project.id }))?.activeTemplateId === 'tpl-1');
      });

      it('deletes the project schedule with the project', async () => {
        const { app, project, mastra } = await seedBuilding();
        const enabled = await patch(app, project.id, {
          buildTriggers: { schedule: { enabled: true, cron: '0 3 * * *' } },
        });
        expect(enabled.status).toBe(200);
        await expect(mastra!.schedules.get(scheduleIdFor(project.id))).resolves.toMatchObject({ cron: '0 3 * * *' });

        const deleted = await app.request(`/web/factory/projects/${project.id}`, { method: 'DELETE' });
        expect(deleted.status).toBe(204);
        await expect(mastra!.schedules.get(scheduleIdFor(project.id))).resolves.toBeNull();
      });

      it('answers 404 no_builds without a builds capability and no_history without list', async () => {
        const { seed, project } = await seedEnvironment();
        const plain = new Hono();
        plain.use('*', async (context, next) => {
          context.set('factoryAuthUser' as never, { workosId: 'user-1', organizationId: 'org-1' } as never);
          await next();
        });
        mountApiRoutes(
          plain as never,
          projectRoutes(seed, ['github'], undefined, undefined, { sandbox: new StubFactorySandbox() }),
        );
        for (const [path, method] of [
          ['/environment/build', 'POST'],
          ['/environment/builds', 'GET'],
          ['/environment/builds/x', 'GET'],
        ] as const) {
          const response = await plain.request(`/web/factory/projects/${project.id}${path}`, { method });
          expect([path, response.status, await response.json()]).toEqual([path, 404, { error: 'no_builds' }]);
        }
        expect((await patch(plain, project.id, { buildTriggers: { push: { enabled: true } } })).status).toBe(400);

        const sandbox = new BuildingSandbox();
        (sandbox.builds as { list?: unknown }).list = undefined;
        const { app, project: building } = await seedBuilding(sandbox);
        const response = await app.request(`/web/factory/projects/${building.id}/environment/builds`);
        expect([response.status, await response.json()]).toEqual([404, { error: 'no_history' }]);
      });

      it('saves settings and push triggers together without accepting triggers from an invalid patch', async () => {
        const { app, project, seed } = await seedBuilding();
        const response = await patch(app, project.id, {
          settings: { cpuCount: 8 },
          buildTriggers: { push: { enabled: true, debounceMinutes: 3 } },
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          environment: {
            settings: { cpuCount: 8 },
            buildTriggers: { push: { enabled: true, debounceMinutes: 3 } },
          },
        });

        const refused = await patch(app, project.id, {
          settings: { cpuCount: 0 },
          buildTriggers: { push: { enabled: false, debounceMinutes: 9 } },
        });
        expect(refused.status).toBe(400);
        expect(await seed.projects.getById({ id: project.id })).toMatchObject({
          sandboxSettings: { cpuCount: 8 },
          buildOnPushEnabled: true,
          buildPushDebounceMinutes: 3,
        });
      });

      it('stores push triggers, keeps the cron in core Schedules, and rejects a bad cron', async () => {
        const { app, project, mastra } = await seedBuilding();
        const pushed = await patch(app, project.id, { buildTriggers: { push: { enabled: true, debounceMinutes: 3 } } });
        expect(pushed.status).toBe(200);
        expect(((await pushed.json()) as any).environment.buildTriggers.push).toEqual({
          enabled: true,
          debounceMinutes: 3,
        });

        const bad = await patch(app, project.id, {
          buildTriggers: { schedule: { enabled: true, cron: 'not a cron' } },
        });
        expect(bad.status).toBe(400);
        expect(((await bad.json()) as any).issues[0].path).toEqual(['buildTriggers', 'schedule', 'cron']);
        expect((await patch(app, project.id, { buildTriggers: { schedule: { enabled: true } } })).status).toBe(400);

        const scheduled = await patch(app, project.id, {
          buildTriggers: { schedule: { enabled: true, cron: '0 3 * * *', timezone: 'UTC' } },
        });
        expect(scheduled.status).toBe(200);
        expect(((await scheduled.json()) as any).environment.buildTriggers.schedule).toEqual({
          enabled: true,
          cron: '0 3 * * *',
          timezone: 'UTC',
          scheduleAvailable: true,
        });
        const row = await mastra.schedules.get(scheduleIdFor(project.id));
        expect(row).toMatchObject({
          workflowId: ENVIRONMENT_BUILD_WORKFLOW_ID,
          cron: '0 3 * * *',
          status: 'active',
          inputData: { projectId: project.id, trigger: 'schedule' },
        });

        const paused = await patch(app, project.id, { buildTriggers: { schedule: { enabled: false } } });
        expect(((await paused.json()) as any).environment.buildTriggers.schedule).toMatchObject({
          enabled: false,
          cron: '0 3 * * *',
        });
        expect((await mastra.schedules.get(scheduleIdFor(project.id)))?.status).toBe('paused');
      });

      it('treats disabling a schedule that never existed as a no-op, with no cron', async () => {
        const { app, project, mastra } = await seedBuilding();

        const disabled = await patch(app, project.id, { buildTriggers: { schedule: { enabled: false } } });

        expect(disabled.status).toBe(200);
        expect(((await disabled.json()) as any).environment.buildTriggers.schedule).toMatchObject({ enabled: false });
        expect(await mastra.schedules.get(scheduleIdFor(project.id))).toBeNull();
      });

      it('saves a setting without building; Build now picks the new settings up', async () => {
        const { app, project, sandbox } = await seedBuilding();
        const changed = await patch(app, project.id, { settings: { cpuCount: 4 } });
        expect(changed.status).toBe(200);
        const body = (await changed.json()) as any;
        expect(body.environment.settings).toEqual({ cpuCount: 4 });
        expect(body.environment.build).toBeNull();
        expect(sandbox.starts).toEqual([]);

        const built = await app.request(`/web/factory/projects/${project.id}/environment/build`, { method: 'POST' });
        expect(built.status).toBe(200);
        expect(sandbox.starts).toEqual([{ sessionId: `environment-build:${project.id}`, settings: { cpuCount: 4 } }]);
      });
    });

    it('scopes the environment to the organization', async () => {
      const { seed, project, links } = await seedEnvironment();
      const app = new Hono();
      app.use('*', async (context, next) => {
        context.set('factoryAuthUser' as never, { workosId: 'user-2', organizationId: 'org-2' } as never);
        await next();
      });
      mountApiRoutes(app as never, projectRoutes(seed, ['github']));
      expect((await app.request(`/web/factory/projects/${project.id}/environment`)).status).toBe(404);
      expect(
        (await patch(app, project.id, { repositories: [{ projectRepositoryId: links[0]!.id, inEnvironment: false }] }))
          .status,
      ).toBe(404);
    });
  });
});
