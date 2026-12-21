import { describe, expect, it } from 'vitest';

import {
  eventFieldOptions,
  eventFields,
  eventTypes,
  matchesConnectEventFields,
  unknownConnectEventFields,
} from './event-fields.js';

describe('eventFields', () => {
  it('lists the fields a GitHub pull request review can be filtered on', () => {
    const fields = eventFields('github', 'pull_request_review.submitted');
    expect(fields).toEqual(
      expect.arrayContaining(['repository.full_name', 'pull_request.number', 'review.state', 'review.user.login']),
    );
    expect(fields).not.toContain('pull_request.html_url');
    expect(fields).not.toContain('repository.permissions.admin');
  });

  it('marks array fields with []', () => {
    expect(eventFields('github', 'issues.labeled')).toContain('issue.labels[].name');
  });

  it('reaches into Slack events despite their open shape', () => {
    expect(eventFields('slack', 'message')).toEqual(expect.arrayContaining(['event.channel', 'event.thread_ts']));
  });

  it('knows every typed event type', async () => {
    const { connectEventTypes } = await import('./event-payloads/event-types.generated.js');
    for (const [provider, types] of Object.entries(connectEventTypes)) {
      for (const type of types) expect(eventFields(provider, type)?.length, `${provider} ${type}`).toBeGreaterThan(0);
    }
  });

  it('has nothing for events without a payload type', () => {
    expect(eventFields('github', 'not_an_event')).toBeUndefined();
    expect(eventFields('acme', 'order.created')).toBeUndefined();
    expect(eventFields('github', 'constructor')).toBeUndefined();
  });
});

describe('eventFieldOptions', () => {
  it('leaves a nested path open when another event allows arbitrary values at its parent', () => {
    expect(eventFields('slack', 'reaction_added')).toContain('event.item.type');
    expect(eventFieldOptions('slack', 'event.item.type')).toBeUndefined();
  });

  it('uses typed GitHub values without restricting open-ended fields', () => {
    expect(eventFieldOptions('github', 'action')).toContain('opened');
    expect(eventFieldOptions('github', 'pull_request.state')).toEqual(['closed', 'open']);
    expect(eventFieldOptions('github', 'pull_request.merged')).toEqual([false, true]);
    expect(eventFieldOptions('github', 'issue.labels[].name')).toBeUndefined();
    expect(eventFieldOptions('github', 'repository.full_name')).toBeUndefined();
    expect(eventFieldOptions('constructor', 'action')).toBeUndefined();
  });
});

describe('eventTypes', () => {
  it('lists the typed event types of a provider', async () => {
    const { connectEventTypes } = await import('./event-payloads/event-types.generated.js');
    expect(eventTypes('github')).toEqual([...connectEventTypes.github].sort());
    expect(eventTypes('github')).toContain('pull_request_review.submitted');
  });

  it('has nothing for unknown providers', () => {
    expect(eventTypes('acme')).toEqual([]);
    expect(eventTypes('constructor')).toEqual([]);
  });
});

describe('unknownConnectEventFields', () => {
  it('names the paths the payload does not have', () => {
    expect(
      unknownConnectEventFields('github', 'pull_request.opened', {
        'repository.full_name': 'acme/app',
        'pull_request.numbr': 12,
      }),
    ).toEqual(['pull_request.numbr']);
  });

  it('accepts anything for events without a payload type', () => {
    expect(unknownConnectEventFields('acme', 'order.created', { 'order.id': 1 })).toEqual([]);
  });
});

describe('matchesConnectEventFields', () => {
  const review = {
    action: 'submitted',
    repository: { full_name: 'acme/app' },
    pull_request: { number: 12, labels: [{ name: 'bug' }, { name: 'p1' }] },
    review: { state: 'changes_requested', user: { login: 'octocat' } },
  };

  it('matches when every field has its value', () => {
    expect(matchesConnectEventFields(review, { 'repository.full_name': 'acme/app', 'pull_request.number': 12 })).toBe(
      true,
    );
    expect(matchesConnectEventFields(review, { 'repository.full_name': 'acme/app', 'pull_request.number': 13 })).toBe(
      false,
    );
  });

  it('takes any of a list of values', () => {
    expect(matchesConnectEventFields(review, { 'review.state': ['approved', 'changes_requested'] })).toBe(true);
    expect(matchesConnectEventFields(review, { 'review.state': ['approved', 'commented'] })).toBe(false);
  });

  it('matches any element of an array', () => {
    expect(matchesConnectEventFields(review, { 'pull_request.labels[].name': 'p1' })).toBe(true);
    expect(matchesConnectEventFields(review, { 'pull_request.labels[].name': 'p2' })).toBe(false);
  });

  it('does not match missing fields, other types or inherited keys', () => {
    expect(matchesConnectEventFields(review, { 'issue.number': 12 })).toBe(false);
    expect(matchesConnectEventFields(review, { 'pull_request.number': '12' })).toBe(false);
    expect(matchesConnectEventFields(review, { 'review.constructor': 'x' })).toBe(false);
    expect(matchesConnectEventFields(Object.create({ action: 'submitted' }), { action: 'submitted' })).toBe(false);
    expect(matchesConnectEventFields(null, { action: 'submitted' })).toBe(false);
  });

  it('matches everything with no filters', () => {
    expect(matchesConnectEventFields(review, {})).toBe(true);
  });
});
