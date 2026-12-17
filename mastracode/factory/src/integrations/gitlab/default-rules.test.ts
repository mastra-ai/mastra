import type { FactoryGitLabRuleContext } from '@internal/factory-contract';
import { describe, expect, it } from 'vitest';
import { defaultGitLabRules } from './default-rules.js';

describe('GitLab issue re-triage', () => {
  const context = (
    event: 'issueCommented' | 'issueUpdated',
    stages: string[],
    { board = 'work', factoryAuthored = false } = {},
  ) =>
    ({
      event,
      board,
      ingress: { id: 'ingress-1' },
      actor: { type: 'gitlab', username: 'someone', trusted: true, factoryAuthored },
      item: { source: 'gitlab-issue', url: 'https://gitlab.com/acme/app/-/issues/1', stages },
    }) as unknown as FactoryGitLabRuleContext;

  describe.each([['issueCommented'], ['issueUpdated']] as const)('%s', event => {
    const rule = defaultGitLabRules[event];

    // Triage runs once, when a person moves the card into Triage or starts the run.
    it.each([['intake'], ['triage'], ['planning']])('does not re-triage a Work card in %s', stage => {
      expect(rule?.(context(event, [stage]))).toBeUndefined();
    });

    it.each([['execute'], ['review'], ['done'], ['canceled']])('does not re-triage a Work card in %s', stage => {
      expect(rule?.(context(event, [stage]))).toBeUndefined();
    });

    it.each([['shipping'], ['shipped']])('does not re-triage a custom-board card in %s', stage => {
      expect(rule?.(context(event, [stage], { board: 'release' }))).toBeUndefined();
    });

    it('ignores factory-authored activity', () => {
      expect(rule?.(context(event, ['triage'], { factoryAuthored: true }))).toBeUndefined();
    });
  });
});

describe('GitLab merge request feedback', () => {
  const comment = (pullRequestLoop: FactoryGitLabRuleContext['pullRequestLoop']) =>
    ({
      event: 'mergeRequestCommented',
      board: 'delivery',
      ingress: { id: 'ingress-1' },
      actor: { type: 'gitlab', username: 'someone', trusted: true, factoryAuthored: false },
      item: { source: 'gitlab-issue', url: 'https://gitlab.com/acme/app/-/issues/1', stages: ['make'], metadata: {} },
      mergeRequest: { number: 4, url: 'https://gitlab.com/acme/app/-/merge_requests/4', state: 'open', merged: false },
      note: { author: 'someone', url: 'https://gitlab.com/acme/app/-/merge_requests/4#note_1' },
      pullRequestLoop,
    }) as unknown as FactoryGitLabRuleContext;

  it('wakes the session that authored the merge request, in whatever context it ran', () => {
    expect(
      defaultGitLabRules.mergeRequestCommented?.(comment({ pullRequestReview: 'qa', authorContext: 'dev' })),
    ).toMatchObject({ type: 'sendMessage', role: 'dev', priority: 'high' });
  });

  it('wakes nobody when no session outside review worked the card', () => {
    expect(defaultGitLabRules.mergeRequestCommented?.(comment({ pullRequestReview: 'qa' }))).toBeUndefined();
  });
});
