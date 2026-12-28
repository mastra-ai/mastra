import { DEFAULT_REVIEW_ASSETS_BASE_URL, MERGE_RISK_METER_SIZE, REVIEW_PICTURE_WIDTH } from './review-assets.js';
import { MERGE_RISK_LEVELS, plainMarkdownLine } from './review-merge-risk.js';
import type { MergeRisk, MergeRiskLevel } from './review-merge-risk.js';
import { ACTOR_ATTRIBUTION_LINE } from './review-verdict.js';

type Verdict = 'approve' | 'request-changes';

const GITHUB_VERDICTS = {
  approve: { line: 'Verdict: approve', heading: 'Approved', picture: 'review-approved' },
  'request-changes': { line: 'Verdict: request changes', heading: 'Changes requested', picture: 'review-changes' },
} as const satisfies Record<Verdict, unknown>;

const VERDICT_LINE = /^[\s*_#>]*verdict\b/i;
/** The verdict itself, which the heading replaces, and the punctuation before anything written after it. */
const VERDICT_WORDS =
  /^[\s*_#>]*verdict[*_]*:[\s*_]*(?:approved?|request changes|changes requested)\b[\s*_.,:;\u2013\u2014-]*/i;
const REVIEWED_HEAD_LINE = /^[\s*_>-]*reviewed head[*_]*:/i;

/** Splits a review body after the `Verdict:` and `Reviewed head:` lines it opens with. */
function readHeader(body: string) {
  const lines = body.split('\n');
  const nextLine = (from: number) => lines.findIndex((line, i) => i >= from && line.trim() !== '');
  const first = nextLine(0);
  const attributed = first !== -1 && ACTOR_ATTRIBUTION_LINE.test(lines[first]!.trim());
  let end = attributed ? first + 1 : 0;
  const verdict = nextLine(end);
  if (verdict !== -1 && VERDICT_LINE.test(lines[verdict]!)) {
    const head = nextLine(verdict + 1);
    end = (head !== -1 && REVIEWED_HEAD_LINE.test(lines[head]!) ? head : verdict) + 1;
  }
  return {
    attribution: attributed ? lines[first]! : undefined,
    header: lines.slice(attributed ? first + 1 : 0, end),
    rest: lines.slice(end).join('\n').trim(),
  };
}

/** Joins the parts that have content with a blank line, so each one renders as its own block. */
const blocks = (...parts: (string | undefined)[]) => parts.filter(Boolean).join('\n\n');

function themedImage(baseUrl: string, name: string, attributes: string): string {
  return `<picture><source media="(prefers-color-scheme: dark)" srcset="${baseUrl}/${name}-dark.png"><img src="${baseUrl}/${name}-light.png" ${attributes}></picture>`;
}

/**
 * The body a review verdict is published with. The model writes plain lines (`## Verdict: approve`, then
 * `Reviewed head: <sha>`), which Factory reads and checks first.
 *
 * GitHub shows them as a picture, a heading and a merge-risk line, with the head as a small note at the end. The verdict,
 * the head and the merge risk also stay on top as hidden lines in the same words, for Factory, agents and anything else
 * that reads the comment without seeing the pictures. The picture shows the verdict only: an approved change can be
 * risky to merge, and a blocked one safe.
 *
 * Other providers keep the lines as written and get the merge risk as one line of text after them.
 */
export function layOutReview({
  body = '',
  verdict,
  mergeRisk,
  reviewedHead,
  provider,
  assetsBaseUrl = DEFAULT_REVIEW_ASSETS_BASE_URL,
}: {
  body?: string;
  verdict: Verdict;
  mergeRisk: MergeRisk;
  /** The full SHA the body names, already checked against the change request. */
  reviewedHead?: string;
  provider: string;
  assetsBaseUrl?: string;
}): string {
  const { attribution, header, rest } = readHeader(body);
  const level = mergeRisk.level as MergeRiskLevel;
  const label = MERGE_RISK_LEVELS[level].label.toLowerCase();
  const reason = plainMarkdownLine(mergeRisk.reason.trim());
  if (provider !== 'github') {
    return blocks(
      attribution,
      header.join('\n').trim(),
      `**Merge risk: ${label}** (${level}/5, 5 is safest). ${reason}`,
      rest,
    );
  }

  const { line, heading, picture } = GITHUB_VERDICTS[verdict];
  const hidden = [
    line,
    reviewedHead && `Reviewed head: ${reviewedHead}`,
    `Merge risk: ${label} (${level}/5, 5 is safest)`,
  ];
  // Anything else the model wrote on the verdict line is kept as text.
  const written = header
    .filter(text => !REVIEWED_HEAD_LINE.test(text))
    .map(text => text.replace(VERDICT_WORDS, ''))
    .join('\n')
    .trim();
  const meter = themedImage(
    assetsBaseUrl,
    `merge-risk-${level}`,
    `alt="" width="${MERGE_RISK_METER_SIZE.width}" height="${MERGE_RISK_METER_SIZE.height}"`,
  );
  return blocks(
    attribution,
    [
      ...hidden.filter(Boolean).map(text => `<!-- ${text} -->`),
      themedImage(assetsBaseUrl, picture, `alt="${line}" width="${REVIEW_PICTURE_WIDTH}"`),
    ].join('\n'),
    `### ${heading}`,
    `Merge risk · ${label} ${meter}`,
    reason,
    written,
    rest,
    reviewedHead && `<h6 align="right">Reviewed head · <code>${reviewedHead.slice(0, 7)}</code></h6>`,
  );
}
