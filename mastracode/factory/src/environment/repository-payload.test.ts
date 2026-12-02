import { beforeEach, describe, expect, it } from 'vitest';
import type { FactoryStorageTestSeed } from '../storage/test-utils.js';
import { createFactoryStorageForTests } from '../storage/test-utils.js';
import { EnvironmentHandlers } from './handlers.js';
import { ProjectEnvironment } from './project-environment.js';

let seed!: FactoryStorageTestSeed;

beforeEach(async () => {
  seed = await createFactoryStorageForTests();
});

/** The handlers as a host builds them, over the real stores. */
function handlers() {
  return new EnvironmentHandlers({
    environment: new ProjectEnvironment({
      projects: seed.projects,
      sourceControl: seed.sourceControl,
      integrationIds: ['github'],
    }),
  });
}

/** A project with one linked repository, returning the link and the mirror row behind it. */
async function linkedRepository() {
  const project = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Platform' } });
  const github = seed.sourceControl.forIntegration('github');
  const installation = await github.installations.upsert({
    orgId: 'org-1',
    connectedByUserId: 'user-1',
    externalId: '149816012',
  });
  const connection = await github.connections.create({
    orgId: 'org-1',
    factoryProjectId: project.id,
    installationId: installation.id,
    createdByUserId: 'user-1',
  });
  const repository = await github.repositories.upsert({
    orgId: 'org-1',
    input: {
      installationId: installation.id,
      externalId: '1152501151',
      slug: 'mastra-ai/platform',
      defaultBranch: 'main',
    },
  });
  const link = await github.projectRepositories.link({
    orgId: 'org-1',
    connectionId: connection.id,
    repositoryId: repository.id,
  });
  return { github, link, repository };
}

describe('a linked repository as a caller receives it', () => {
  it('carries the link and the repository’s identity, and neither the installation it came from nor bookkeeping', async () => {
    const { github, link } = await linkedRepository();

    const payload = await handlers().repositoryPayload(github, 'org-1', link);

    expect(payload).toMatchObject({
      id: link.id,
      position: link.position,
      inEnvironment: true,
      repository: { externalId: '1152501151', slug: 'mastra-ai/platform', defaultBranch: 'main' },
    });
    expect(Object.keys(payload.repository ?? {}).sort()).toEqual(['defaultBranch', 'externalId', 'id', 'slug']);
  });

  it('answers a null repository, not an empty one, when the mirror row behind the link is gone', async () => {
    const { github, link } = await linkedRepository();
    const handlersUnderTest = handlers();

    const payload = await handlersUnderTest.repositoryPayload(github, 'org-1', { ...link, repositoryId: 'gone' });

    expect(payload.repository).toBeNull();
    expect(payload.id).toBe(link.id);
  });
});

/** The environment the host serves, over the real stores. */
function environment() {
  return new ProjectEnvironment({
    projects: seed.projects,
    sourceControl: seed.sourceControl,
    integrationIds: ['github'],
  });
}

let counter = 0;

/** Creates a project, optionally with fields set after creation, and returns the stored row. */
async function createProject(
  input: {
    name?: string;
    parentId?: string;
    settings?: Record<string, unknown>;
    workdir?: string;
    setup?: string;
  } = {},
) {
  const created = await seed.projects.create({
    orgId: 'org-1',
    userId: 'user-1',
    input: { name: input.name ?? `project-${++counter}` },
  });
  if (Object.keys(input).length > 0) {
    await seed.projects.update({
      orgId: 'org-1',
      id: created.id,
      input: {
        ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
        ...(input.settings !== undefined ? { sandboxSettings: input.settings } : {}),
        ...(input.workdir !== undefined ? { sandboxWorkingDirectory: input.workdir } : {}),
        ...(input.setup !== undefined ? { workspaceSetupCommand: input.setup } : {}),
      },
    });
  }
  const row = await seed.projects.get({ orgId: 'org-1', id: created.id });
  if (!row) throw new Error('project was not stored');
  return row;
}

/** Links slugs to a project, all in the environment, returning the link rows. */
async function linkRepositories(factoryProjectId: string, slugs: string[]) {
  const github = seed.sourceControl.forIntegration('github');
  const installation = await github.installations.upsert({
    orgId: 'org-1',
    connectedByUserId: 'user-1',
    externalId: `gh-${factoryProjectId}`,
  });
  const connection = await github.connections.create({
    orgId: 'org-1',
    factoryProjectId,
    installationId: installation.id,
    createdByUserId: 'user-1',
  });
  const links = [];
  for (const [index, slug] of slugs.entries()) {
    const repository = await github.repositories.upsert({
      orgId: 'org-1',
      input: { installationId: installation.id, externalId: `repo-${index}-${slug}`, slug, defaultBranch: 'main' },
    });
    links.push(
      await github.projectRepositories.link({
        orgId: 'org-1',
        connectionId: connection.id,
        repositoryId: repository.id,
      }),
    );
  }
  return links;
}

