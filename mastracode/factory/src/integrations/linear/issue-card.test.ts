import { describe, expect, it, vi } from 'vitest';
import type { IntakeIssueDetail } from '../../capabilities/intake.js';
import { createLinearIssueLookup } from './issue-card.js';
import type { LinearConnectionRow } from './storage.js';

const issue = { id: 'issue-1', identifier: 'ENG-42' } as IntakeIssueDetail;

function linearStub(connection: Partial<LinearConnectionRow> | null, found: IntakeIssueDetail | null) {
  const getIssue = vi.fn(async () => found);
  return {
    getIssue,
    linear: {
      loadConnection: vi.fn(async () => connection as LinearConnectionRow | null),
      getFreshAccessToken: vi.fn(async () => 'fresh-token'),
      intake: { getIssue } as never,
    },
  };
}

describe('createLinearIssueLookup', () => {
  it('reports an organization with no Linear connection', async () => {
    const { linear, getIssue } = linearStub(null, issue);
    await expect(createLinearIssueLookup(linear).getIssue('org-1', 'ENG-42')).resolves.toEqual({
      status: 'not_connected',
    });
    expect(getIssue).not.toHaveBeenCalled();
  });

  it('reports an issue the connection cannot find', async () => {
    const { linear } = linearStub({ orgId: 'org-1' }, null);
    await expect(createLinearIssueLookup(linear).getIssue('org-1', 'ENG-404')).resolves.toEqual({
      status: 'not_found',
    });
  });

  it('reads the issue with a fresh token from the organization’s connection', async () => {
    const { linear, getIssue } = linearStub({ orgId: 'org-1' }, issue);
    await expect(createLinearIssueLookup(linear).getIssue('org-1', 'ENG-42')).resolves.toEqual({
      status: 'found',
      issue,
    });
    expect(linear.loadConnection).toHaveBeenCalledWith('org-1');
    expect(getIssue).toHaveBeenCalledWith({
      connection: { type: 'oauth', accessToken: 'fresh-token' },
      issueId: 'ENG-42',
      requireDisambiguation: true,
    });
  });
});
