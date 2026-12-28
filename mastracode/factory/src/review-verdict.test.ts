import { describe, expect, it } from 'vitest';
import { leadingVerdict, normalizedVerdictLine, opensLaidOut, requestsChangesVerdict } from './review-verdict.js';

describe('requestsChangesVerdict', () => {
  // The Platform GitHub proxy prefixes every body it writes for a session with
  // an attribution line, so the verdict a review posts is on the second line.
  it('reads the verdict below the proxy attribution line', () => {
    const body = '> Opened by @DSchau\n\nVerdict: request changes\nReviewed head: abc';
    expect(normalizedVerdictLine(body)).toBe('verdict: request changes');
    expect(requestsChangesVerdict(body)).toBe(true);
  });

  it('does not look past a first line that is not the attribution', () => {
    expect(requestsChangesVerdict('Looks fine to me.\nVerdict: request changes')).toBe(false);
    expect(requestsChangesVerdict('> Opened by @DSchau\n\nThanks, will fix.')).toBe(false);
  });

  it('reads the hidden verdict a published review opens with', () => {
    const body =
      '<!-- Verdict: request changes -->\n<!-- Merge risk: low (4/5, 5 is safest) -->\n\n### Changes requested';
    expect(normalizedVerdictLine(body)).toBe('verdict: request changes');
    expect(requestsChangesVerdict(body)).toBe(true);
    expect(requestsChangesVerdict(`> Opened by @DSchau\n\n${body}`)).toBe(true);
    expect(opensLaidOut(`> Opened by @DSchau\n\n${body}`)).toBe(true);
  });

  it('does not count a hidden verdict below the first line, or a hidden line with more than one', () => {
    expect(requestsChangesVerdict('Looks fine to me.\n<!-- Verdict: request changes -->')).toBe(false);
    expect(requestsChangesVerdict('<!-- Verdict: approve --> <!-- Verdict: request changes -->')).toBe(false);
    expect(opensLaidOut('## Verdict: approve\n\nThe diff adds `<!-- Verdict: approve -->`.')).toBe(false);
  });
});

describe('leadingVerdict', () => {
  it.each([
    ['## Verdict: approve', 'approve'],
    ['## Verdict: approved', 'approve'],
    ['**Verdict**: approve', 'approve'],
    ['Verdict: approve (approval not recorded)', 'approve'],
    ['**Verdict**: request changes', 'request-changes'],
    ['Verdict : changes requested', 'request-changes'],
    ['## Verdict: request-changes', 'request-changes'],
    ['Verdict: `request_changes`', 'request-changes'],
    ['<!-- Verdict: request changes -->', 'request-changes'],
    ['Verdict: approval pending', undefined],
    ['Verdict: needs work', undefined],
    ['Looks good.', undefined],
  ])('reads %s', (body, verdict) => {
    expect(leadingVerdict(body)).toBe(verdict);
  });
});
