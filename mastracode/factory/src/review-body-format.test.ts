import { describe, expect, it } from 'vitest';
import { isReviewVerdictBody, reviewBodyFormatError, reviewBodyFormatProblems } from './review-body-format.js';

const head = 'cd1e5903851234567890abcdef1234567890abcd';
const footer =
  '<sub>[Factory session](https://factory.example/s/1) · Review runtime: model, reasoning setting: high.</sub>';
const notes = ['<details>', '<summary>Review notes</summary>', '', 'Tests: ran the suite.', '', '</details>'];

const requestChanges = [
  '## Verdict: request changes',
  `Reviewed head: ${head}`,
  '',
  'The abort path leaks an unhandled rejection.',
  '',
  '| # | Severity | Blocks merge | Type | Finding | Where |',
  '|---|---|---|---|---|---|',
  '| 1 | ●●●○ high | Yes | Correctness | Rejection is never handled | [a.ts:3](https://github.com/o/r/blob/x/a.ts#L3) |',
  '| 2 | ●○○○ low | No | Tests | Missing abort test | [a.test.ts:9](https://github.com/o/r/blob/x/a.test.ts#L9) |',
  '',
  '### Required changes',
  '',
  '1. `a.ts:3`: handle the rejection.',
  '',
  ...notes,
  '',
  footer,
].join('\n');

const approve = [
  '## Verdict: approve',
  `Reviewed head: ${head}`,
  '',
  'Looks right.',
  '',
  'No findings.',
  '',
  ...notes,
  '',
  footer,
].join('\n');

describe('reviewBodyFormatProblems', () => {
  it('accepts template request-changes and approve verdicts', () => {
    expect(reviewBodyFormatProblems(requestChanges)).toEqual([]);
    expect(reviewBodyFormatProblems(approve)).toEqual([]);
    expect(reviewBodyFormatProblems(`> Opened by @alice\n${approve}`)).toEqual([]);
  });

  it('accepts the GitLab approval fallback comment with only its footer', () => {
    expect(
      reviewBodyFormatProblems(
        `## Verdict: approve (approval not recorded)\nReviewed head: ${head}\n\nGitLab refused.\n\n${footer}`,
      ),
    ).toEqual([]);
  });

  it('rejects a free-form verdict and names every missing part', () => {
    const problems = reviewBodyFormatProblems('**Verdict: approve**\n\nLGTM, nice work.');
    expect(problems.join('\n')).toMatch(/Line 1 must be exactly/);
    expect(problems.join('\n')).toMatch(/Line 2 must be "Reviewed head:/);
    expect(problems.join('\n')).toMatch(/findings table/);
    expect(problems.join('\n')).toMatch(/Review notes/);
    expect(problems.join('\n')).toMatch(/session footer/);
  });

  it('checks findings rows', () => {
    const bad = requestChanges.replace('| 2 | ●○○○ low | No | Tests |', '| 3 | low | maybe | Nit |');
    const problems = reviewBodyFormatProblems(bad).join('\n');
    expect(problems).toMatch(/Findings row 2: number rows/);
    expect(problems).toMatch(/Findings row 2: Severity must be one of/);
    expect(problems).toMatch(/Findings row 2: Blocks merge/);
    expect(problems).toMatch(/Findings row 2: Type must be one of/);
  });

  it('requires required changes on request changes and forbids them on approve', () => {
    expect(reviewBodyFormatProblems(requestChanges.replace('### Required changes', '### Changes')).join('\n')).toMatch(
      /needs "### Required changes"/,
    );
    expect(
      reviewBodyFormatProblems(approve.replace('No findings.', 'No findings.\n\n### Required changes\n\n1. x')).join(
        '\n',
      ),
    ).toMatch(/approve verdict has no "### Required changes"/);
  });

  it('rejects bare issue references', () => {
    expect(reviewBodyFormatProblems(approve.replace('Looks right.', 'Fixes the bug from #123.')).join('\n')).toMatch(
      /"#n"/,
    );
  });
});

describe('reviewBodyFormatError', () => {
  it('leaves bodies that are not verdicts alone', () => {
    expect(isReviewVerdictBody('Looks fine, one question inline.')).toBe(false);
    expect(reviewBodyFormatError('Looks fine, one question inline.')).toBeUndefined();
    expect(reviewBodyFormatError(undefined)).toBeUndefined();
  });

  it('says nothing was posted when a verdict departs from the template', () => {
    expect(reviewBodyFormatError(approve)).toBeUndefined();
    expect(reviewBodyFormatError('Verdict: approve\n\nLGTM.')).toMatch(/nothing was posted/);
  });
});