describe('the environment a project that names a parent reports', () => {
  it('reports the parent’s environment under the project’s own', async () => {
    const parent = await createProject({
      name: 'Parent',
      settings: { cpuCount: 2, memoryMb: 4096 },
      workdir: '/srv/parent',
      setup: 'npm ci',
    });
    const [parentLink, parentDisabled] = await linkRepositories(parent.id, ['acme/parent', 'acme/side']);
    const github = seed.sourceControl.forIntegration('github');
    await github.projectRepositories.update({
      orgId: 'org-1',
      id: parentDisabled!.id,
      input: { inEnvironment: false },
    });
    const child = await createProject({ name: 'Child', parentId: parent.id, settings: { memoryMb: 8192 } });

    const payload = await environment().payload('org-1', child);

    expect(payload.settings).toEqual({ cpuCount: 2, memoryMb: 8192 });
    expect(payload.sandboxWorkingDirectory).toBe('/srv/parent');
    expect(payload.workspaceSetupCommand).toBe('npm ci');
    // The parent's repositories it clones, and only those: a link the parent keeps out of its
    // environment is not one the child boots.
    expect(payload.repositories).toEqual([
      expect.objectContaining({
        projectRepositoryId: parentLink!.id,
        slug: 'acme/parent',
        defaultBranch: 'main',
        inEnvironment: true,
      }),
    ]);
  });

  it('reports its own repositories, settings, setup command and working directory when it has them', async () => {
    const parent = await createProject({ settings: { cpuCount: 2 }, workdir: '/srv/parent', setup: 'npm ci' });
    await linkRepositories(parent.id, ['acme/parent']);
    const child = await createProject({
      name: 'Child',
      parentId: parent.id,
      settings: { cpuCount: 4 },
      workdir: '/srv/child',
      setup: 'pnpm install',
    });
    const [childLink] = await linkRepositories(child.id, ['acme/child']);

    const payload = await environment().payload('org-1', child);

    expect(payload.settings).toEqual({ cpuCount: 4 });
    expect(payload.sandboxWorkingDirectory).toBe('/srv/child');
    expect(payload.workspaceSetupCommand).toBe('pnpm install');
    expect(payload.repositories.map(repository => repository.projectRepositoryId)).toEqual([childLink!.id]);
  });

  it('lists every link of its own, a disabled one included, because those are what it can change', async () => {
    const project = await createProject({ settings: { cpuCount: 4 } });
    const github = seed.sourceControl.forIntegration('github');
    const [linked, disabled] = await linkRepositories(project.id, ['acme/one', 'acme/two']);
    await github.projectRepositories.update({ orgId: 'org-1', id: disabled!.id, input: { inEnvironment: false } });

    const payload = await environment().payload('org-1', project);

    expect(payload.repositories.map(repository => [repository.projectRepositoryId, repository.inEnvironment])).toEqual([
      [linked!.id, true],
      [disabled!.id, false],
    ]);
    expect(payload.settings).toEqual({ cpuCount: 4 });
  });

  it('keeps reporting a project’s own link once it has one, disabled though it may be', async () => {
    const parent = await createProject({ settings: { cpuCount: 2 } });
    await linkRepositories(parent.id, ['acme/parent']);
    const child = await createProject({ name: 'Child', parentId: parent.id });
    const [childLink] = await linkRepositories(child.id, ['acme/child']);
    const github = seed.sourceControl.forIntegration('github');
    await github.projectRepositories.update({ orgId: 'org-1', id: childLink!.id, input: { inEnvironment: false } });

    const payload = await environment().payload('org-1', child);

    // The child's own rows are what its writes act on, so they stay listed; boot still clones the
    // parent's repositories, because a project with none in its environment inherits. Disclosed
    // gap: there is no way yet to say "no repositories".
    expect(payload.repositories.map(repository => repository.projectRepositoryId)).toEqual([childLink!.id]);
    expect(payload.settings).toEqual({ cpuCount: 2 });
  });

  it('reads the inherited environment without saving the parent’s settings onto the project', async () => {
    const parent = await createProject({ settings: { cpuCount: 2, memoryMb: 4096 } });
    const child = await createProject({ name: 'Child', parentId: parent.id, settings: { memoryMb: 8192 } });

    expect((await environment().payload('org-1', child)).settings).toEqual({ cpuCount: 2, memoryMb: 8192 });

    const stored = await seed.projects.get({ orgId: 'org-1', id: child.id });
    expect(stored?.sandboxSettings).toEqual({ memoryMb: 8192 });
  });

  it('refuses an environment update naming the parent’s link, because writes stay with the project', async () => {
    const parent = await createProject({});
    const [parentLink] = await linkRepositories(parent.id, ['acme/parent']);
    const child = await createProject({ name: 'Child', parentId: parent.id });

    const result = await environment().update('org-1', child.id, {
      input: {},
      repositories: [{ projectRepositoryId: parentLink!.id, inEnvironment: false }],
    });

    expect(result).toEqual({ error: 'repository_not_found' });
  });

  it('refuses to report an environment whose parent is gone, rather than a half-resolved one', async () => {
    const parent = await createProject({ settings: { cpuCount: 2 } });
    const child = await createProject({ name: 'Child', parentId: parent.id });
    await seed.projects.delete({ orgId: 'org-1', id: parent.id });

    await expect(environment().payload('org-1', child)).rejects.toThrow(/no longer exists/);
  });
});
