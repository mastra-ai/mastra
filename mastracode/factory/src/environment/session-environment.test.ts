import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FactoryStorageTestSeed } from '../storage/test-utils.js';
import { createFactoryStorageForTests } from '../storage/test-utils.js';
import type { ProjectsLookup } from './session-environment.js';
import { resolveProjectEnvironment } from './session-environment.js';

let seed!: FactoryStorageTestSeed;
let counter = 0;

beforeEach(async () => {
  seed = await createFactoryStorageForTests();
  counter = 0;
});

/** Creates a project row, optionally with fields set after creation. */
async function createProject(
  input: {
    name?: string;
    parentId?: string;
    settings?: Record<string, unknown>;
    workdir?: string;
    setup?: string;
  } = {},
) {
  const name = input.name ?? `project-${++counter}`;
  const created = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name } });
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

/** Links slugs to a project, all in the environment. */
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
  for (const [index, slug] of slugs.entries()) {
    const repository = await github.repositories.upsert({
      orgId: 'org-1',
      input: { installationId: installation.id, externalId: `repo-${index}-${slug}`, slug, defaultBranch: 'main' },
    });
    await github.projectRepositories.link({ orgId: 'org-1', connectionId: connection.id, repositoryId: repository.id });
  }
}

/** The storage the resolver reads links through, as a session hands it in. */
function environmentStorage() {
  return seed.sourceControl.forIntegration('github');
}

describe('a project environment and the row it inherits from', () => {
  it('stands alone without a parent, and asks no project store for one', async () => {
    const project = await createProject({ settings: { cpuCount: 4 }, workdir: '/srv', setup: 'npm ci' });
    await linkRepositories(project.id, ['acme/own']);

    const environment = await resolveProjectEnvironment(environmentStorage(), project);

    expect(environment.repos.map(repo => repo.slug)).toEqual(['acme/own']);
    expect(environment.settings).toEqual({ cpuCount: 4 });
    expect(environment.workingDirectory).toBe('/srv');
    expect(environment.workspaceSetupCommand).toBe('npm ci');
    expect(environment.factoryName).toBe(project.name);
  });

  it('takes the parent’s repositories, settings, setup command and working directory', async () => {
    const parent = await createProject({
      settings: { cpuCount: 2, memoryMb: 1024 },
      workdir: '/work',
      setup: 'parent setup',
    });
    await linkRepositories(parent.id, ['acme/parent', 'acme/second']);
    const child = await createProject({ parentId: parent.id, settings: { memoryMb: 4096 } });

    const environment = await resolveProjectEnvironment(environmentStorage(), child, seed.projects);

    expect(environment.repos.map(repo => repo.slug)).toEqual(['acme/parent', 'acme/second']);
    expect(environment.settings).toEqual({ cpuCount: 2, memoryMb: 4096 });
    expect(environment.workingDirectory).toBe('/work');
    expect(environment.workspaceSetupCommand).toBe('parent setup');
    expect(environment.factoryName).toBe(child.name);
  });

  it('replaces the parent’s repositories when it links one of its own, rather than adding to them', async () => {
    const parent = await createProject();
    await linkRepositories(parent.id, ['acme/parent']);
    const child = await createProject({ parentId: parent.id });
    await linkRepositories(child.id, ['acme/child']);

    const environment = await resolveProjectEnvironment(environmentStorage(), child, seed.projects);

    expect(environment.repos.map(repo => repo.slug)).toEqual(['acme/child']);
  });

  it('keeps its own setup command and working directory over the parent’s', async () => {
    const parent = await createProject({ workdir: '/work', setup: 'parent setup' });
    const child = await createProject({ parentId: parent.id, workdir: '/srv', setup: 'child setup' });

    const environment = await resolveProjectEnvironment(environmentStorage(), child, seed.projects);

    expect(environment.workingDirectory).toBe('/srv');
    expect(environment.workspaceSetupCommand).toBe('child setup');
  });

  it('loads the parent by id without needing the org on the row it was handed', async () => {
    const parent = await createProject({ settings: { docker: true } });
    const child = await createProject({ parentId: parent.id });
    const lookup: ProjectsLookup = {
      getById: args => {
        expect(args).toEqual({ id: parent.id });
        return seed.projects.getById(args);
      },
    };

    const environment = await resolveProjectEnvironment(environmentStorage(), child, lookup);

    expect(environment.settings).toEqual({ docker: true });
  });

  it('follows one hop only, and says so when the parent names a parent', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const grandparent = await createProject({ settings: { docker: true } });
    await linkRepositories(grandparent.id, ['acme/grandparent']);
    const parent = await createProject({ parentId: grandparent.id, settings: { cpuCount: 2 } });
    const child = await createProject({ parentId: parent.id });

    const environment = await resolveProjectEnvironment(environmentStorage(), child, seed.projects);

    expect(environment.settings).toEqual({ cpuCount: 2 });
    expect(environment.repos).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      '[Mastra Factory] Environment parent names a parent of its own; only one hop is followed',
      expect.objectContaining({ factoryProjectId: child.id, parentProjectId: parent.id }),
    );
    warn.mockRestore();
  });

  it('refuses a project that names itself instead of resolving it as standing alone', async () => {
    const project = await createProject();
    await seed.projects.update({ orgId: 'org-1', id: project.id, input: { parentId: project.id } });
    const row = await seed.projects.get({ orgId: 'org-1', id: project.id });
    if (!row) throw new Error('project was not stored');

    await expect(resolveProjectEnvironment(environmentStorage(), row, seed.projects)).rejects.toThrow(
      `Project ${project.id} names itself as its environment parent`,
    );
  });

  it('refuses a parent that no longer exists rather than booting the project alone', async () => {
    const child = await createProject({ parentId: '01900000-0000-7000-8000-000000000000' });

    await expect(resolveProjectEnvironment(environmentStorage(), child, seed.projects)).rejects.toThrow(
      /which no longer exists/,
    );
  });

  it('refuses a parent it was given no way to load', async () => {
    const parent = await createProject();
    const child = await createProject({ parentId: parent.id });

    await expect(resolveProjectEnvironment(environmentStorage(), child)).rejects.toThrow(
      /no project store was given to load it/,
    );
  });

  it('refuses a parent in another organization', async () => {
    const parent = await seed.projects.create({ orgId: 'org-2', userId: 'user-2', input: { name: 'Other org' } });
    const child = await createProject({ parentId: parent.id });

    await expect(resolveProjectEnvironment(environmentStorage(), child, seed.projects)).rejects.toThrow(
      /belongs to another organization/,
    );
  });
});
