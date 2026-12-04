import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { workItemBranch } from '@internal/factory-contract';
import { UniqueViolationError } from '@mastra/core/storage';
import { LibSQLFactoryStorage } from '@mastra/libsql';

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { ensureFactorySourceSession } from '../../../session/factory-session.js';

import { FactoryProjectsStorage } from '../projects/base.js';
import { SessionOwnershipMismatchError, SourceControlStorage } from './base.js';
import type { ProjectRepository, SourceControlStorageHandle } from './base.js';
import { SourceControlStorageInMemory } from './inmemory.js';

const repositoryInput = {
  externalId: 'repository-34',
  slug: 'mastra-ai/mastra',
  defaultBranch: 'main',
  providerMetadata: { visibility: 'public' },
};

const projectRepositoryInput = {
  branch: null,
};

describe('SourceControlStorage', () => {
  let backend: LibSQLFactoryStorage;
  let projects: FactoryProjectsStorage;
  let domain: SourceControlStorage;
  let github: SourceControlStorageHandle;
  let gitlab: SourceControlStorageHandle;

  beforeEach(async () => {
    backend = new LibSQLFactoryStorage({ id: 'source-control-test', url: ':memory:' });
    projects = backend.registerDomain(new FactoryProjectsStorage());
    domain = backend.registerDomain(new SourceControlStorage());
    await backend.init();
    github = domain.forIntegration('github');
    gitlab = domain.forIntegration('gitlab');
  });

  afterEach(async () => {
    await backend.close();
  });

  async function createProject(args: { orgId?: string; name?: string } = {}) {
    return projects.create({
      orgId: args.orgId ?? 'org-1',
      userId: 'user-1',
      input: { name: args.name ?? 'Factory project' },
    });
  }

  async function createInstallation(
    handle: SourceControlStorageHandle,
    args: { orgId?: string; externalId?: string } = {},
  ) {
    return handle.installations.upsert({
      orgId: args.orgId ?? 'org-1',
      connectedByUserId: 'user-1',
      externalId: args.externalId ?? `${handle.integrationId}-installation`,
      accountName: 'mastra-ai',
      accountType: 'organization',
    });
  }

  async function linkRepository(args: {
    handle?: SourceControlStorageHandle;
    factoryProjectId: string;
    installationId?: string;
    repositoryExternalId?: string;
    repositorySlug?: string;
  }): Promise<ProjectRepository> {
    const handle = args.handle ?? github;
    const installation = args.installationId
      ? await handle.installations.get({ orgId: 'org-1', id: args.installationId })
      : await createInstallation(handle);
    if (!installation) throw new Error('Test installation not found.');
    const repository = await handle.repositories.upsert({
      orgId: 'org-1',
      input: {
        installationId: installation.id,
        ...repositoryInput,
        externalId: args.repositoryExternalId ?? repositoryInput.externalId,
        slug: args.repositorySlug ?? repositoryInput.slug,
      },
    });
    const connection = await handle.connections.create({
      orgId: 'org-1',
      factoryProjectId: args.factoryProjectId,
      installationId: installation.id,
      createdByUserId: 'user-1',
    });
    return handle.projectRepositories.link({
      orgId: 'org-1',
      connectionId: connection.id,
      repositoryId: repository.id,
      ...projectRepositoryInput,
    });
  }

  it('rejects empty integration ids and access before registration', async () => {
    expect(() => domain.forIntegration('')).toThrow(/must not be empty/);
    await expect(
      new SourceControlStorage().forIntegration('github').installations.list({ orgId: 'org-1' }),
    ).rejects.toThrow(/has not been registered/);
  });

  it('stores concrete installations and repositories isolated by integration', async () => {
    const githubInstallation = await createInstallation(github, { externalId: 'shared-installation' });
    const gitlabInstallation = await createInstallation(gitlab, { externalId: 'shared-installation' });

    expect(githubInstallation.id).not.toBe(gitlabInstallation.id);
    expect(
      await github.installations.findByExternalId({ orgId: 'org-1', externalId: 'shared-installation' }),
    ).toMatchObject({
      integrationId: 'github',
    });
    expect(await github.installations.get({ orgId: 'org-1', id: gitlabInstallation.id })).toBeNull();

    const githubRepository = await github.repositories.upsert({
      orgId: 'org-1',
      input: { installationId: githubInstallation.id, ...repositoryInput },
    });
    const gitlabRepository = await gitlab.repositories.upsert({
      orgId: 'org-1',
      input: { installationId: gitlabInstallation.id, ...repositoryInput },
    });
    expect(githubRepository.id).not.toBe(gitlabRepository.id);
    expect(await github.repositories.get({ orgId: 'org-1', id: gitlabRepository.id })).toBeNull();
    expect(
      await github.repositories.findBySlug({
        orgId: 'org-1',
        installationId: githubInstallation.id,
        slug: repositoryInput.slug,
      }),
    ).toMatchObject({ id: githubRepository.id });
  });

  it('links one Factory project to multiple provider installations and multiple repositories per connection', async () => {
    const project = await createProject();
    const githubInstallation = await createInstallation(github);
    const gitlabInstallation = await createInstallation(gitlab);
    const githubConnection = await github.connections.create({
      orgId: 'org-1',
      factoryProjectId: project.id,
      installationId: githubInstallation.id,
      createdByUserId: 'user-1',
    });
    await gitlab.connections.create({
      orgId: 'org-1',
      factoryProjectId: project.id,
      installationId: gitlabInstallation.id,
      createdByUserId: 'user-1',
    });

    const firstRepository = await github.repositories.upsert({
      orgId: 'org-1',
      input: { installationId: githubInstallation.id, ...repositoryInput },
    });
    const secondRepository = await github.repositories.upsert({
      orgId: 'org-1',
      input: {
        installationId: githubInstallation.id,
        ...repositoryInput,
        externalId: 'repository-35',
        slug: 'mastra-ai/docs',
      },
    });
    await Promise.all(
      [firstRepository, secondRepository].map(repository =>
        github.projectRepositories.link({
          orgId: 'org-1',
          connectionId: githubConnection.id,
          repositoryId: repository.id,
          ...projectRepositoryInput,
        }),
      ),
    );

    expect(await github.connections.list({ orgId: 'org-1', factoryProjectId: project.id })).toHaveLength(1);
    expect(await gitlab.connections.list({ orgId: 'org-1', factoryProjectId: project.id })).toHaveLength(1);
    expect(await github.projectRepositories.list({ orgId: 'org-1', connectionId: githubConnection.id })).toHaveLength(
      2,
    );
  });

  it('allows one provider repository to link to multiple Factory projects with independent configuration', async () => {
    const firstProject = await createProject({ name: 'First' });
    const secondProject = await createProject({ name: 'Second' });
    const installation = await createInstallation(github);
    const repository = await github.repositories.upsert({
      orgId: 'org-1',
      input: { installationId: installation.id, ...repositoryInput },
    });
    const firstConnection = await github.connections.create({
      orgId: 'org-1',
      factoryProjectId: firstProject.id,
      installationId: installation.id,
      createdByUserId: 'user-1',
    });
    const secondConnection = await github.connections.create({
      orgId: 'org-1',
      factoryProjectId: secondProject.id,
      installationId: installation.id,
      createdByUserId: 'user-1',
    });
    const firstLink = await github.projectRepositories.link({
      orgId: 'org-1',
      connectionId: firstConnection.id,
      repositoryId: repository.id,
      ...projectRepositoryInput,
      branch: 'main',
      setupCommand: 'pnpm install',
      teardownCommand: 'pnpm local worktree teardown',
    });
    const secondLink = await github.projectRepositories.link({
      orgId: 'org-1',
      connectionId: secondConnection.id,
      repositoryId: repository.id,
      ...projectRepositoryInput,
      branch: 'develop',
    });

    expect(firstLink).toMatchObject({
      repositoryId: repository.id,
      branch: 'main',
      setupCommand: 'pnpm install',
      teardownCommand: 'pnpm local worktree teardown',
    });
    await github.projectRepositories.update({
      orgId: 'org-1',
      id: firstLink.id,
      input: { teardownCommand: 'docker compose down --remove-orphans' },
    });
    expect(await github.projectRepositories.get({ orgId: 'org-1', id: firstLink.id })).toMatchObject({
      teardownCommand: 'docker compose down --remove-orphans',
    });
    expect(secondLink).toMatchObject({ repositoryId: repository.id, branch: 'develop' });
    expect(firstLink.id).not.toBe(secondLink.id);
  });

  it('returns the existing row unchanged when link() is retried for the same connection', async () => {
    const project = await createProject();
    const installation = await createInstallation(github);
    const repository = await github.repositories.upsert({
      orgId: 'org-1',
      input: { installationId: installation.id, ...repositoryInput },
    });
    const connection = await github.connections.create({
      orgId: 'org-1',
      factoryProjectId: project.id,
      installationId: installation.id,
      createdByUserId: 'user-1',
    });
    const firstLink = await github.projectRepositories.link({
      orgId: 'org-1',
      connectionId: connection.id,
      repositoryId: repository.id,
      ...projectRepositoryInput,
    });
    const retried = await github.projectRepositories.link({
      orgId: 'org-1',
      connectionId: connection.id,
      repositoryId: repository.id,
      ...projectRepositoryInput,
      branch: 'retry-should-not-overwrite',
    });
    const fresh = await github.projectRepositories.get({ orgId: 'org-1', id: firstLink.id });

    expect(retried.id).toBe(firstLink.id);
    expect(retried.branch).toBeNull();
    expect(fresh?.id).toBe(firstLink.id);
  });

  it('rejects cross-org, cross-provider, and cross-installation links', async () => {
    const project = await createProject();
    const otherProject = await createProject({ orgId: 'org-2', name: 'Other org' });
    const firstInstallation = await createInstallation(github);
    const secondInstallation = await createInstallation(github, { externalId: 'github-installation-2' });
    const gitlabInstallation = await createInstallation(gitlab);
    const connection = await github.connections.create({
      orgId: 'org-1',
      factoryProjectId: project.id,
      installationId: firstInstallation.id,
      createdByUserId: 'user-1',
    });
    const otherRepository = await github.repositories.upsert({
      orgId: 'org-1',
      input: { installationId: secondInstallation.id, ...repositoryInput },
    });

    await expect(
      github.connections.create({
        orgId: 'org-1',
        factoryProjectId: otherProject.id,
        installationId: firstInstallation.id,
        createdByUserId: 'user-1',
      }),
    ).rejects.toThrow(/Factory project not found/);
    await expect(
      github.connections.create({
        orgId: 'org-1',
        factoryProjectId: project.id,
        installationId: gitlabInstallation.id,
        createdByUserId: 'user-1',
      }),
    ).rejects.toThrow(/installation not found/);
    await expect(
      github.projectRepositories.link({
        orgId: 'org-1',
        connectionId: connection.id,
        repositoryId: otherRepository.id,
        ...projectRepositoryInput,
      }),
    ).rejects.toThrow(/does not belong to the connection installation/);
  });

  it.each<[string, () => SourceControlStorageHandle]>([
    ['LibSQL', () => github],
    ['the in-memory handle', () => new SourceControlStorageInMemory('github')],
  ])(
    'lists the requested Factories with their linked repositories on %s, without uninstalled apps or other orgs',
    async (_backend, handleFor) => {
      const handle = handleFor();
      const installation = await createInstallation(handle);
      const uninstalled = await createInstallation(handle, { externalId: 'uninstalled' });
      const [platform, docs, unrequested] = [
        await createProject({ name: 'Platform' }),
        await createProject({ name: 'Docs' }),
        await createProject({ name: 'Unrequested' }),
      ];
      const connect = (factoryProjectId: string, installationId = installation.id) =>
        handle.connections.create({ orgId: 'org-1', factoryProjectId, installationId, createdByUserId: 'user-1' });
      const link = async (connectionId: string, slug: string) => {
        const repository = await handle.repositories.upsert({
          orgId: 'org-1',
          input: { ...repositoryInput, installationId: installation.id, externalId: slug, slug },
        });
        return handle.projectRepositories.link({
          orgId: 'org-1',
          connectionId,
          repositoryId: repository.id,
          ...projectRepositoryInput,
        });
      };
      const platformConnection = await connect(platform.id);
      await link(platformConnection.id, 'acme/api');
      await link(platformConnection.id, 'acme/web');
      await link((await connect(docs.id)).id, 'acme/docs');
      await link((await connect(unrequested.id)).id, 'acme/unrequested');
      await connect(platform.id, uninstalled.id);
      await handle.installations.delete({ orgId: 'org-1', id: uninstalled.id });

      const listed = await handle.connections.listWithRepositories({
        orgId: 'org-1',
        factoryProjectIds: [platform.id, docs.id, platform.id],
      });
      expect(
        Object.fromEntries(
          listed.map(connection => [
            connection.factoryProjectId,
            {
              installation: connection.installation.externalId,
              slugs: connection.repositories.map(({ repository }) => repository?.slug).sort(),
            },
          ]),
        ),
      ).toEqual({
        [platform.id]: { installation: installation.externalId, slugs: ['acme/api', 'acme/web'] },
        [docs.id]: { installation: installation.externalId, slugs: ['acme/docs'] },
      });
      expect(listed).toHaveLength(2);
      expect(
        await handle.connections.listWithRepositories({ orgId: 'org-2', factoryProjectIds: [platform.id] }),
      ).toEqual([]);
    },
  );

  it('round-trips nullable session titles', async () => {
    const project = await createProject();
    const link = await linkRepository({ factoryProjectId: project.id });
    const titled = await github.sessions.create({
      sessionId: '00000000-0000-4000-8000-000000000001',
      projectRepositoryId: link.id,
      orgId: 'org-1',
      userId: 'user-1',
      branch: 'user/session-00000000-0000-4000-8000-000000000001',
      baseBranch: 'main',
      title: 'Fix login flow',
    });
    const untitled = await github.sessions.create({
      sessionId: '00000000-0000-4000-8000-000000000002',
      projectRepositoryId: link.id,
      orgId: 'org-1',
      userId: 'user-1',
      branch: 'user/session-00000000-0000-4000-8000-000000000002',
      baseBranch: 'main',
    });

    expect(titled.title).toBe('Fix login flow');
    expect(untitled.title).toBeNull();
    await expect(github.sessions.getBySessionId(titled.sessionId)).resolves.toMatchObject({
      title: 'Fix login flow',
    });
    await expect(github.sessions.list({ projectRepositoryId: link.id, viewerUserId: 'user-1' })).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sessionId: titled.sessionId, title: 'Fix login flow' }),
        expect.objectContaining({ sessionId: untitled.sessionId, title: null }),
      ]),
    );
  });

  it('reports whether an organization still owns a session row, across providers and links', async () => {
    const project = await createProject();
    const githubLink = await linkRepository({ factoryProjectId: project.id });
    const gitlabLink = await linkRepository({ handle: gitlab, factoryProjectId: project.id });
    const githubSession = await github.sessions.create({
      sessionId: '00000000-0000-4000-8000-000000000091',
      projectRepositoryId: githubLink.id,
      orgId: 'org-1',
      userId: 'user-1',
      branch: 'user/session-91',
      baseBranch: 'main',
    });
    const gitlabSession = await gitlab.sessions.create({
      sessionId: '00000000-0000-4000-8000-000000000092',
      projectRepositoryId: gitlabLink.id,
      orgId: 'org-1',
      userId: 'user-1',
      branch: 'user/session-92',
      baseBranch: 'main',
    });

    await expect(domain.sessionExists({ orgId: 'org-1', sessionId: githubSession.sessionId })).resolves.toBe(true);
    // Another provider's handle cannot see the row, but the row is still there.
    await expect(github.sessions.getBySessionId(gitlabSession.sessionId)).resolves.toBeNull();
    await expect(domain.sessionExists({ orgId: 'org-1', sessionId: gitlabSession.sessionId })).resolves.toBe(true);
    await expect(domain.sessionExists({ orgId: 'org-2', sessionId: githubSession.sessionId })).resolves.toBe(false);

    // A row whose repository link no longer resolves still belongs to the session.
    await backend.ops.updateMany(
      'source_control_sessions',
      { session_id: githubSession.sessionId },
      { project_repository_id: 'removed-link' },
    );
    await expect(github.sessions.getBySessionId(githubSession.sessionId)).resolves.toBeNull();
    await expect(domain.sessionExists({ orgId: 'org-1', sessionId: githubSession.sessionId })).resolves.toBe(true);

    await gitlab.sessions.delete(gitlabSession.id);
    await expect(domain.sessionExists({ orgId: 'org-1', sessionId: gitlabSession.sessionId })).resolves.toBe(false);
    await expect(
      domain.sessionExists({ orgId: 'org-1', sessionId: '00000000-0000-4000-8000-000000000093' }),
    ).resolves.toBe(false);
  });

  it('creates sessions already on their memory resource, so the resource migration never reads them', async () => {
    const project = await createProject();
    const link = await linkRepository({ factoryProjectId: project.id });
    const session = await github.sessions.create({
      sessionId: '00000000-0000-4000-8000-000000000003',
      projectRepositoryId: link.id,
      orgId: 'org-1',
      userId: 'user-1',
      branch: 'user/session-00000000-0000-4000-8000-000000000003',
      baseBranch: 'main',
    });

    const awaiting = await domain.listSessionsAwaitingResourceMigration();
    expect(awaiting.map(row => row.sessionId)).not.toContain(session.sessionId);
    // Nor does the visibility check: a new session's visibility already matches its resource.
    const unchecked = await domain.listSessionsAwaitingVisibilityCheck();
    expect(unchecked.map(row => row.sessionId)).not.toContain(session.sessionId);
  });

  it('defaults session visibility to org and round-trips private', async () => {
    const project = await createProject();
    const link = await linkRepository({ factoryProjectId: project.id });
    const defaulted = await github.sessions.create({
      sessionId: '00000000-0000-4000-8000-000000000011',
      projectRepositoryId: link.id,
      orgId: 'org-1',
      userId: 'user-1',
      branch: 'user/session-00000000-0000-4000-8000-000000000011',
      baseBranch: 'main',
    });
    expect(defaulted.visibility).toBe('org');

    const dm = await github.sessions.create({
      sessionId: '00000000-0000-4000-8000-000000000012',
      projectRepositoryId: link.id,
      orgId: 'org-1',
      userId: 'user-1',
      branch: 'slack/1786574059-209929',
      baseBranch: 'main',
      visibility: 'private',
    });
    expect(dm.visibility).toBe('private');
    await expect(github.sessions.getBySessionId(dm.sessionId)).resolves.toMatchObject({
      visibility: 'private',
    });
    await expect(
      github.sessions.getForBranch({
        projectRepositoryId: link.id,
        userId: 'user-1',
        branch: 'slack/1786574059-209929',
      }),
    ).resolves.toMatchObject({ visibility: 'private' });
  });

  it('updates session visibility in place and refuses missing or reassigned sessions', async () => {
    const project = await createProject();
    const link = await linkRepository({ factoryProjectId: project.id });
    const created = await github.sessions.create({
      sessionId: '00000000-0000-4000-8000-000000000014',
      projectRepositoryId: link.id,
      orgId: 'org-1',
      userId: 'user-1',
      branch: 'user/session-00000000-0000-4000-8000-000000000014',
      baseBranch: 'main',
    });

    const shared = await github.sessions.setVisibility({
      sessionId: created.sessionId,
      visibility: 'org',
      expectedUserId: 'user-1',
    });
    expect(shared).toMatchObject({ id: created.id, visibility: 'org' });
    await expect(github.sessions.list({ projectRepositoryId: link.id, viewerUserId: 'user-2' })).resolves.toEqual([
      expect.objectContaining({ id: created.id }),
    ]);

    await github.sessions.setVisibility({
      sessionId: created.sessionId,
      visibility: 'private',
      expectedUserId: 'user-1',
    });
    await expect(github.sessions.list({ projectRepositoryId: link.id, viewerUserId: 'user-2' })).resolves.toEqual([]);
    await expect(
      github.sessions.setVisibility({ sessionId: 'missing', visibility: 'org', expectedUserId: 'user-1' }),
    ).resolves.toBeNull();
    await expect(
      github.sessions.setVisibility({ sessionId: created.sessionId, visibility: 'org', expectedUserId: 'user-2' }),
    ).resolves.toBeNull();
    await expect(github.sessions.getBySessionId(created.sessionId)).resolves.toMatchObject({ visibility: 'private' });
  });

  it('reads NULL visibility as org for rows created before the column existed', async () => {
    const project = await createProject();
    const link = await linkRepository({ factoryProjectId: project.id });
    const session = await github.sessions.create({
      sessionId: '00000000-0000-4000-8000-000000000013',
      projectRepositoryId: link.id,
      orgId: 'org-1',
      userId: 'user-1',
      branch: 'user/session-00000000-0000-4000-8000-000000000013',
      baseBranch: 'main',
      visibility: 'private',
    });

    // Simulate a legacy row from before the visibility column existed.
    await backend.ops.updateMany('source_control_sessions', { session_id: session.sessionId }, { visibility: null });
    await expect(github.sessions.getBySessionId(session.sessionId)).resolves.toMatchObject({
      visibility: 'org',
    });
  });

  it('round-trips a side session origin and lists only the children of that origin', async () => {
    const project = await createProject();
    const link = await linkRepository({ factoryProjectId: project.id });
    const create = (sessionId: string, origin?: { sessionId: string; threadId: string }, orgId = 'org-1') =>
      github.sessions.create({
        sessionId,
        projectRepositoryId: link.id,
        orgId,
        userId: 'user-1',
        branch: `user/session-${sessionId}`,
        baseBranch: 'main',
        ...(origin ? { origin } : {}),
      });
    const parent = await create('00000000-0000-4000-8000-000000000021');
    const child = await create('00000000-0000-4000-8000-000000000022', {
      sessionId: parent.sessionId,
      threadId: 'thread-parent',
    });
    await create('00000000-0000-4000-8000-000000000023', { sessionId: 'someone-else', threadId: 'thread-x' });

    expect(parent).toMatchObject({ originSessionId: null, originThreadId: null });
    await expect(github.sessions.getBySessionId(child.sessionId)).resolves.toMatchObject({
      originSessionId: parent.sessionId,
      originThreadId: 'thread-parent',
    });
    const children = await github.sessions.listByOrigin({ orgId: 'org-1', originSessionId: parent.sessionId });
    expect(children.map(session => session.sessionId)).toEqual([child.sessionId]);
    await expect(github.sessions.listByOrigin({ orgId: 'org-2', originSessionId: parent.sessionId })).resolves.toEqual(
      [],
    );
  });

  it("mutes and unmutes a side session's reports to its origin", async () => {
    const project = await createProject();
    const link = await linkRepository({ factoryProjectId: project.id });
    const session = await github.sessions.create({
      sessionId: '00000000-0000-4000-8000-000000000025',
      projectRepositoryId: link.id,
      orgId: 'org-1',
      userId: 'user-1',
      branch: 'user/session-00000000-0000-4000-8000-000000000025',
      baseBranch: 'main',
      origin: { sessionId: 'parent', threadId: 'thread-parent' },
    });
    expect(session.originMutedAt).toBeNull();

    await github.sessions.setOriginMuted({ sessionId: session.sessionId, muted: true });
    const muted = await github.sessions.getBySessionId(session.sessionId);
    expect(muted?.originMutedAt).toBeInstanceOf(Date);

    await github.sessions.setOriginMuted({ sessionId: session.sessionId, muted: false });
    await expect(github.sessions.getBySessionId(session.sessionId)).resolves.toMatchObject({ originMutedAt: null });
  });

  it('reads NULL origin columns on rows created before they existed', async () => {
    const project = await createProject();
    const link = await linkRepository({ factoryProjectId: project.id });
    const session = await github.sessions.create({
      sessionId: '00000000-0000-4000-8000-000000000024',
      projectRepositoryId: link.id,
      orgId: 'org-1',
      userId: 'user-1',
      branch: 'user/session-00000000-0000-4000-8000-000000000024',
      baseBranch: 'main',
      origin: { sessionId: 'parent', threadId: 'thread-parent' },
    });
    await backend.ops.updateMany(
      'source_control_sessions',
      { session_id: session.sessionId },
      { origin_session_id: null, origin_thread_id: null },
    );
    await expect(github.sessions.getBySessionId(session.sessionId)).resolves.toMatchObject({
      originSessionId: null,
      originThreadId: null,
    });
  });

  it("lists org-visible sessions from all users plus the viewer's own private ones", async () => {
    const project = await createProject();
    const link = await linkRepository({ factoryProjectId: project.id });
    const create = (sessionId: string, userId: string, visibility?: 'org' | 'private') =>
      github.sessions.create({
        sessionId,
        projectRepositoryId: link.id,
        orgId: 'org-1',
        userId,
        branch: `user/session-${sessionId}`,
        baseBranch: 'main',
        ...(visibility ? { visibility } : {}),
      });
    const orgOther = await create('00000000-0000-4000-8000-000000000021', 'user-1', 'org');
    const privateOther = await create('00000000-0000-4000-8000-000000000022', 'user-1', 'private');
    const privateMine = await create('00000000-0000-4000-8000-000000000023', 'user-2', 'private');
    const legacyNull = await create('00000000-0000-4000-8000-000000000024', 'user-1');
    // Simulate a legacy row from before the visibility column existed.
    await backend.ops.updateMany('source_control_sessions', { session_id: legacyNull.sessionId }, { visibility: null });

    const listed = await github.sessions.list({ projectRepositoryId: link.id, viewerUserId: 'user-2' });
    const ids = listed.map(s => s.sessionId).sort();
    expect(ids).toEqual([orgOther.sessionId, privateMine.sessionId, legacyNull.sessionId].sort());
    expect(ids).not.toContain(privateOther.sessionId);
  });

  it('transfers session ownership with CAS', async () => {
    const project = await createProject();
    const link = await linkRepository({ factoryProjectId: project.id });
    const session = await github.sessions.create({
      sessionId: '00000000-0000-4000-8000-000000000031',
      projectRepositoryId: link.id,
      orgId: 'org-1',
      userId: 'user-1',
      branch: 'user/session-owner-transfer',
      baseBranch: 'main',
    });

    await expect(
      github.sessions.transferOwner({ sessionId: session.sessionId, expectedUserId: 'stale', toUserId: 'user-2' }),
    ).resolves.toMatchObject({ status: 'conflict', reason: 'stale_owner' });
    await github.sessions.setVisibility({
      sessionId: session.sessionId,
      visibility: 'private',
      expectedUserId: 'user-1',
    });
    await expect(
      github.sessions.transferOwner({ sessionId: session.sessionId, expectedUserId: 'user-1', toUserId: 'user-2' }),
    ).resolves.toMatchObject({ status: 'conflict', reason: 'stale_owner', session: { userId: 'user-1' } });
    await github.sessions.setVisibility({ sessionId: session.sessionId, visibility: 'org', expectedUserId: 'user-1' });
    await github.sessions.create({
      sessionId: '00000000-0000-4000-8000-000000000033',
      projectRepositoryId: link.id,
      orgId: 'org-1',
      userId: 'user-3',
      branch: session.branch,
      baseBranch: 'main',
    });
    await expect(
      github.sessions.transferOwner({ sessionId: session.sessionId, expectedUserId: 'user-1', toUserId: 'user-3' }),
    ).resolves.toMatchObject({ status: 'conflict', reason: 'branch_owned' });
    await expect(
      github.sessions.transferOwner({ sessionId: session.sessionId, expectedUserId: 'user-1', toUserId: 'user-2' }),
    ).resolves.toMatchObject({ status: 'updated', session: { userId: 'user-2' } });
    await expect(
      github.sessions.transferOwner({ sessionId: session.sessionId, expectedUserId: 'user-1', toUserId: 'user-3' }),
    ).resolves.toMatchObject({ status: 'conflict', reason: 'stale_owner', session: { userId: 'user-2' } });
  });

  it("clears the session's sandbox in the same write as an owner transfer that releases it", async () => {
    const project = await createProject();
    const link = await linkRepository({ factoryProjectId: project.id });
    const session = await github.sessions.create({
      sessionId: '00000000-0000-4000-8000-000000000035',
      projectRepositoryId: link.id,
      orgId: 'org-1',
      userId: 'user-1',
      branch: 'user/session-owner-release',
      baseBranch: 'main',
    });
    await github.sessions.setSandbox({ id: session.id, sandboxId: 'vm-1', sandboxWorkdir: '/w' });

    await expect(
      github.sessions.transferOwner({
        sessionId: session.sessionId,
        expectedUserId: 'user-1',
        toUserId: 'user-2',
        releaseSandbox: true,
      }),
    ).resolves.toMatchObject({
      status: 'updated',
      releasedSandboxId: 'vm-1',
      session: { userId: 'user-2', sandboxId: null },
    });
    // A start the previous owner had in flight can't record its VM on the transferred session.
    await github.sessions.setSandbox({
      id: session.id,
      sandboxId: 'vm-1',
      sandboxWorkdir: '/w',
      expectedUserId: 'user-1',
    });
    await expect(github.sessions.getBySessionId(session.sessionId)).resolves.toMatchObject({ sandboxId: null });
    await github.sessions.setSandbox({
      id: session.id,
      sandboxId: 'vm-2',
      sandboxWorkdir: '/w',
      expectedUserId: 'user-2',
    });
    await expect(github.sessions.getBySessionId(session.sessionId)).resolves.toMatchObject({ sandboxId: 'vm-2' });
  });

  it('transfers a legacy shared session whose visibility was never written', async () => {
    const project = await createProject();
    const link = await linkRepository({ factoryProjectId: project.id });
    const session = await github.sessions.create({
      sessionId: '00000000-0000-4000-8000-000000000034',
      projectRepositoryId: link.id,
      orgId: 'org-1',
      userId: 'user-1',
      branch: 'user/session-legacy-visibility',
      baseBranch: 'main',
    });
    await backend.ops.updateMany('source_control_sessions', { session_id: session.sessionId }, { visibility: null });
    await expect(
      github.sessions.transferOwner({ sessionId: session.sessionId, expectedUserId: 'user-1', toUserId: 'user-2' }),
    ).resolves.toMatchObject({ status: 'updated', session: { userId: 'user-2', visibility: 'org' } });
  });

  it('records first_message_at write-once via markFirstMessage', async () => {
    const project = await createProject();
    const link = await linkRepository({ factoryProjectId: project.id });
    const session = await github.sessions.create({
      sessionId: '00000000-0000-4000-8000-000000000003',
      projectRepositoryId: link.id,
      orgId: 'org-1',
      userId: 'user-1',
      branch: 'user/session-00000000-0000-4000-8000-000000000003',
      baseBranch: 'main',
    });
    expect(session.firstMessageAt).toBeNull();

    await github.sessions.markFirstMessage({ sessionId: session.sessionId });
    const marked = await github.sessions.getBySessionId(session.sessionId);
    expect(marked?.firstMessageAt).toBeInstanceOf(Date);

    // A later call must not move the timestamp: the guarded update only
    // matches rows where the column is still NULL.
    await new Promise(resolve => setTimeout(resolve, 5));
    await github.sessions.markFirstMessage({ sessionId: session.sessionId });
    const again = await github.sessions.getBySessionId(session.sessionId);
    expect(again?.firstMessageAt?.getTime()).toBe(marked!.firstMessageAt!.getTime());

    // Sessions without a source-control row are a zero-row no-op.
    await expect(github.sessions.markFirstMessage({ sessionId: 'missing-session' })).resolves.toBeUndefined();
  });

  it('records first_meaningful_exec_at write-once via markFirstMeaningfulExec', async () => {
    const project = await createProject();
    const link = await linkRepository({ factoryProjectId: project.id });
    const session = await github.sessions.create({
      sessionId: '00000000-0000-4000-8000-000000000004',
      projectRepositoryId: link.id,
      orgId: 'org-1',
      userId: 'user-1',
      branch: 'user/session-00000000-0000-4000-8000-000000000004',
      baseBranch: 'main',
    });
    expect(session.firstMeaningfulExecAt).toBeNull();

    await github.sessions.markFirstMeaningfulExec({ sessionId: session.sessionId });
    const marked = await github.sessions.getBySessionId(session.sessionId);
    expect(marked?.firstMeaningfulExecAt).toBeInstanceOf(Date);

    // A later call must not move the timestamp: the guarded update only
    // matches rows where the column is still NULL.
    await new Promise(resolve => setTimeout(resolve, 5));
    await github.sessions.markFirstMeaningfulExec({ sessionId: session.sessionId });
    const again = await github.sessions.getBySessionId(session.sessionId);
    expect(again?.firstMeaningfulExecAt?.getTime()).toBe(marked!.firstMeaningfulExecAt!.getTime());

    // Sessions without a source-control row are a zero-row no-op.
    await expect(github.sessions.markFirstMeaningfulExec({ sessionId: 'missing-session' })).resolves.toBeUndefined();
  });

  it('records materialized_at write-once via sessions.markMaterialized', async () => {
    const project = await createProject();
    const link = await linkRepository({ factoryProjectId: project.id });
    const session = await github.sessions.create({
      sessionId: '00000000-0000-4000-8000-000000000005',
      projectRepositoryId: link.id,
      orgId: 'org-1',
      userId: 'user-1',
      branch: 'user/session-00000000-0000-4000-8000-000000000005',
      baseBranch: 'main',
    });
    expect(session.materializedAt).toBeNull();

    await github.sessions.markMaterialized({ id: session.id });
    const marked = await github.sessions.getBySessionId(session.sessionId);
    expect(marked?.materializedAt).toBeInstanceOf(Date);

    // A resume (second markMaterialized call) must not move the timestamp:
    // the guarded update only matches rows where the column is still NULL.
    // Without this, `materialize_s = materialized_at - created_at` counts the
    // entire idle-and-resume duration as initial-materialize latency.
    await new Promise(resolve => setTimeout(resolve, 5));
    await github.sessions.markMaterialized({ id: session.id });
    const again = await github.sessions.getBySessionId(session.sessionId);
    expect(again?.materializedAt?.getTime()).toBe(marked!.materializedAt!.getTime());
  });

  it('stamps materialized_at once when two replicas materialize the same session together', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'factory-source-control-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const replica = async () => {
      const storage = new LibSQLFactoryStorage({
        id: `source-control-${randomUUID()}`,
        url: `file:${join(dir, 'f.db')}`,
      });
      const replicaProjects = storage.registerDomain(new FactoryProjectsStorage());
      const sourceControl = storage.registerDomain(new SourceControlStorage());
      await storage.init();
      onTestFinished(() => storage.close());
      const announced: string[] = [];
      sourceControl.projectSessions.onAnnounced(scope => announced.push(scope.factoryProjectId));
      return { projects: replicaProjects, github: sourceControl.forIntegration('github'), announced };
    };
    const first = await replica();
    const second = await replica();
    const project = await first.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Race' } });
    const installation = await first.github.installations.upsert({
      orgId: 'org-1',
      connectedByUserId: 'user-1',
      externalId: 'race-installation',
    });
    const repository = await first.github.repositories.upsert({
      orgId: 'org-1',
      input: { installationId: installation.id, ...repositoryInput },
    });
    const connection = await first.github.connections.create({
      orgId: 'org-1',
      factoryProjectId: project.id,
      installationId: installation.id,
      createdByUserId: 'user-1',
    });
    const link = await first.github.projectRepositories.link({
      orgId: 'org-1',
      connectionId: connection.id,
      repositoryId: repository.id,
    });

    for (let attempt = 0; attempt < 10; attempt++) {
      const sessionId = randomUUID();
      const session = await first.github.sessions.create({
        sessionId,
        projectRepositoryId: link.id,
        factoryProjectId: project.id,
        orgId: 'org-1',
        userId: 'user-1',
        branch: `user/session-${sessionId}`,
        baseBranch: 'main',
      });
      first.announced.length = 0;
      second.announced.length = 0;

      await Promise.all([
        first.github.sessions.markMaterialized({ id: session.id }),
        second.github.sessions.markMaterialized({ id: session.id }),
      ]);

      expect([...first.announced, ...second.announced]).toEqual([project.id]);
    }
  });

  it('clears every owned source-control collection', async () => {
    const project = await createProject();
    const link = await linkRepository({ factoryProjectId: project.id });

    await domain.dangerouslyClearAll();

    expect(await github.installations.list({ orgId: 'org-1' })).toEqual([]);
    expect(await github.projectRepositories.get({ orgId: 'org-1', id: link.id })).toBeNull();
  });

  describe('session factory', () => {
    const sessionInput = (sessionId: string, projectRepositoryId: string, userId = 'user-1', branch = 'feat/x') => ({
      sessionId,
      projectRepositoryId,
      orgId: 'org-1',
      userId,
      branch,
      baseBranch: 'main',
    });

    /** A session row written the way the code before `factory_project_id` wrote it. */
    async function insertLegacySession(args: {
      sessionId: string;
      projectRepositoryId: string;
      userId?: string;
      branch?: string;
      createdAt: Date;
    }) {
      return backend.ops.insertOne<{ id: string }>('source_control_sessions', {
        session_id: args.sessionId,
        project_repository_id: args.projectRepositoryId,
        org_id: 'org-1',
        user_id: args.userId ?? 'user-1',
        branch: args.branch ?? 'feat/x',
        base_branch: 'main',
        title: null,
        visibility: null,
        sandbox_id: null,
        sandbox_workdir: null,
        materialized_at: null,
        first_message_at: null,
        created_at: args.createdAt,
        updated_at: args.createdAt,
      });
    }

    const factoryOf = async (sessionId: string) =>
      (
        await backend.ops.findOne<{ factory_project_id: string | null }>('source_control_sessions', {
          session_id: sessionId,
        })
      )?.factory_project_id;

    async function twoLinks(factoryProjectId: string) {
      const installation = await createInstallation(github);
      const first = await linkRepository({ factoryProjectId, installationId: installation.id });
      const second = await linkRepository({
        factoryProjectId,
        installationId: installation.id,
        repositoryExternalId: 'repo-2',
        repositorySlug: 'mastra-ai/second',
      });
      return { first, second };
    }

    it.each(['github-issue', 'github-pr'] as const)(
      'starts %s cards numbered 13 in two repositories and reuses retries (#28048)',
      async source => {
        const project = await createProject();
        const { first, second } = await twoLinks(project.id);
        const start = (projectRepositoryId: string, id: string) =>
          ensureFactorySourceSession({
            sourceControl: github,
            orgId: 'org-1',
            factoryProjectId: project.id,
            projectRepositoryId,
            branch: workItemBranch({ id, source, metadata: { number: 13 } }),
          });
        const a = await start(first.id, 'aaaaaaaa-0000-4000-8000-000000000001');
        const b = await start(second.id, 'bbbbbbbb-0000-4000-8000-000000000002');
        expect(a.branch).not.toBe(b.branch);
        expect(a.userId).toBe(b.userId);
        expect(a.sessionId).not.toBe(b.sessionId);
        expect(await start(first.id, 'aaaaaaaa-0000-4000-8000-000000000001')).toEqual(a);
        expect(await github.sessions.listByProjectRepository({ projectRepositoryId: first.id })).toHaveLength(1);
        expect(await github.sessions.listByProjectRepository({ projectRepositoryId: second.id })).toHaveLength(1);
      },
    );

    it.each(['github-issue', 'github-pr'] as const)(
      'reuses an existing legacy %s branch only on its repository link',
      async source => {
        const project = await createProject();
        const { first, second } = await twoLinks(project.id);
        const branch = source === 'github-pr' ? 'factory/pr-13' : 'factory/issue-13';
        const existing = await github.sessions.create(sessionInput('legacy-card', first.id, 'user-1', branch));
        const start = (projectRepositoryId: string, id: string) =>
          ensureFactorySourceSession({
            sourceControl: github,
            orgId: 'org-1',
            factoryProjectId: project.id,
            projectRepositoryId,
            branch: workItemBranch({ id, source, metadata: { number: 13 } }),
          });
        const resumed = await start(first.id, 'aaaaaaaa-0000-4000-8000-000000000001');
        expect(resumed).toMatchObject({ sessionId: existing.sessionId, branch });
        const fresh = await start(second.id, 'bbbbbbbb-0000-4000-8000-000000000002');
        expect(fresh.sessionId).not.toBe(existing.sessionId);
        expect(fresh.branch).not.toBe(branch);
        expect(await github.sessions.listByProjectRepository({ projectRepositoryId: first.id })).toHaveLength(1);
      },
    );

    it('create derives the factory from the link and rejects a mismatching one', async () => {
      const project = await createProject();
      const other = await createProject({ name: 'other' });
      const link = await linkRepository({ factoryProjectId: project.id });

      const session = await github.sessions.create(sessionInput('00000000-0000-4000-8000-000000000101', link.id));
      expect(session.factoryProjectId).toBe(project.id);
      expect(await factoryOf(session.sessionId)).toBe(project.id);
      expect(
        await github.sessions.create({
          ...sessionInput('00000000-0000-4000-8000-000000000102', link.id),
          factoryProjectId: project.id,
        }),
      ).toMatchObject({ id: session.id });
      await expect(
        github.sessions.create({
          ...sessionInput('00000000-0000-4000-8000-000000000103', link.id, 'user-1', 'feat/y'),
          factoryProjectId: other.id,
        }),
      ).rejects.toThrow(/does not match/);
      expect(
        await github.sessions.getForBranch({ factoryProjectId: project.id, userId: 'user-1', branch: 'feat/x' }),
      ).toMatchObject({ id: session.id });
      expect(
        await github.sessions.getForBranch({ projectRepositoryId: link.id, userId: 'user-1', branch: 'feat/x' }),
      ).toMatchObject({ id: session.id });
    });

    it('rejects the same (factory, user, branch) across two links and allows it across two factories', async () => {
      const project = await createProject();
      const other = await createProject({ name: 'other' });
      const { first, second } = await twoLinks(project.id);
      const elsewhere = await linkRepository({ factoryProjectId: other.id });

      const session = await github.sessions.create(sessionInput('00000000-0000-4000-8000-000000000111', first.id));
      // Reuse stays keyed by the link; the same branch on another link of the factory is a violation.
      expect((await github.sessions.create(sessionInput('00000000-0000-4000-8000-000000000111', first.id))).id).toBe(
        session.id,
      );
      await expect(
        github.sessions.create(sessionInput('00000000-0000-4000-8000-000000000112', second.id)),
      ).rejects.toMatchObject({
        name: 'SessionBranchHeldError',
        sessionId: session.sessionId,
        branch: 'feat/x',
        message: expect.stringContaining(session.sessionId),
      });
      const forced = await insertLegacySession({
        sessionId: '00000000-0000-4000-8000-000000000113',
        projectRepositoryId: second.id,
        createdAt: new Date(),
      });
      await expect(
        backend.ops.updateMany('source_control_sessions', { id: forced.id }, { factory_project_id: project.id }),
      ).rejects.toBeInstanceOf(UniqueViolationError);
      const otherFactory = await github.sessions.create(
        sessionInput('00000000-0000-4000-8000-000000000114', elsewhere.id),
      );
      expect(otherFactory.factoryProjectId).toBe(other.id);
      expect(otherFactory.id).not.toBe(session.id);
    });

    it('backfills factory_project_id on legacy rows, reports stale links and keeps the oldest of a collision', async () => {
      const project = await createProject();
      const { first, second } = await twoLinks(project.id);
      const plain = await insertLegacySession({
        sessionId: '00000000-0000-4000-8000-000000000121',
        projectRepositoryId: first.id,
        branch: 'solo',
        createdAt: new Date(Date.UTC(2026, 0, 1)),
      });
      const older = await insertLegacySession({
        sessionId: '00000000-0000-4000-8000-000000000122',
        projectRepositoryId: first.id,
        createdAt: new Date(Date.UTC(2026, 0, 2)),
      });
      const newer = await insertLegacySession({
        sessionId: '00000000-0000-4000-8000-000000000123',
        projectRepositoryId: second.id,
        createdAt: new Date(Date.UTC(2026, 0, 3)),
      });
      const stale = await insertLegacySession({
        sessionId: '00000000-0000-4000-8000-000000000124',
        projectRepositoryId: '00000000-0000-4000-8000-0000000000ff',
        branch: 'stale',
        createdAt: new Date(Date.UTC(2026, 0, 4)),
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await domain.init();
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0]![0]).toContain('1 sessions have no resolvable factory, 1 sessions collide');

        expect(await factoryOf('00000000-0000-4000-8000-000000000121')).toBe(project.id);
        expect(await factoryOf('00000000-0000-4000-8000-000000000122')).toBe(project.id);
        expect(await factoryOf('00000000-0000-4000-8000-000000000123')).toBeNull();
        expect(await factoryOf('00000000-0000-4000-8000-000000000124')).toBeNull();
        const ids = (await backend.ops.findMany<{ id: string }>('source_control_sessions', {})).map(r => r.id).sort();
        expect(ids).toEqual([plain.id, older.id, newer.id, stale.id].sort());

        // Re-running reports the same rows and changes nothing.
        const before = await backend.ops.findMany('source_control_sessions', {}, { orderBy: [['id', 'asc']] });
        await domain.init();
        expect(warn).toHaveBeenCalledTimes(2);
        expect(await backend.ops.findMany('source_control_sessions', {}, { orderBy: [['id', 'asc']] })).toEqual(before);
      } finally {
        warn.mockRestore();
      }
    });

    it('never reuses a session the migration left without factory ownership', async () => {
      const project = await createProject();
      const { first, second } = await twoLinks(project.id);
      await insertLegacySession({
        sessionId: '00000000-0000-4000-8000-000000000131',
        projectRepositoryId: first.id,
        createdAt: new Date(Date.UTC(2026, 0, 1)),
      });
      await insertLegacySession({
        sessionId: '00000000-0000-4000-8000-000000000132',
        projectRepositoryId: second.id,
        createdAt: new Date(Date.UTC(2026, 0, 2)),
      });
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      await domain.init();
      expect(await factoryOf('00000000-0000-4000-8000-000000000132')).toBeNull();

      // Same owner, link and branch as the collision loser: rejected instead of returned unowned.
      const attempt = github.sessions.create({
        ...sessionInput('00000000-0000-4000-8000-000000000133', second.id),
        factoryProjectId: project.id,
      });
      await expect(attempt).rejects.toBeInstanceOf(SessionOwnershipMismatchError);
      await expect(attempt).rejects.toMatchObject({ sessionId: '00000000-0000-4000-8000-000000000132' });
    });

    it('create rejects a caller from another organization', async () => {
      const project = await createProject();
      const link = await linkRepository({ factoryProjectId: project.id });
      await expect(
        github.sessions.create({ ...sessionInput('00000000-0000-4000-8000-000000000141', link.id), orgId: 'org-2' }),
      ).rejects.toThrow(/not found/);
      expect(await factoryOf('00000000-0000-4000-8000-000000000141')).toBeUndefined();
    });

    it('listByProject spans the links of one project within the handle integration and respects visibility', async () => {
      const project = await createProject();
      const other = await createProject({ name: 'other' });
      const { first, second } = await twoLinks(project.id);
      const gitlabLink = await linkRepository({ handle: gitlab, factoryProjectId: project.id });
      const elsewhere = await linkRepository({ factoryProjectId: other.id });

      const a = await github.sessions.create(
        sessionInput('00000000-0000-4000-8000-000000000131', first.id, 'user-1', 'a'),
      );
      const b = await github.sessions.create(
        sessionInput('00000000-0000-4000-8000-000000000132', second.id, 'user-2', 'b'),
      );
      const mine = await github.sessions.create({
        ...sessionInput('00000000-0000-4000-8000-000000000133', second.id, 'user-2', 'c'),
        visibility: 'private',
      });
      await github.sessions.create({
        ...sessionInput('00000000-0000-4000-8000-000000000134', first.id, 'user-1', 'd'),
        visibility: 'private',
      });
      const viaGitlab = await gitlab.sessions.create(
        sessionInput('00000000-0000-4000-8000-000000000135', gitlabLink.id, 'user-1', 'e'),
      );
      await github.sessions.create(sessionInput('00000000-0000-4000-8000-000000000136', elsewhere.id, 'user-1', 'a'));

      const listed = await github.sessions.listByProject({
        orgId: 'org-1',
        factoryProjectId: project.id,
        viewerUserId: 'user-2',
      });
      expect(listed.map(s => s.id).sort()).toEqual([a.id, b.id, mine.id].sort());
      expect(
        (
          await gitlab.sessions.listByProject({ orgId: 'org-1', factoryProjectId: project.id, viewerUserId: 'user-1' })
        ).map(s => s.id),
      ).toEqual([viaGitlab.id]);
      expect(
        await github.sessions.listByProject({ orgId: 'org-2', factoryProjectId: project.id, viewerUserId: 'user-2' }),
      ).toEqual([]);
    });

    it('session repository rows round-trip, are unique per (session, link) and go away with the session', async () => {
      const project = await createProject();
      const { first, second } = await twoLinks(project.id);
      const session = await github.sessions.create(sessionInput('00000000-0000-4000-8000-000000000141', first.id));

      const pushed = await github.sessionRepositories.upsert({
        sessionId: session.sessionId,
        projectRepositoryId: first.id,
        branch: 'feat/x',
      });
      expect(pushed).toMatchObject({ branch: 'feat/x', changeRequestId: null, changeRequestUrl: null });
      const withPr = await github.sessionRepositories.upsert({
        sessionId: session.sessionId,
        projectRepositoryId: first.id,
        branch: 'feat/x',
        changeRequestId: '42',
        changeRequestUrl: 'https://example.test/pr/42',
      });
      expect(withPr.id).toBe(pushed.id);
      expect(withPr.createdAt).toEqual(pushed.createdAt);
      expect(withPr).toMatchObject({ changeRequestId: '42', changeRequestUrl: 'https://example.test/pr/42' });
      await github.sessionRepositories.upsert({
        sessionId: session.sessionId,
        projectRepositoryId: second.id,
        branch: 'feat/x',
      });
      const rows = await github.sessionRepositories.listBySession({ sessionId: session.sessionId });
      expect(rows.map(r => r.projectRepositoryId)).toEqual([first.id, second.id]);
      expect(await backend.ops.findMany('source_control_session_repositories', {})).toHaveLength(2);

      await github.sessions.delete(session.id);
      expect(await github.sessionRepositories.listBySession({ sessionId: session.sessionId })).toEqual([]);
      expect(await backend.ops.findMany('source_control_session_repositories', {})).toHaveLength(0);
    });

    it('session repository upserts keep every field the input omits', async () => {
      const project = await createProject();
      const { first, second } = await twoLinks(project.id);
      const session = await github.sessions.create(sessionInput('00000000-0000-4000-8000-000000000142', first.id));
      const key = { sessionId: session.sessionId, projectRepositoryId: first.id };

      const pushedAt = new Date('2026-10-01T00:00:00.000Z');
      await github.sessionRepositories.upsert({ ...key, branch: 'feat/x', pushedAt });
      // A change request recorded without a branch keeps the pushed branch.
      const withPr = await github.sessionRepositories.upsert({
        ...key,
        fallbackBranch: 'ignored-on-update',
        changeRequestId: '42',
        changeRequestUrl: 'https://example.test/pr/42',
      });
      expect(withPr).toMatchObject({ branch: 'feat/x', changeRequestId: '42', pushedAt });
      // A later push keeps the change request.
      const pushedAgain = await github.sessionRepositories.upsert({ ...key, branch: 'feat/x' });
      expect(pushedAgain).toMatchObject({ changeRequestId: '42', changeRequestUrl: 'https://example.test/pr/42' });
      expect(pushedAgain.pushedAt.getTime()).toBeGreaterThan(pushedAt.getTime());

      // A first record with no branch uses the fallback; none at all is an error.
      const fromPr = await github.sessionRepositories.upsert({
        sessionId: session.sessionId,
        projectRepositoryId: second.id,
        fallbackBranch: 'feat/head-ref',
        changeRequestId: '43',
        changeRequestUrl: 'https://example.test/pr/43',
      });
      expect(fromPr).toMatchObject({ branch: 'feat/head-ref', changeRequestId: '43' });
      await expect(
        github.sessionRepositories.upsert({ sessionId: 'other-session', projectRepositoryId: first.id }),
      ).rejects.toThrow(/needs a branch/);
    });

    it('unlink removes the link sessions and their repository rows', async () => {
      const project = await createProject();
      const { first, second } = await twoLinks(project.id);
      const session = await github.sessions.create(sessionInput('00000000-0000-4000-8000-000000000151', first.id));
      const kept = await github.sessions.create(
        sessionInput('00000000-0000-4000-8000-000000000152', second.id, 'user-1', 'other'),
      );
      await github.sessionRepositories.upsert({
        sessionId: session.sessionId,
        projectRepositoryId: second.id,
        branch: 'feat/x',
      });
      await github.sessionRepositories.upsert({
        sessionId: kept.sessionId,
        projectRepositoryId: first.id,
        branch: 'other',
      });
      await github.sessionRepositories.upsert({
        sessionId: kept.sessionId,
        projectRepositoryId: second.id,
        branch: 'other',
      });

      await github.projectRepositories.unlink({ orgId: 'org-1', id: first.id });

      expect(await github.sessions.getBySessionId(session.sessionId)).toBeNull();
      expect(await github.sessions.getBySessionId(kept.sessionId)).toMatchObject({ id: kept.id });
      expect(
        (await github.sessionRepositories.listBySession({ sessionId: kept.sessionId })).map(r => r.projectRepositoryId),
      ).toEqual([second.id]);
      expect(await backend.ops.findMany('source_control_session_repositories', {})).toHaveLength(1);
    });

    it('deleting a connection removes its sessions and every repository row touching them or its links', async () => {
      const project = await createProject();
      const removedLink = await linkRepository({ factoryProjectId: project.id });
      const otherInstallation = await createInstallation(github, { externalId: 'other-installation' });
      const keptLink = await linkRepository({
        factoryProjectId: project.id,
        installationId: otherInstallation.id,
        repositoryExternalId: 'repo-2',
        repositorySlug: 'mastra-ai/second',
      });
      expect(keptLink.connectionId).not.toBe(removedLink.connectionId);
      const removed = await github.sessions.create(
        sessionInput('00000000-0000-4000-8000-000000000161', removedLink.id),
      );
      const kept = await github.sessions.create(
        sessionInput('00000000-0000-4000-8000-000000000162', keptLink.id, 'user-1', 'other'),
      );
      // The removed session's row on the surviving connection's link.
      await github.sessionRepositories.upsert({
        sessionId: removed.sessionId,
        projectRepositoryId: keptLink.id,
        branch: 'feat/x',
      });
      // The surviving session's row on the removed link.
      await github.sessionRepositories.upsert({
        sessionId: kept.sessionId,
        projectRepositoryId: removedLink.id,
        branch: 'other',
      });
      // Unrelated to the removed connection.
      await github.sessionRepositories.upsert({
        sessionId: kept.sessionId,
        projectRepositoryId: keptLink.id,
        branch: 'other',
      });

      expect(await github.connections.delete({ orgId: 'org-1', id: removedLink.connectionId })).toBe(true);

      expect(await github.sessions.getBySessionId(removed.sessionId)).toBeNull();
      expect(await github.sessionRepositories.listBySession({ sessionId: removed.sessionId })).toEqual([]);
      expect(await github.sessions.getBySessionId(kept.sessionId)).toMatchObject({ id: kept.id });
      expect(
        (await github.sessionRepositories.listBySession({ sessionId: kept.sessionId })).map(r => r.projectRepositoryId),
      ).toEqual([keptLink.id]);
      expect(await backend.ops.findMany('source_control_session_repositories', {})).toHaveLength(1);
    });

    it('the in-memory handle mirrors factory derivation, listByProject and session repositories', async () => {
      const store = new SourceControlStorageInMemory('github');
      const installation = await store.installations.upsert({
        orgId: 'org-1',
        connectedByUserId: 'user-1',
        externalId: 'inst',
      });
      const repoA = await store.repositories.upsert({
        orgId: 'org-1',
        input: { installationId: installation.id, externalId: 'a', slug: 'acme/a', defaultBranch: 'main' },
      });
      const repoB = await store.repositories.upsert({
        orgId: 'org-1',
        input: { installationId: installation.id, externalId: 'b', slug: 'acme/b', defaultBranch: 'main' },
      });
      const connection = await store.connections.create({
        orgId: 'org-1',
        factoryProjectId: 'project-1',
        installationId: installation.id,
        createdByUserId: 'user-1',
      });
      const linkInput = { orgId: 'org-1', connectionId: connection.id, ...projectRepositoryInput };
      const first = await store.projectRepositories.link({ ...linkInput, repositoryId: repoA.id });
      const second = await store.projectRepositories.link({ ...linkInput, repositoryId: repoB.id });

      const session = await store.sessions.create(sessionInput('s-1', first.id));
      expect(session.factoryProjectId).toBe('project-1');
      expect((await store.sessions.create(sessionInput('s-1', first.id))).id).toBe(session.id);
      await expect(store.sessions.create(sessionInput('s-2', second.id))).rejects.toBeInstanceOf(UniqueViolationError);
      // Callers pass the factory too; it must not widen reuse to another link's session.
      expect(
        (await store.sessions.create({ ...sessionInput('s-1', first.id), factoryProjectId: 'project-1' })).id,
      ).toBe(session.id);
      await expect(
        store.sessions.create({ ...sessionInput('s-2', second.id), factoryProjectId: 'project-1' }),
      ).rejects.toBeInstanceOf(UniqueViolationError);
      await expect(
        store.sessions.create({ ...sessionInput('s-3', first.id, 'user-1', 'y'), factoryProjectId: 'project-2' }),
      ).rejects.toThrow(/does not match/);
      const priv = await store.sessions.create({
        ...sessionInput('s-4', second.id, 'user-2', 'z'),
        visibility: 'private',
      });
      const listFor = async (viewerUserId: string) =>
        (await store.sessions.listByProject({ orgId: 'org-1', factoryProjectId: 'project-1', viewerUserId })).map(
          s => s.id,
        );
      expect(await listFor('user-1')).toEqual([session.id]);
      expect(await listFor('user-2')).toEqual([session.id, priv.id]);
      expect(
        await store.sessions.getForBranch({ factoryProjectId: 'project-1', userId: 'user-1', branch: 'feat/x' }),
      ).toBe(session);

      const row = await store.sessionRepositories.upsert({
        sessionId: 's-1',
        projectRepositoryId: second.id,
        branch: 'feat/x',
      });
      const updated = await store.sessionRepositories.upsert({
        sessionId: 's-1',
        projectRepositoryId: second.id,
        changeRequestId: '7',
      });
      expect(updated.id).toBe(row.id);
      expect(updated).toMatchObject({ branch: 'feat/x', changeRequestId: '7' });
      expect(
        await store.sessionRepositories.upsert({ sessionId: 's-1', projectRepositoryId: second.id, branch: 'feat/y' }),
      ).toMatchObject({ branch: 'feat/y', changeRequestId: '7' });
      expect(
        await store.sessionRepositories.upsert({
          sessionId: 's-1',
          projectRepositoryId: first.id,
          fallbackBranch: 'fb',
        }),
      ).toMatchObject({ branch: 'fb' });
      await expect(
        store.sessionRepositories.upsert({ sessionId: 's-2', projectRepositoryId: first.id }),
      ).rejects.toThrow(/needs a branch/);
      expect(await store.sessionRepositories.listBySession({ sessionId: 's-1' })).toHaveLength(2);
      await store.sessions.delete(session.id);
      expect(await store.sessionRepositories.listBySession({ sessionId: 's-1' })).toEqual([]);

      const another = await store.sessions.create(sessionInput('s-2', first.id));
      await store.sessionRepositories.upsert({ sessionId: 's-2', projectRepositoryId: second.id, branch: 'feat/y' });
      expect(await store.connections.delete({ orgId: 'org-1', id: connection.id })).toBe(true);
      expect(await store.sessions.getBySessionId(another.sessionId)).toBeNull();
      expect(await store.sessionRepositories.listBySession({ sessionId: 's-2' })).toEqual([]);
      expect(await store.projectRepositories.get({ orgId: 'org-1', id: second.id })).toBeNull();
    });
  });

  describe('environment', () => {
    /** Links under their own installation + connection so one project can hold the same slug several times. */
    async function linkUnderOwnInstallation(args: {
      factoryProjectId: string;
      externalId: string;
      slug: string;
      createdAt: Date;
      handle?: SourceControlStorageHandle;
    }): Promise<ProjectRepository> {
      const handle = args.handle ?? github;
      const installation = await createInstallation(handle, { externalId: `installation-${args.externalId}` });
      const repository = await handle.repositories.upsert({
        orgId: 'org-1',
        input: { installationId: installation.id, ...repositoryInput, externalId: args.externalId, slug: args.slug },
      });
      const connection = await handle.connections.create({
        orgId: 'org-1',
        factoryProjectId: args.factoryProjectId,
        installationId: installation.id,
        createdByUserId: 'user-1',
      });
      const link = await handle.projectRepositories.link({
        orgId: 'org-1',
        connectionId: connection.id,
        repositoryId: repository.id,
        ...projectRepositoryInput,
      });
      await backend.ops.updateMany('factory_project_repositories', { id: link.id }, { created_at: args.createdAt });
      return link;
    }

    /** Put rows back into the shape they had before the environment columns existed. */
    async function resetToPreEnvironmentShape(projectId: string): Promise<void> {
      await backend.ops.updateMany('factory_project_repositories', {}, { position: 0, in_environment: true });
      await backend.ops.updateMany(
        'factory_projects',
        { id: projectId },
        { sandbox_working_directory: null, environment_backfilled_at: null },
      );
    }

    async function snapshot() {
      return {
        projects: await backend.ops.findMany('factory_projects', {}, { orderBy: [['id', 'asc']] }),
        links: await backend.ops.findMany('factory_project_repositories', {}, { orderBy: [['id', 'asc']] }),
      };
    }

    const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second));

    async function seedDuplicateSlugProject() {
      const project = await createProject();
      const first = await linkUnderOwnInstallation({
        factoryProjectId: project.id,
        externalId: 'r1',
        slug: 'mastra-ai/mastra',
        createdAt: at(1),
      });
      const second = await linkUnderOwnInstallation({
        factoryProjectId: project.id,
        externalId: 'r2',
        slug: 'mastra-ai/mastra',
        createdAt: at(2),
        handle: gitlab,
      });
      const third = await linkUnderOwnInstallation({
        factoryProjectId: project.id,
        externalId: 'r3',
        slug: 'mastra-ai/docs',
        createdAt: at(3),
      });
      const fourth = await linkUnderOwnInstallation({
        factoryProjectId: project.id,
        externalId: 'r4',
        slug: 'mastra-ai/mastra',
        createdAt: at(4),
      });
      await resetToPreEnvironmentShape(project.id);
      return { project, first, second, third, fourth };
    }

    it('backfills positions and dedupes slugs without using a repository checkout as the workspace root', async () => {
      const { project, first, second, third, fourth } = await seedDuplicateSlugProject();

      await domain.init();

      const linkRow = async (id: string) =>
        backend.ops.findOne<{ position: number; in_environment: boolean }>('factory_project_repositories', { id });
      expect(await linkRow(first.id)).toMatchObject({ position: 1, in_environment: true });
      expect(await linkRow(second.id)).toMatchObject({ position: 2, in_environment: false });
      expect(await linkRow(third.id)).toMatchObject({ position: 3, in_environment: true });
      expect(await linkRow(fourth.id)).toMatchObject({ position: 4, in_environment: false });
      expect(await projects.getById({ id: project.id })).toMatchObject({
        sandboxWorkingDirectory: null,
        sandboxSettings: null,
      });
    });

    it('is a no-op when re-run', async () => {
      const { project } = await seedDuplicateSlugProject();
      await domain.init();
      const before = await snapshot();

      await domain.init();
      expect(await snapshot()).toEqual(before);

      // Same when the project is selected again but its links already carry positions.
      await backend.ops.updateMany('factory_projects', { id: project.id }, { environment_backfilled_at: null });
      await domain.init();
      const again = await snapshot();
      // Only the marker moves; every other column and every link is untouched.
      const stripMarker = (rows: Array<Record<string, unknown>>) =>
        rows.map(({ environment_backfilled_at: _marker, ...row }) => row);
      expect(stripMarker(again.projects)).toEqual(stripMarker(before.projects));
      expect(again.links).toEqual(before.links);
    });

    it('leaves new project workdirs and resources unconfigured across initialization', async () => {
      const withLink = await createProject({ name: 'with link' });
      const withoutLink = await createProject({ name: 'without link' });
      expect(await projects.getById({ id: withLink.id })).toMatchObject({
        sandboxWorkingDirectory: null,
        sandboxSettings: null,
        workspaceSetupCommand: null,
        activeTemplateId: null,
        activeTemplateHeads: null,
      });
      await linkUnderOwnInstallation({
        factoryProjectId: withLink.id,
        externalId: 'r1',
        slug: 'mastra-ai/mastra',
        createdAt: at(1),
      });

      await domain.init();

      expect(await projects.getById({ id: withLink.id })).toMatchObject({
        sandboxWorkingDirectory: null,
        sandboxSettings: null,
      });
      expect(await projects.getById({ id: withoutLink.id })).toMatchObject({
        sandboxWorkingDirectory: null,
        sandboxSettings: null,
      });
    });

    it('adds the project columns itself when the projects domain has not initialized yet', async () => {
      const fresh = new LibSQLFactoryStorage({ id: 'source-control-order-test', url: ':memory:' });
      const sourceControl = fresh.registerDomain(new SourceControlStorage());
      const projectsDomain = fresh.registerDomain(new FactoryProjectsStorage());
      try {
        await sourceControl.init();
        expect(
          await fresh.ops.findMany(
            'factory_projects',
            { environment_backfilled_at: null },
            { orderBy: [['id', 'asc']] },
          ),
        ).toEqual([]);

        await Promise.all([sourceControl.init(), projectsDomain.init()]);
        const created = await projectsDomain.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Late' } });
        expect(created.sandboxSettings).toBeNull();
      } finally {
        await fresh.close();
      }
    });

    it('never overwrites values a user set between boots', async () => {
      const { project, second } = await seedDuplicateSlugProject();
      await domain.init();
      await projects.update({
        orgId: 'org-1',
        id: project.id,
        input: { sandboxWorkingDirectory: '/workspace/custom' },
      });
      await gitlab.projectRepositories.update({ orgId: 'org-1', id: second.id, input: { inEnvironment: true } });
      await projects.update({ orgId: 'org-1', id: project.id, input: { sandboxSettings: { cpuCount: 2 } } });
      await backend.ops.updateMany('factory_projects', { id: project.id }, { environment_backfilled_at: null });

      await domain.init();

      expect(await projects.getById({ id: project.id })).toMatchObject({
        sandboxWorkingDirectory: '/workspace/custom',
        sandboxSettings: { cpuCount: 2 },
      });
      expect(await gitlab.projectRepositories.get({ orgId: 'org-1', id: second.id })).toMatchObject({
        position: 2,
        inEnvironment: true,
      });
    });

    it('link assigns the next position and keeps a duplicate slug out of the environment', async () => {
      const project = await createProject();
      const first = await linkUnderOwnInstallation({
        factoryProjectId: project.id,
        externalId: 'r1',
        slug: 'mastra-ai/mastra',
        createdAt: at(1),
      });
      const duplicate = await linkUnderOwnInstallation({
        factoryProjectId: project.id,
        externalId: 'r2',
        slug: 'mastra-ai/mastra',
        createdAt: at(2),
        handle: gitlab,
      });
      const other = await linkUnderOwnInstallation({
        factoryProjectId: project.id,
        externalId: 'r3',
        slug: 'mastra-ai/docs',
        createdAt: at(3),
      });

      expect(first).toMatchObject({ position: 1, inEnvironment: true, lastBuildStatus: 'unbuilt' });
      expect(duplicate).toMatchObject({ position: 2, inEnvironment: false });
      expect(other).toMatchObject({ position: 3, inEnvironment: true });
    });

    it('listByProject orders by position within the handle integration', async () => {
      const project = await createProject();
      const a = await linkUnderOwnInstallation({
        factoryProjectId: project.id,
        externalId: 'r1',
        slug: 'mastra-ai/a',
        createdAt: at(1),
      });
      const b = await linkUnderOwnInstallation({
        factoryProjectId: project.id,
        externalId: 'r2',
        slug: 'mastra-ai/b',
        createdAt: at(2),
      });
      const c = await linkUnderOwnInstallation({
        factoryProjectId: project.id,
        externalId: 'r3',
        slug: 'mastra-ai/c',
        createdAt: at(3),
        handle: gitlab,
      });
      await github.projectRepositories.update({ orgId: 'org-1', id: a.id, input: { position: 5 } });

      expect(
        (await github.projectRepositories.listByProject({ orgId: 'org-1', factoryProjectId: project.id })).map(
          link => link.id,
        ),
      ).toEqual([b.id, a.id]);
      expect(
        (await gitlab.projectRepositories.listByProject({ orgId: 'org-1', factoryProjectId: project.id })).map(
          link => link.id,
        ),
      ).toEqual([c.id]);
      expect(
        await github.projectRepositories.listByProject({ orgId: 'other-org', factoryProjectId: project.id }),
      ).toEqual([]);
    });

    it('update round-trips position and inEnvironment; setBuildStatus records the last build', async () => {
      const project = await createProject();
      const link = await linkRepository({ factoryProjectId: project.id });

      const updated = await github.projectRepositories.update({
        orgId: 'org-1',
        id: link.id,
        input: { position: 7, inEnvironment: false },
      });
      expect(updated).toMatchObject({ position: 7, inEnvironment: false, lastBuildStatus: 'unbuilt' });

      expect(
        await github.projectRepositories.setBuildStatus({
          orgId: 'org-1',
          id: link.id,
          status: 'failed',
          error: 'pnpm install exited 1',
        }),
      ).toMatchObject({ lastBuildStatus: 'failed', lastBuildError: 'pnpm install exited 1' });
      expect(
        await github.projectRepositories.setBuildStatus({ orgId: 'other-org', id: link.id, status: 'configured' }),
      ).toBeNull();
    });

    it('the in-memory handle mirrors link ordering, dedupe, listByProject and setBuildStatus', async () => {
      const store = new SourceControlStorageInMemory();
      const installation = await store.installations.upsert({
        orgId: 'org-1',
        connectedByUserId: 'user-1',
        externalId: '1',
      });
      const connection = await store.connections.create({
        orgId: 'org-1',
        factoryProjectId: 'project-1',
        installationId: installation.id,
        createdByUserId: 'user-1',
      });
      const linkSlug = async (externalId: string, slug: string) => {
        const repository = await store.repositories.upsert({
          orgId: 'org-1',
          input: { installationId: installation.id, externalId, slug, defaultBranch: 'main' },
        });
        return store.projectRepositories.link({
          orgId: 'org-1',
          connectionId: connection.id,
          repositoryId: repository.id,
          ...projectRepositoryInput,
        });
      };
      const first = await linkSlug('1', 'mastra-ai/mastra');
      const duplicate = await linkSlug('2', 'mastra-ai/mastra');
      const other = await linkSlug('3', 'mastra-ai/docs');
      expect(first).toMatchObject({ position: 1, inEnvironment: true });
      expect(duplicate).toMatchObject({ position: 2, inEnvironment: false });
      expect(other).toMatchObject({ position: 3, inEnvironment: true });

      await store.projectRepositories.update({ orgId: 'org-1', id: first.id, input: { position: 9 } });
      expect(
        (await store.projectRepositories.listByProject({ orgId: 'org-1', factoryProjectId: 'project-1' })).map(
          link => link.id,
        ),
      ).toEqual([duplicate.id, other.id, first.id]);
      expect(
        await store.projectRepositories.setBuildStatus({
          orgId: 'org-1',
          id: other.id,
          status: 'configured',
        }),
      ).toMatchObject({ lastBuildStatus: 'configured', lastBuildError: null });
    });
  });
});

