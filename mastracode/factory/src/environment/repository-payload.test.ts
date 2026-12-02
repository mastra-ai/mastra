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
