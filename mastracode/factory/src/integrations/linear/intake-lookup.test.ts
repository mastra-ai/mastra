import { describe, expect, it, vi } from 'vitest';
import type { IntakeIssueDetail } from '../../capabilities/intake.js';
import type { Card } from '../../storage/domains/work-items/base.js';
import { linearIntakeLookup } from './intake-lookup.js';
import { LinearIssueAmbiguousError } from './issue-card.js';
import type { LinearConnectionRow } from './storage.js';

const scope = { orgId: 'org-1', factoryProjectId: 'project-1' };
const uuid = '00000000-0000-4000-8000-000000000042';

const issue: IntakeIssueDetail = {
  id: uuid,
  identifier: 'ENG-42',
  title: 'Fix intake sync',
  url: 'https://linear.app/acme/issue/ENG-42/fix-intake-sync',
  author: 'grace',
  state: 'Todo',
  stateType: 'unstarted',
  priority: 'High',
  assignee: 'ada',
  source: 'ENG',
  projectId: 'linear-project-1',
  labels: ['bug'],
  commentCount: 0,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  description: 'Reconcile files a second card.',
  comments: [],
};

function setup(options: { connected?: boolean; getIssue?: (input: { issueId: string }) => Promise<unknown> } = {}) {
  const getIssue = vi.fn(
    options.getIssue ??
      (async ({ issueId }: { issueId: string }) => (issueId === 'ENG-42' || issueId === uuid ? issue : null)),
  );
  const lookup = linearIntakeLookup({
    loadConnection: async () => (options.connected === false ? null : ({ orgId: 'org-1' } as LinearConnectionRow)),
    getFreshAccessToken: async () => 'token',
    intake: { getIssue } as never,
  });
  return { lookup, getIssue };
}

function card(id: string, externalId: string, linearIssueId: string): Card {
  return {
    id,
    title: `Card ${id}`,
    externalSource: { integrationId: 'linear', type: 'issue', externalId },
    workItem: { metadata: { linearIssueId } },
  } as unknown as Card;
}

describe('linearIntakeLookup', () => {
  it.each(['ENG-42', uuid, 'https://linear.app/acme/issue/ENG-42/fix-intake-sync'])(
    'reads %s as the card Linear intake files',
    async reference => {
      const { lookup } = setup();
      await expect(lookup.lookup(scope, reference)).resolves.toMatchObject({
        status: 'found',
        kind: 'issue',
        title: 'ENG-42: Fix intake sync',
        url: issue.url,
        filing: {
          description: 'Reconcile files a second card.',
          externalSource: { integrationId: 'linear', type: 'issue', externalId: 'linear:ENG-42', url: issue.url },
          metadata: { linearIssueId: uuid, identifier: 'ENG-42', linearProjectId: 'linear-project-1' },
        },
      });
    },
  );

  it('passes the workspace a link names to the read', async () => {
    const { lookup, getIssue } = setup();
    await lookup.lookup(scope, 'https://linear.app/acme/issue/ENG-42');
    expect(getIssue).toHaveBeenCalledWith(
      expect.objectContaining({ issueId: 'ENG-42', workspaceUrlKey: 'acme', requireDisambiguation: true }),
    );
  });

  it.each(['https://github.com/acme/app/issues/1', 'https://acme.atlassian.net/browse/ENG-1', 'not a reference'])(
    'leaves %s to other providers',
    async reference => {
      const { lookup, getIssue } = setup();
      await expect(lookup.lookup(scope, reference)).resolves.toBeUndefined();
      expect(getIssue).not.toHaveBeenCalled();
    },
  );

  it('reports an organization without a Linear connection as not linked', async () => {
    const { lookup } = setup({ connected: false });
    await expect(lookup.lookup(scope, 'ENG-42')).resolves.toEqual({ status: 'not_linked' });
  });

  it('does not take an issue from another workspace than the link names', async () => {
    const { lookup } = setup();
    await expect(lookup.lookup(scope, 'https://linear.app/other/issue/ENG-42')).resolves.toEqual({
      status: 'not_found',
    });
    await expect(lookup.lookup(scope, 'ENG-404')).resolves.toEqual({ status: 'not_found' });
  });

  it('refuses a key several connected workspaces hold', async () => {
    const { lookup } = setup({
      getIssue: async () => {
        throw new LinearIssueAmbiguousError();
      },
    });
    await expect(lookup.lookup(scope, 'ENG-42')).resolves.toEqual({
      status: 'refused',
      message: 'ENG-42 exists in more than one connected Linear workspace; pass the issue link or UUID.',
    });
  });

  it('finds the issue’s live card, and refuses a key another workspace’s issue holds', async () => {
    const { lookup } = setup();
    const found = await lookup.lookup(scope, 'ENG-42');
    if (found?.status !== 'found') throw new Error('expected the issue');
    const live = card('live', 'linear:ENG-42', uuid);
    expect(found.matchCard?.([live], () => false)).toEqual({ status: 'tracked', card: live });
    // Renamed since: the issue id still finds its card.
    const renamed = card('renamed', 'linear:ENG-7', uuid);
    expect(found.matchCard?.([renamed], () => false)).toEqual({ status: 'tracked', card: renamed });
    // Finished and renamed, it is still the issue's card, so linking it again files no second one.
    expect(found.matchCard?.([renamed], () => true)).toEqual({ status: 'tracked', card: renamed });
    expect(found.matchCard?.([card('other', 'linear:ENG-42', 'issue-elsewhere')], () => false)).toMatchObject({
      status: 'conflict',
      message: expect.stringContaining('different Linear issue with key ENG-42'),
    });
    expect(found.matchCard?.([], () => false)).toBeUndefined();
  });
});