describe('SourceControlStorageInMemory sessions', () => {
  it('records materialized_at write-once', async () => {
    const store = new SourceControlStorageInMemory();
    const installation = await store.installations.upsert({
      orgId: 'org-1',
      connectedByUserId: 'user-1',
      externalId: '1',
    });
    const repository = await store.repositories.upsert({
      orgId: 'org-1',
      input: { installationId: installation.id, externalId: '2', slug: 'mastra-ai/mastra', defaultBranch: 'main' },
    });
    const connection = await store.connections.create({
      orgId: 'org-1',
      factoryProjectId: 'project-1',
      installationId: installation.id,
      createdByUserId: 'user-1',
    });
    const link = await store.projectRepositories.link({
      orgId: 'org-1',
      connectionId: connection.id,
      repositoryId: repository.id,
    });
    const session = await store.sessions.create({
      sessionId: '00000000-0000-4000-8000-00000000aaaa',
      projectRepositoryId: link.id,
      orgId: 'org-1',
      userId: 'user-1',
      branch: 'user/session-00000000-0000-4000-8000-00000000aaaa',
      baseBranch: 'main',
    });
    expect(session.materializedAt).toBeNull();

    await store.sessions.markMaterialized({ id: session.id });
    const first = await store.sessions.getBySessionId(session.sessionId);
    expect(first?.materializedAt).toBeInstanceOf(Date);

    await new Promise(resolve => setTimeout(resolve, 5));
    await store.sessions.markMaterialized({ id: session.id });
    const second = await store.sessions.getBySessionId(session.sessionId);
    expect(second?.materializedAt?.getTime()).toBe(first!.materializedAt!.getTime());
  });

  it("clears the session's sandbox in the same write as an owner transfer that releases it", async () => {
    const store = new SourceControlStorageInMemory();
    const installation = await store.installations.upsert({
      orgId: 'org-1',
      connectedByUserId: 'user-1',
      externalId: '1',
    });
    const repository = await store.repositories.upsert({
      orgId: 'org-1',
      input: { installationId: installation.id, externalId: '2', slug: 'mastra-ai/mastra', defaultBranch: 'main' },
    });
    const connection = await store.connections.create({
      orgId: 'org-1',
      factoryProjectId: 'project-1',
      installationId: installation.id,
      createdByUserId: 'user-1',
    });
    const link = await store.projectRepositories.link({
      orgId: 'org-1',
      connectionId: connection.id,
      repositoryId: repository.id,
    });
    const session = await store.sessions.create({
      sessionId: '00000000-0000-4000-8000-00000000aab0',
      projectRepositoryId: link.id,
      orgId: 'org-1',
      userId: 'user-1',
      branch: 'user/session-00000000-0000-4000-8000-00000000aab0',
      baseBranch: 'main',
    });
    await store.sessions.setSandbox({ id: session.id, sandboxId: 'vm-1', sandboxWorkdir: '/w' });

    await expect(
      store.sessions.transferOwner({
        sessionId: session.sessionId,
        expectedUserId: 'user-1',
        toUserId: 'user-2',
        releaseSandbox: true,
      }),
    ).resolves.toMatchObject({
      status: 'updated',
      releasedSandboxId: 'vm-1',
      session: { userId: 'user-2', sandboxId: null },
    });
    // A start the previous owner had in flight can't record its VM on the transferred session.
    await store.sessions.setSandbox({
      id: session.id,
      sandboxId: 'vm-1',
      sandboxWorkdir: '/w',
      expectedUserId: 'user-1',
    });
    await expect(store.sessions.getBySessionId(session.sessionId)).resolves.toMatchObject({ sandboxId: null });
    await store.sessions.setSandbox({
      id: session.id,
      sandboxId: 'vm-2',
      sandboxWorkdir: '/w',
      expectedUserId: 'user-2',
    });
    await expect(store.sessions.getBySessionId(session.sessionId)).resolves.toMatchObject({ sandboxId: 'vm-2' });
  });

  it("mutes and unmutes a side session's reports", async () => {
    const store = new SourceControlStorageInMemory();
    const installation = await store.installations.upsert({
      orgId: 'org-1',
      connectedByUserId: 'user-1',
      externalId: '1',
    });
    const repository = await store.repositories.upsert({
      orgId: 'org-1',
      input: { installationId: installation.id, externalId: '2', slug: 'mastra-ai/mastra', defaultBranch: 'main' },
    });
    const connection = await store.connections.create({
      orgId: 'org-1',
      factoryProjectId: 'project-1',
      installationId: installation.id,
      createdByUserId: 'user-1',
    });
    const link = await store.projectRepositories.link({
      orgId: 'org-1',
      connectionId: connection.id,
      repositoryId: repository.id,
    });
    const session = await store.sessions.create({
      sessionId: '00000000-0000-4000-8000-00000000bbbb',
      projectRepositoryId: link.id,
      orgId: 'org-1',
      userId: 'user-1',
      branch: 'user/session-00000000-0000-4000-8000-00000000bbbb',
      baseBranch: 'main',
      origin: { sessionId: 'parent', threadId: 'thread-parent' },
    });
    expect(session.originMutedAt).toBeNull();

    await store.sessions.setOriginMuted({ sessionId: session.sessionId, muted: true });
    expect((await store.sessions.getBySessionId(session.sessionId))?.originMutedAt).toBeInstanceOf(Date);
    await store.sessions.setOriginMuted({ sessionId: session.sessionId, muted: false });
    expect((await store.sessions.getBySessionId(session.sessionId))?.originMutedAt).toBeNull();
  });

  it('transfers ownership with CAS', async () => {
    const store = new SourceControlStorageInMemory();
    const installation = await store.installations.upsert({
      orgId: 'org-1',
      connectedByUserId: 'user-1',
      externalId: '1',
    });
    const repository = await store.repositories.upsert({
      orgId: 'org-1',
      input: { installationId: installation.id, externalId: '2', slug: 'mastra-ai/mastra', defaultBranch: 'main' },
    });
    const connection = await store.connections.create({
      orgId: 'org-1',
      factoryProjectId: 'project-1',
      installationId: installation.id,
      createdByUserId: 'user-1',
    });
    const link = await store.projectRepositories.link({
      orgId: 'org-1',
      connectionId: connection.id,
      repositoryId: repository.id,
    });
    const session = await store.sessions.create({
      sessionId: '00000000-0000-4000-8000-00000000aaab',
      projectRepositoryId: link.id,
      orgId: 'org-1',
      userId: 'user-1',
      branch: 'user/session-owner-transfer',
      baseBranch: 'main',
    });

    await store.sessions.create({
      sessionId: '00000000-0000-4000-8000-00000000aaac',
      projectRepositoryId: link.id,
      orgId: 'org-1',
      userId: 'user-3',
      branch: session.branch,
      baseBranch: 'main',
    });
    const otherRepository = await store.repositories.upsert({
      orgId: 'org-1',
      input: { installationId: installation.id, externalId: '3', slug: 'mastra-ai/docs', defaultBranch: 'main' },
    });
    const otherLink = await store.projectRepositories.link({
      orgId: 'org-1',
      connectionId: connection.id,
      repositoryId: otherRepository.id,
    });
    await store.sessions.create({
      sessionId: '00000000-0000-4000-8000-00000000aaad',
      projectRepositoryId: otherLink.id,
      orgId: 'org-1',
      userId: 'user-4',
      branch: session.branch,
      baseBranch: 'main',
    });
    await expect(
      store.sessions.transferOwner({ sessionId: session.sessionId, expectedUserId: 'user-1', toUserId: 'user-3' }),
    ).resolves.toMatchObject({ status: 'conflict', reason: 'branch_owned' });
    await expect(
      store.sessions.transferOwner({ sessionId: session.sessionId, expectedUserId: 'user-1', toUserId: 'user-4' }),
    ).resolves.toMatchObject({ status: 'conflict', reason: 'branch_owned' });
    await store.sessions.setVisibility({
      sessionId: session.sessionId,
      visibility: 'private',
      expectedUserId: 'user-1',
    });
    await expect(
      store.sessions.transferOwner({ sessionId: session.sessionId, expectedUserId: 'user-1', toUserId: 'user-2' }),
    ).resolves.toMatchObject({ status: 'conflict', reason: 'stale_owner', session: { userId: 'user-1' } });
    await store.sessions.setVisibility({ sessionId: session.sessionId, visibility: 'org', expectedUserId: 'user-1' });
    await expect(
      store.sessions.transferOwner({ sessionId: session.sessionId, expectedUserId: 'user-1', toUserId: 'user-2' }),
    ).resolves.toMatchObject({ status: 'updated', session: { userId: 'user-2' } });
    expect(session.userId).toBe('user-1');
    await expect(
      store.sessions.setVisibility({ sessionId: session.sessionId, visibility: 'private', expectedUserId: 'user-1' }),
    ).resolves.toBeNull();
    await expect(
      store.sessions.transferOwner({ sessionId: session.sessionId, expectedUserId: 'user-1', toUserId: 'user-3' }),
    ).resolves.toMatchObject({ status: 'conflict', reason: 'stale_owner', session: { userId: 'user-2' } });
  });
});
