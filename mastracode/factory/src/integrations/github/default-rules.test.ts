import type { FactoryGithubRuleContext } from '@internal/factory-contract';
import { describe, expect, it, vi } from 'vitest';
import { defaultGithubRules } from './default-rules.js';

describe('GitHub issue re-triage', () => {
  const events = ['issueEdited', 'issueCommentCreated', 'issueCommentEdited', 'issueCommentDeleted'] as const;
  const context = (event: (typeof events)[number], stages: string[], board = 'work') =>
    ({
      event,
      board,
      ingress: { id: 'ingress-1' },
      actor: { type: 'github', login: 'someone', trusted: true, factoryAuthored: false },
      item: { source: 'github-issue', url: 'https://github.com/mastra-ai/mastra/issues/1', stages },
    }) as unknown as FactoryGithubRuleContext;

  describe.each(events)('%s', event => {
    it.each([['execute'], ['review']])('does not take over a card in %s', stage => {
      expect(defaultGithubRules[event]?.(context(event, [stage]))).toBeUndefined();
    });

    // Triage runs once, when a person moves the card into Triage or starts the run.
    it.each([['intake'], ['triage'], ['planning']])('does not re-triage a card in %s', stage => {
      expect(defaultGithubRules[event]?.(context(event, [stage]))).toBeUndefined();
    });

    it.each([['shipping'], ['plan-review'], ['queued'], ['shipped']])(
      'does not re-triage a custom-board card in %s',
      stage => {
        expect(defaultGithubRules[event]?.(context(event, [stage], 'release'))).toBeUndefined();
      },
    );
  });
});
