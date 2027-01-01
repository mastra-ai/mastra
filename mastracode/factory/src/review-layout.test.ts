import { describe, expect, it } from 'vitest';
import { isFactoryApproveVerdict, isFactoryRequestChangesVerdict } from './integrations/github/stale-reviews.js';
import { layOutReview } from './review-layout.js';
import { requestsChangesVerdict, reviewVerdict } from './review-verdict.js';

const head = 'cd1e5903851234567890abcdef1234567890abcd';
const mergeRisk = { level: 'high', reason: 'Adds a migration.' } as const;
const assetsBaseUrl = 'https://assets.test';

const github = (
  body: string | undefined,
  verdict: 'approve' | 'request-changes' = 'approve',
  reviewedHead?: string,
  notice?: string,
) => layOutReview({ body, verdict, mergeRisk, reviewedHead, notice, provider: 'github', assetsBaseUrl });

/** The body from its heading on, without the markup for the pictures and the centering. */
const visible = (body: string) =>
  body
    .slice(body.indexOf('### '))
    .replace(/<picture>.*<\/picture>(\n\n|<br>)/g, '')
    .replace('\n\n</div>', '');

describe('layOutReview on GitHub', () => {
  it('shows an approval of a risky change with the same picture as any approval', () => {
    const body = `## Verdict: approve\nReviewed head: ${head}\n\nSafe to merge.\n\n| # | Severity |\n| - | - |`;
    expect(github(body, 'approve', head)).toBe(
      [
        '<!-- Verdict: approve -->',
        `<!-- Reviewed head: ${head} -->`,
        '<!-- Merge risk: high -->',
        '<div align="center">',
        '',
        '### Approved',
        '',
        '<picture><source media="(prefers-color-scheme: dark)" srcset="https://assets.test/review-approved-dark.png"><img src="https://assets.test/review-approved-light.png" alt="" width="204"></picture>',
        '',
        '<picture><source media="(prefers-color-scheme: dark)" srcset="https://assets.test/merge-risk-2-dark.png"><img src="https://assets.test/merge-risk-2-light.png" alt="" width="204" height="8"></picture><br>Merge risk **high**',
        '',
        '</div>',
        '',
        '**Why high:** Adds a migration.',
        '',
        'Safe to merge.',
        '',
        '| # | Severity |',
        '| - | - |',
        '',
        '<h6 align="right">Reviewed head <code>cd1e590</code></h6>',
      ].join('\n'),
    );
  });

  it('names requested changes in the picture and the heading', () => {
    const laidOut = github('Verdict: request changes\n\nFix it.', 'request-changes');
    expect(laidOut).toContain('/review-changes-light.png"');
    expect(visible(laidOut)).toBe(
      '### Changes requested\n\nMerge risk **high**\n\n**Why high:** Adds a migration.\n\nFix it.',
    );
  });

  it.each([
    ['no body', undefined, ''],
    ['no verdict line', 'Looks good.', '\n\nLooks good.'],
    ['a bold verdict line', '**Verdict:** approve\nLooks good.', '\n\nLooks good.'],
    ['text after the verdict', '**Verdict: approve**, safe.\n\nDone.', '\n\n**Verdict: approve**, safe.\n\nDone.'],
    ['a space before the colon', '**Verdict :** approve\n\nDone.', '\n\nDone.'],
    ['a verdict in backticks', '**Verdict:** `approve`\n\nDone.', '\n\nDone.'],
    ['underscores around the line', '__Verdict: approve__\n\nDone.', '\n\nDone.'],
    ['a verdict it does not recognize', 'Verdict: needs work\nFix it.', '\n\nVerdict: needs work\n\nFix it.'],
    ['a warning under the verdict', '## Verdict: approve\n> ⚠️ Warning\n\nDone.', '\n\n> ⚠️ Warning\n\nDone.'],
    [
      'a verdict quoted in the findings',
      '## Verdict: approve\n\nThe old review said:\n\n## Verdict: request changes',
      '\n\nThe old review said:\n\n## Verdict: request changes',
    ],
    ['a code block that opens the findings', 'Verdict: approve\n\n    a();\n    b();\n', '\n\n    a();\n    b();'],
    ['Windows line endings', '## Verdict: approve\r\n\r\nDone.\r\n', '\n\nDone.'],
  ])('keeps everything else the review says: %s', (_, body, rest) => {
    expect(visible(github(body))).toBe(`### Approved\n\nMerge risk **high**\n\n**Why high:** Adds a migration.${rest}`);
  });

  it.each([
    'request-changes',
    'request_changes',
    '`changes requested`',
    'request **changes**',
    '**request** _changes_',
  ])('shows a verdict spelled %s once', spelling => {
    expect(visible(github(`Verdict: ${spelling}\n\nFix it.`, 'request-changes'))).toBe(
      '### Changes requested\n\nMerge risk **high**\n\n**Why high:** Adds a migration.\n\nFix it.',
    );
  });

  it('escapes an ampersand in a configured pictures URL', () => {
    const laidOut = layOutReview({
      verdict: 'approve',
      mergeRisk,
      provider: 'github',
      assetsBaseUrl: 'https://assets.test/review&copy;',
    });
    expect(laidOut).toContain('src="https://assets.test/review&amp;copy;/review-approved-light.png"');
    expect(laidOut).not.toContain('review&copy;');
  });

  it('keeps a head line that says more than the head', () => {
    const line = `**Reviewed head:** \`${head}\` (rebased on main)`;
    expect(visible(github(`**Verdict: approve**\n\n${line}\n\nDone.`))).toBe(
      `### Approved\n\nMerge risk **high**\n\n**Why high:** Adds a migration.\n\n${line}\n\nDone.`,
    );
  });

  it('publishes a verdict without a merge risk', () => {
    const laidOut = layOutReview({ body: 'Verdict: approve\n\nDone.', verdict: 'approve', provider: 'github' });
    expect(visible(laidOut)).toBe('### Approved\n\nDone.');
    expect(laidOut).not.toMatch(/merge.risk/i);
    expect(reviewVerdict('comment', laidOut)).toBe('approve');
  });

  it("shows Factory's own notice above the findings", () => {
    const laidOut = github(`## Verdict: approve\n\nReviewed head: ${head}\n\nDone.`, 'approve', head, '> ⚠️ Notice');
    expect(visible(laidOut)).toBe(
      '### Approved\n\nMerge risk **high**\n\n**Why high:** Adds a migration.\n\n> ⚠️ Notice\n\nDone.\n\n<h6 align="right">Reviewed head <code>cd1e590</code></h6>',
    );
  });

  it('keeps the attribution line on top and still reads the verdict below it', () => {
    const laidOut = github(
      `> Opened by @someone\n\n## Verdict: approve\nReviewed head: ${head}\n\nDone.`,
      'approve',
      head,
    );
    expect(laidOut.startsWith('> Opened by @someone\n\n<!-- Verdict: approve -->\n')).toBe(true);
    expect(isFactoryApproveVerdict(laidOut)).toBe(true);
    expect(visible(laidOut)).toBe(
      '### Approved\n\nMerge risk **high**\n\n**Why high:** Adds a migration.\n\nDone.\n\n<h6 align="right">Reviewed head <code>cd1e590</code></h6>',
    );
  });

  it.each([
    ['approve', true, false],
    ['request-changes', false, true],
  ] as const)('publishes a %s Factory reads back', (verdict, approves, requestsChanges) => {
    const laidOut = github('Findings.\n\nVerdict: something else', verdict);
    for (const posted of [laidOut, `> Opened by @someone\n\n${laidOut}`]) {
      expect(reviewVerdict('comment', posted)).toBe(verdict);
      expect(isFactoryApproveVerdict(posted)).toBe(approves);
      expect(isFactoryRequestChangesVerdict(posted)).toBe(requestsChanges);
      expect(requestsChangesVerdict(posted)).toBe(requestsChanges);
    }
  });

  it('shows a reason written over several lines as one sentence', () => {
    const laidOut = layOutReview({
      verdict: 'approve',
      mergeRisk: { level: 'low', reason: 'Local change.\r\n\nWell tested.' },
      provider: 'github',
    });
    expect(visible(laidOut)).toBe('### Approved\n\nMerge risk **low**\n\n**Why low:** Local change. Well tested.');
  });
});

describe('layOutReview elsewhere', () => {
  const gitlab = (body: string | undefined) =>
    layOutReview({ body, verdict: 'approve', mergeRisk, provider: 'gitlab' });

  it.each([
    [
      `## Verdict: approve\nReviewed head: ${head}\n\nSafe to merge.`,
      `## Verdict: approve\nReviewed head: ${head}\n\n**Merge risk: high.** Adds a migration.\n\nSafe to merge.`,
    ],
    [
      'Verdict: approve\n\n    a();\n    b();',
      'Verdict: approve\n\n**Merge risk: high.** Adds a migration.\n\n    a();\n    b();',
    ],
    ['Looks good.', '**Merge risk: high.** Adds a migration.\n\nLooks good.'],
    [undefined, '**Merge risk: high.** Adds a migration.'],
  ])('keeps the lines as written and adds the merge risk as text', (body, published) => {
    expect(gitlab(body)).toBe(published);
  });

  it('keeps the review as written without a merge risk', () => {
    const body = `## Verdict: approve\nReviewed head: ${head}\n\nSafe to merge.`;
    expect(layOutReview({ body, verdict: 'approve', provider: 'gitlab' })).toBe(body);
  });
});
