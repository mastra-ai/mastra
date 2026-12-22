import { describe, expect, it } from 'vitest';
import { createBoardRegistry } from '../../boards/index.js';
import { createTestBoard } from '../../boards/test-utils.js';
import { createFactoryStorageForTests } from '../../storage/test-utils.js';
import { SecurityAdvisoryRules, boardEventFor } from './rules.js';
import { createSecurityAdvisorySync } from './sync.js';
import type { GithubSecurityAdvisory, SecurityAdvisoryLister } from './sync.js';

const reported: GithubSecurityAdvisory = {
  ghsa_id: 'GHSA-aaaa-bbbb-cccc',
  html_url: 'https://github.com/acme/repo/security/advisories/GHSA-aaaa-bbbb-cccc',
  summary: 'Path traversal in file tool',
  description: 'Reading ../ escapes the workspace.',
  severity: 'medium',
  state: 'triage',
  author: { login: 'outsider' },
  created_at: '2026-11-01T10:00:00Z',
  updated_at: '2026-11-02T10:00:00Z',
  vulnerabilities: [
    { package: { name: '@acme/core', ecosystem: 'npm' }, vulnerable_version_range: '< 2', patched_versions: null },
    { package: { name: '@acme/cli', ecosystem: 'npm' } },
  ],
};
const critical = { ...reported, ghsa_id: 'GHSA-dddd-eeee-ffff', severity: 'critical' };
const target = { id: 101, fullName: 'acme/repo', installationId: 9 };

async function setup(listAdvisories: SecurityAdvisoryLister, enabledRepos = ['acme/repo', 'acme/locked']) {
  const seeded = await createFactoryStorageForTests();
  const project = await seeded.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'acme/repo' } });
  const rules = new SecurityAdvisoryRules({
    projects: seeded.projects,
    storage: seeded.workItems,
    configVersion: 'factory-config-v1',
    boards: createBoardRegistry({ boards: [createTestBoard()] }),
  });
  const sync = createSecurityAdvisorySync({
    listAdvisories,
    listProjects: async () => [{ orgId: 'org-1', factoryProjectId: project.id }],
    repositoryEnabled: async ({ repository }) => enabledRepos.includes(repository),
    ingest: input => rules.ingest(input),
    userId: 'factory-rule-dispatcher',
  });
  return { sync, decisions: () => seeded.workItems.listDeferredDecisions('org-1', project.id) };
}

describe('createSecurityAdvisorySync', () => {
  it('files a reported advisory as an untrusted card', async () => {
    const { sync, decisions } = await setup(async ({ state }) => (state === 'triage' ? [reported] : []));

    expect(await sync([target])).toMatchObject({ repositories: 1, advisories: 1, failed: 0 });
    expect(await decisions()).toMatchObject([
      {
        decision: {
          type: 'upsertLinkedWorkItem',
          source: 'github-security-advisory',
          sourceKey: 'acme/repo#GHSA-aaaa-bbbb-cccc',
          title: reported.summary,
          description: expect.stringContaining('Reading ../ escapes the workspace.'),
          url: reported.html_url,
          metadata: {
            author: 'outsider',
            authorTrusted: false,
            packageNames: ['@acme/core', '@acme/cli'],
            labels: ['security', 'advisory', 'severity:medium'],
          },
        },
      },
    ]);
  });

  it('ingests the most severe advisories first', async () => {
    const ingested: string[] = [];
    const sync = createSecurityAdvisorySync({
      listAdvisories: async ({ state }) =>
        state === 'triage' ? [{ ...reported, severity: null }, reported, critical] : [],
      listProjects: async () => [{ orgId: 'org-1', factoryProjectId: 'project-1' }],
      repositoryEnabled: async () => true,
      ingest: async ({ advisories }) => ingested.push(...advisories.map(({ severity }) => String(severity))),
      userId: 'factory-rule-dispatcher',
    });

    await sync([target]);

    expect(ingested).toEqual(['critical', 'medium', 'null']);
  });

  it('files each advisory once and leaves published or closed ones it never filed off the board', async () => {
    const { sync, decisions } = await setup(async ({ state }) => {
      if (state === 'triage') return [reported];
      return state === 'closed' || state === 'published' ? [{ ...critical, state }] : [];
    });

    await sync([target]);
    await sync([target]);

    expect(await decisions()).toHaveLength(1);
  });

  it('never reads advisories for a repository the org has not opted in', async () => {
    const queried: string[] = [];
    const { sync } = await setup(async ({ repository }) => {
      queried.push(repository);
      return [reported];
    }, []);

    expect(await sync([target])).toMatchObject({ repositories: 0, advisories: 0, failed: 0 });
    expect(queried).toEqual([]);
  });

  it('skips a repository whose advisories cannot be read and keeps sweeping the rest', async () => {
    const { sync } = await setup(async ({ repository, state }) => {
      if (repository === 'acme/locked') throw new Error('Resource not accessible by integration');
      return state === 'triage' ? [reported] : [];
    });

    expect(await sync([{ id: 202, fullName: 'acme/locked', installationId: 9 }, target])).toMatchObject({
      repositories: 1,
      advisories: 1,
      failed: 1,
      errors: [{ repository: 'acme/locked', error: 'Resource not accessible by integration' }],
    });
  });
});

describe('boardEventFor', () => {
  const advisory = (state: string) => ({ state }) as Parameters<typeof boardEventFor>[0]['advisory'];

  it('completes a published advisory and cancels a closed one', () => {
    expect(boardEventFor({ event: 'advisoryClosed', advisory: advisory('published') })).toEqual({
      type: 'work_item.closed',
      reason: 'completed',
    });
    expect(boardEventFor({ event: 'advisoryClosed', advisory: advisory('closed') })).toEqual({
      type: 'work_item.closed',
      reason: 'canceled',
    });
  });
});
