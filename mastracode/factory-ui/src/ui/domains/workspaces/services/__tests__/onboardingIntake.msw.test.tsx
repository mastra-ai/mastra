/**
 * Coverage for the intake writes onboarding makes once the Factory project exists and the Work
 * step's switch is on: both hosts select the repository the same way, and a GitLab project is
 * routed to the new Factory first.
 */
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';

import { server } from '../../../../../../e2e/ui/msw-server';
import { TEST_BASE_URL } from '../../../../../../e2e/ui/render';
import type { IntakeBindingWrite } from '../../../factory/services/intake';
import type { GitLabRepository } from '../../../factory/services/gitlab';
import { applyCodeHostIntake } from '../onboardingIntake';
import type { GithubRepo, SourceControlRepository } from '../github';

const CONFIG_URL = `${TEST_BASE_URL}/web/intake/config`;
const BINDINGS_URL = `${TEST_BASE_URL}/web/intake/bindings`;

const githubRepo: GithubRepo = {
  id: 42,
  fullName: 'acme/widgets',
  name: 'widgets',
  owner: 'acme',
  defaultBranch: 'main',
  private: false,
  installationId: 7,
  installationStorageId: 'inst-7',
};

const gitlabProject: GitLabRepository = {
  provider: 'gitlab',
  id: 'gitlab-source-1',
  externalId: '4711',
  fullName: 'acme/platform',
  name: 'platform',
  owner: 'acme',
  defaultBranch: 'main',
  private: true,
  installationStorageId: 'inst-9',
};

/** Stub both intake endpoints, so a write to either is recorded rather than reaching the network. */
function stubIntake(initial: Record<string, unknown> = {}) {
  const savedConfigs: unknown[] = [];
  const savedBindings: IntakeBindingWrite[] = [];
  server.use(
    http.get(CONFIG_URL, () => HttpResponse.json({ config: initial })),
    http.put(CONFIG_URL, async ({ request }) => {
      savedConfigs.push(await request.json());
      return HttpResponse.json({ config: {} });
    }),
    http.put<Record<string, never>, IntakeBindingWrite>(BINDINGS_URL, async ({ request }) => {
      savedBindings.push(await request.json());
      return HttpResponse.json({ bindings: [] });
    }),
  );
  return { savedConfigs, savedBindings };
}

const route = (repository: SourceControlRepository) =>
  applyCodeHostIntake(TEST_BASE_URL, { factoryProjectId: 'factory-1', repositories: [repository] });

describe('Code-host intake at the end of onboarding', () => {
  it('selects a GitHub repository as an issue source without routing it', async () => {
    const intake = stubIntake();

    await route(githubRepo);

    expect(intake.savedConfigs).toEqual([{ github: { enabled: true, sourceIds: ['acme/widgets'] } }]);
    expect(intake.savedBindings).toEqual([]);
  });

  it('routes a GitLab project to the new Factory and selects it', async () => {
    const intake = stubIntake();

    await route(gitlabProject);

    expect(intake.savedBindings).toEqual([
      { integrationId: 'gitlab', sourceId: 'gitlab-source-1', factoryProjectId: 'factory-1' },
    ]);
    expect(intake.savedConfigs).toEqual([{ gitlab: { enabled: true, sourceIds: ['gitlab-source-1'] } }]);
  });

  it('keeps sources other members picked and skips the write when the repository is already selected', async () => {
    const intake = stubIntake({ github: { enabled: true, sourceIds: ['acme/widgets', 'acme/other'] } });

    await route(githubRepo);

    expect(intake.savedConfigs).toEqual([]);
  });

  it('selects every picked repository in one write, keeping sources already selected', async () => {
    const intake = stubIntake({ github: { enabled: true, sourceIds: ['acme/other'] } });

    await applyCodeHostIntake(TEST_BASE_URL, {
      factoryProjectId: 'factory-1',
      repositories: [githubRepo, { ...githubRepo, id: 43, fullName: 'acme/api', name: 'api' }],
    });

    expect(intake.savedConfigs).toEqual([
      { github: { enabled: true, sourceIds: ['acme/other', 'acme/widgets', 'acme/api'] } },
    ]);
  });

  it('routes each picked GitLab project to the new Factory', async () => {
    const intake = stubIntake();

    await applyCodeHostIntake(TEST_BASE_URL, {
      factoryProjectId: 'factory-1',
      repositories: [gitlabProject, { ...gitlabProject, id: 'gitlab-source-2', externalId: '4712' }],
    });

    expect(intake.savedBindings.map(binding => binding.sourceId)).toEqual(['gitlab-source-1', 'gitlab-source-2']);
    expect(intake.savedConfigs).toEqual([
      { gitlab: { enabled: true, sourceIds: ['gitlab-source-1', 'gitlab-source-2'] } },
    ]);
  });
});
