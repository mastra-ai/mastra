import { DEFAULT_REVIEW_ASSETS_BASE_URL, MERGE_RISK_METER_SIZE, REVIEW_PICTURE_WIDTH } from './review-assets.js';
import type { MergeRisk } from './review-merge-risk.js';
import { ACTOR_ATTRIBUTION_LINE, namesOnlyVerdict } from './review-verdict.js';

type Verdict = 'approve' | 'request-changes';

const GITHUB_VERDICTS = {
  approve: { line: 'Verdict: approve', heading: 'Approved', picture: 'review-approved' },
  'request-changes': { line: 'Verdict: request changes', heading: 'Changes requested', picture: 'review-changes' },
} as const satisfies Record<Verdict, unknown>;

/** The number in each merge-risk picture's file name: 5 is the safest. */
const MERGE_RISK_PICTURES = { minimal: 5, low: 4, moderate: 3, high: 2, critical: 1 } as const satisfies Record<
  MergeRisk['level'],
  number
>;

const VERDICT_LINE = /^[\s*_#>`]*verdict(?![a-z0-9])/i;
const REVIEWED_HEAD_LINE = /^[\s*_>-]*reviewed head[*_]*:/i;
const ONLY_REVIEWED_HEAD = /^[\s*_>-]*reviewed head[*_]*:[\s*_`]*[0-9a-f]+[\s*_`.]*$/i;

/** Whether a header line says nothing the laid-out review does not show itself. */
const isShownByLayout = (line: string) => namesOnlyVerdict(line) || ONLY_REVIEWED_HEAD.test(line);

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
    // Blank lines around the findings go; indentation on the first one can open a code block, so it stays.
    rest: lines
      .slice(end)
      .join('\n')
      .replace(/^(?:[^\S\n]*\n)+/, '')
      .trimEnd(),
  };
}

/** Joins the parts that have content with a blank line, so each one renders as its own block. */
const blocks = (...parts: (string | undefined)[]) => parts.filter(Boolean).join('\n\n');

function themedImage(baseUrl: string, name: string, attributes: string): string {
  // `reviewAssetsBaseUrl` lets no quote or angle bracket through; an `&` would still be read as an entity.
  const url = `${baseUrl.replaceAll('&', '&amp;')}/${name}`;
  return `<picture><source media="(prefers-color-scheme: dark)" srcset="${url}-dark.png"><img src="${url}-light.png" ${attributes}></picture>`;
}

const mergeRiskMeter = (baseUrl: string, level: MergeRisk['level']) =>
  themedImage(
    baseUrl,
    `merge-risk-${MERGE_RISK_PICTURES[level]}`,
    `alt="" width="${MERGE_RISK_METER_SIZE.width}" height="${MERGE_RISK_METER_SIZE.height}"`,
  );

/**
 * The body a review verdict is published with. The model writes plain lines (`## Verdict: approve`, then
 * `Reviewed head: <sha>`), which Factory reads and checks first.
 *
 * GitHub shows them centered: a heading, a picture, then the merge risk as five lines with its level below. Sentences stay
 * on the left, the reason for the merge risk first. The head is a small note at the end. The verdict, the head and the merge risk also stay on top as hidden lines in the same words, for
 * Factory, agents and anything else that reads the comment without seeing the pictures. The heading says what the picture
 * shows, so the picture has no alt text of its own and a screen reader says the verdict once. The picture shows the
 * verdict only: an approved change can be risky to merge, and a blocked one safe.
 *
 * Other providers keep the lines as written and get the merge risk as one line of text after them.
 *
 * The merge risk is information, so a review without one is published without that part.
 */
export function layOutReview({
  body = '',
  verdict,
  mergeRisk,
  reviewedHead,
  notice,
  provider,
  assetsBaseUrl = DEFAULT_REVIEW_ASSETS_BASE_URL,
}: {
  body?: string;
  verdict: Verdict;
  mergeRisk?: MergeRisk;
  /** The full SHA the verdict covers: the one the body names, already checked, or the head Factory read. */
  reviewedHead?: string;
  /** Something Factory has to tell the readers, shown above the findings. */
  notice?: string;
  provider: string;
  assetsBaseUrl?: string;
}): string {
  const { attribution, header, rest } = readHeader(body);
  const reason = mergeRisk?.reason.replace(/\s+/g, ' ');
  if (provider !== 'github') {
    return blocks(
      attribution,
      header.join('\n').trim(),
      mergeRisk && `**Merge risk: ${mergeRisk.level}.** ${reason}`,
      notice,
      rest,
    );
  }

  const { line, heading, picture } = GITHUB_VERDICTS[verdict];
  const hidden = [
    line,
    reviewedHead && `Reviewed head: ${reviewedHead}`,
    mergeRisk && `Merge risk: ${mergeRisk.level}`,
  ];
  return blocks(
    attribution,
    // GitHub centers what is inside the div, and the blank lines keep the markdown in it working.
    [...hidden.filter(Boolean).map(text => `<!-- ${text} -->`), '<div align="center">'].join('\n'),
    `### ${heading}`,
    themedImage(assetsBaseUrl, picture, `alt="" width="${REVIEW_PICTURE_WIDTH}"`),
    mergeRisk && `${mergeRiskMeter(assetsBaseUrl, mergeRisk.level)}<br>Merge risk **${mergeRisk.level}**`,
    '</div>',
    mergeRisk && `**Why ${mergeRisk.level}:** ${reason}`,
    notice,
    header
      .filter(written => !isShownByLayout(written))
      .join('\n')
      .trim(),
    rest,
    reviewedHead && `<h6 align="right">Reviewed head <code>${reviewedHead.slice(0, 7)}</code></h6>`,
  );
}
