import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MERGE_RISK_BADGE_BASE_URL,
  mergeRiskBadgeBaseUrl,
  mergeRiskSchema,
  plainMarkdownLine,
  renderMergeRiskBadge,
  withMergeRiskBadge,
} from './review-merge-risk.js';

const head = 'cd1e5903851234567890abcdef1234567890abcd';
const assets = DEFAULT_MERGE_RISK_BADGE_BASE_URL;

describe('mergeRiskSchema', () => {
  it.each([
    ['level 0', { level: 0, reason: 'Docs only.' }],
    ['level 6', { level: 6, reason: 'Docs only.' }],
    ['a fractional level', { level: 4.5, reason: 'Docs only.' }],
    ['a level given as text', { level: '4', reason: 'Docs only.' }],
    ['a reason over two lines', { level: 4, reason: 'Local change.\nWell tested.' }],
    ['a reason with a carriage return', { level: 4, reason: 'Local change.\r\nWell tested.' }],
    ['an empty reason', { level: 4, reason: '   ' }],
    ['a reason over 280 characters', { level: 4, reason: 'x'.repeat(281) }],
    ['no reason', { level: 4 }],
  ])('rejects %s', (_, value) => {
    expect(mergeRiskSchema.safeParse(value).success).toBe(false);
  });

  it('accepts every level from 1 to 5 and trims the reason', () => {
    for (const level of [1, 2, 3, 4, 5]) {
      expect(mergeRiskSchema.parse({ level, reason: '  Touches billing.  ' })).toEqual({
        level,
        reason: 'Touches billing.',
      });
    }
  });
});

describe('renderMergeRiskBadge', () => {
  it('renders a light and a dark badge on GitHub, with the reason under it', () => {
    expect(renderMergeRiskBadge({ level: 2, reason: 'Adds a migration.', provider: 'github' })).toBe(
      [
        `<picture><source media="(prefers-color-scheme: dark)" srcset="${assets}/merge-risk-2-dark.png"><img alt="Merge risk: High (2/5)" src="${assets}/merge-risk-2-light.png" width="260"></picture>`,
        '',
        'Adds a migration.',
      ].join('\n'),
    );
  });

  it('renders one line of text on GitLab', () => {
    expect(renderMergeRiskBadge({ level: 5, reason: 'Docs only.', provider: 'gitlab' })).toBe(
      '**Merge risk: Minimal (5/5).** Docs only.',
    );
  });

  it('serves the badge from the configured base URL', () => {
    expect(
      renderMergeRiskBadge({ level: 1, reason: 'Drops a column.', provider: 'github', baseUrl: 'https://a.test/b' }),
    ).toContain('src="https://a.test/b/merge-risk-1-light.png"');
  });

  it('keeps the reason plain text', () => {
    expect(
      renderMergeRiskBadge({
        level: 3,
        reason: '<img src=x> changes `core` *and* [docs](https://x.test) | #1 & more',
        provider: 'gitlab',
      }),
    ).toBe(
      '**Merge risk: Moderate (3/5).** \\<img src=x\\> changes \\`core\\` \\*and\\* \\[docs\\](https://x.test) \\| \\#1 \\& more',
    );
  });
});

describe('plainMarkdownLine', () => {
  it.each([
    ['- a list item', '\\- a list item'],
    ['+ a list item', '\\+ a list item'],
    ['1. a numbered item', '1\\. a numbered item'],
    ['2) a numbered item', '2\\) a numbered item'],
    ['> a quote', '\\> a quote'],
    ['--- a rule', '\\--- a rule'],
    ['A plain sentence.', 'A plain sentence.'],
  ])('neutralises a leading block marker: %s', (input, expected) => {
    expect(plainMarkdownLine(input)).toBe(expected);
  });
});

describe('withMergeRiskBadge', () => {
  const badge = '<picture>BADGE</picture>\n\nReason.';

  it("goes right after the skill template's verdict and reviewed-head lines", () => {
    const body = `## Verdict: approve\n\nReviewed head: ${head}\n\nSafe to merge.\n\nNo findings.`;
    expect(withMergeRiskBadge(body, badge)).toBe(
      `## Verdict: approve\n\nReviewed head: ${head}\n\n${badge}\n\nSafe to merge.\n\nNo findings.`,
    );
  });

  it('goes after a reviewed-head line that directly follows the verdict', () => {
    expect(withMergeRiskBadge(`Verdict: request changes\nReviewed head: ${head}\nFix it.`, badge)).toBe(
      `Verdict: request changes\nReviewed head: ${head}\n\n${badge}\n\nFix it.`,
    );
  });

  it('goes after the verdict when the body names no head', () => {
    expect(withMergeRiskBadge('**Verdict:** approve\nLooks good.', badge)).toBe(
      `**Verdict:** approve\n\n${badge}\n\nLooks good.`,
    );
  });

  it('keeps a quote attached to the header lines above the badge', () => {
    expect(withMergeRiskBadge(`## Verdict: approve\nReviewed head: ${head}\n> ⚠️ Warning\n\nLooks good.`, badge)).toBe(
      `## Verdict: approve\nReviewed head: ${head}\n> ⚠️ Warning\n\n${badge}\n\nLooks good.`,
    );
  });

  it('reads the verdict below the proxy attribution line', () => {
    expect(withMergeRiskBadge(`> Opened by @someone\n\n## Verdict: approve\nReviewed head: ${head}`, badge)).toBe(
      `> Opened by @someone\n\n## Verdict: approve\nReviewed head: ${head}\n\n${badge}`,
    );
  });

  it('goes on top of a body without a verdict line', () => {
    expect(withMergeRiskBadge('Looks good.', badge)).toBe(`${badge}\n\nLooks good.`);
  });

  it('is the whole body of an approval without one', () => {
    expect(withMergeRiskBadge(undefined, badge)).toBe(badge);
    expect(withMergeRiskBadge('', badge)).toBe(badge);
  });
});

describe('mergeRiskBadgeBaseUrl', () => {
  it('serves the badges from the repository by default', () => {
    expect(mergeRiskBadgeBaseUrl({})).toBe(DEFAULT_MERGE_RISK_BADGE_BASE_URL);
    expect(mergeRiskBadgeBaseUrl({ FACTORY_MERGE_RISK_BADGE_BASE_URL: '  ' })).toBe(DEFAULT_MERGE_RISK_BADGE_BASE_URL);
  });

  it('uses a configured http(s) base URL without its trailing slash', () => {
    expect(mergeRiskBadgeBaseUrl({ FACTORY_MERGE_RISK_BADGE_BASE_URL: ' https://assets.example.com/risk/ ' })).toBe(
      'https://assets.example.com/risk',
    );
  });

  it.each(['javascript:alert(1)', 'not a url', 'https://a.test/"><script>', 'ftp://a.test/risk'])(
    'ignores a base URL it cannot put in an attribute: %s',
    value => {
      expect(mergeRiskBadgeBaseUrl({ FACTORY_MERGE_RISK_BADGE_BASE_URL: value })).toBe(
        DEFAULT_MERGE_RISK_BADGE_BASE_URL,
      );
    },
  );
});
