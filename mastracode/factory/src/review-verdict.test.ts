import { describe, expect, it } from 'vitest';
import { normalizedVerdictLine, requestsChangesVerdict, withReviewedHeadFooter } from './review-verdict.js';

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
});

describe('withReviewedHeadFooter', () => {
  const head = 'cd1e5903851234567890abcdef1234567890abcd';
  const footer = `<p align="right"><sub>Reviewed head: ${head}</sub></p>`;

  it('moves the Reviewed head line under the verdict to a small note at the end', () => {
    expect(
      withReviewedHeadFooter(`## Verdict: approve\n\nReviewed head: ${head}\n\nSafe to merge.\n\nNo findings.\n`),
    ).toBe(`## Verdict: approve\n\nSafe to merge.\n\nNo findings.\n\n${footer}`);
  });

  it('reads the line below the proxy attribution and in the markdown the model wraps it in', () => {
    expect(
      withReviewedHeadFooter(
        `> Opened by @bot\n\n**Verdict: approve**\n**Reviewed head:** \`${head.toUpperCase()}\`\n\nLGTM.`,
      ),
    ).toBe(`> Opened by @bot\n\n**Verdict: approve**\n\nLGTM.\n\n${footer}`);
  });

  it('leaves a body without a leading verdict or a well-formed Reviewed head line as written', () => {
    for (const body of [
      `Reviewed head: ${head}\n\nA question.`,
      `## Verdict: approve\n\nSafe to merge.\n\nReviewed head: ${head}`,
      '## Verdict: approve\nReviewed head: abc123\n\nLGTM.',
    ]) {
      expect(withReviewedHeadFooter(body)).toBe(body);
    }
  });
});
