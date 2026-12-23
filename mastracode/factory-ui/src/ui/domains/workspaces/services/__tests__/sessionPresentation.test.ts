import { describe, expect, it } from 'vitest';

import type { WorkItem, WorkItemBoardSource as WorkItemSource } from '@internal/factory-contract';
import type { FactoryUserSession } from '../user-sessions';
import { getFactorySessionKind, getReviewBranchIdentifier } from '../sessionPresentation';

const session = { branch: 'user/session-1' } as FactoryUserSession;

function card(source: WorkItemSource): WorkItem {
  return {
    id: 'item-1',
    orgId: 'org-1',
    createdBy: 'user-1',
    githubProjectId: 'project-1',
    board: 'work',
    source,
    sourceKey: null,
    parentWorkItemId: null,
    title: 'Add universal command search',
    url: null,
    stages: [],
    stageHistory: [],
    sessions: {},
    metadata: {},
    triageType: null,
    acceptedAt: null,
    description: null,
    revision: 1,
    createdAt: '2026-07-01T00:00:00.000Z',
    updatedAt: '2026-07-01T00:00:00.000Z',
  };
}

describe('getFactorySessionKind', () => {
  it.each(['github-pr', 'gitlab-pr'] as const)('classifies a %s work item as review', source => {
    expect(getFactorySessionKind(session, card(source))).toBe('review');
  });

  it.each(['github-issue', 'gitlab-issue'] as const)('classifies a %s work item as work', source => {
    expect(getFactorySessionKind(session, card(source))).toBe('work');
  });

  it.each([
    ['factory/pr-17', '#17'],
    ['factory/gitlab-mr-8-ab12cd34', '!8'],
  ])('classifies an unbound %s branch as review', (branch, identifier) => {
    expect(getFactorySessionKind({ ...session, branch }, undefined)).toBe('review');
    expect(getReviewBranchIdentifier(branch)).toBe(identifier);
  });

  it.each(['factory/gitlab-mr-0-ab12cd34', 'factory/gitlab-mr-8', 'factory/pr-0', 'factory/issue-17'])(
    'does not misclassify %s as review',
    branch => {
      expect(getFactorySessionKind({ ...session, branch }, undefined)).toBe('work');
      expect(getReviewBranchIdentifier(branch)).toBeUndefined();
    },
  );
});
