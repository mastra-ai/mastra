import { DEFAULT_REVIEW_ASSETS_BASE_URL, MERGE_RISK_METER_SIZE, REVIEW_PICTURE_WIDTH } from './review-assets.js';
import { MERGE_RISK_LEVELS, plainMarkdownLine } from './review-merge-risk.js';
import type { MergeRisk, MergeRiskLevel } from './review-merge-risk.js';
import { ACTOR_ATTRIBUTION_LINE } from './review-verdict.js';

type Verdict = 'approve' | 'request-changes';

const GITHUB_VERDICTS = {
  approve: { line: 'Verdict: approve', heading: 'Approved', picture: 'review-approved' },
  'request-changes': { line: 'Verdict: request changes', heading: 'Changes requested', picture: 'review-changes' },
} as const satisfies Record<Verdict, unknown>;

const VERDICT_LINE = /^[\s*_#>`]*verdict(?![a-z0-9])/i;
/**
 * The verdict itself in every spelling `leadingVerdict` reads, which the heading replaces, with the marks and punctuation
 * attached to it. A mark after a space opens what follows, so it stays.
 */
const VERDICT_WORDS =
  /^[\s*_#>`]*verdict[\s*_`#>]*:[\s*_`#>]*(?:approved?|request(?:[\s*_`#>]+|-)changes|changes(?:[\s*_`#>]+|-)requested)(?![a-z0-9])[*_`.,:;\u2013\u2014-]*[\s.,:;\u2013\u2014-]*/i;
const REVIEWED_HEAD_LINE = /^[\s*_>-]*reviewed head[*_]*:/i;
const REVIEWED_HEAD_WORDS = /^[\s*_>-]*reviewed head[*_]*:[\s*_`]*[0-9a-f]+`?[*_]*\s*/i;

/** What the model wrote on a header line after the words Factory shows itself. */
function textAfterHeader(line: string): string {
  const text = line.replace(REVIEWED_HEAD_LINE.test(line) ? REVIEWED_HEAD_WORDS : VERDICT_WORDS, '').trimEnd();
  // `**Verdict: approve, safe**` opens its emphasis in the part that is cut, so the closing mark goes too. A list bullet
  // and the underscore in `request_changes` open nothing.
  const cut = line
    .slice(0, line.trimEnd().length - text.length)
    .replace(/^[\s>]*\*\s/, '')
    .replace(/request_+changes|changes_+requested/i, '');
  const open: string[] = [];
  for (const { 0: marks, index } of cut.matchAll(/[*_]+/g)) {
    const closes = /\S/.test(cut[index - 1] ?? '');
    const opens = !closes || /[^\s.,:;]/.test(cut[index + marks.length] ?? '');
    for (let [run] of marks.matchAll(/\*+|_+/g)) {
      // One run can close several, or part of one: `*Verdict: **approve***`, `***Verdict:** approve, safe*`.
      while (closes && run && open.at(-1)?.[0] === run[0]) {
        const last = open.pop()!;
        if (last.length > run.length) open.push(last.slice(run.length));
        run = run.slice(last.length);
      }
      if (run && opens) open.push(run);
    }
  }
  // The mark that opened first closes last.
  return open.reduce((kept, mark) => (kept.endsWith(mark) ? kept.slice(0, -mark.length).trimEnd() : kept), text);
}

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

/**
 * The body a review verdict is published with. The model writes plain lines (`## Verdict: approve`, then
 * `Reviewed head: <sha>`), which Factory reads and checks first.
 *
 * GitHub shows them centered: a heading, a picture, then the merge risk as five lines with its words below. The head is a
 * small note at the end. The verdict, the head and the merge risk also stay on top as hidden lines in the same words, for
 * Factory, agents and anything else that reads the comment without seeing the pictures. The heading says what the picture
 * shows, so the picture has no alt text of its own and a screen reader says the verdict once. The picture shows the
 * verdict only: an approved change can be risky to merge, and a blocked one safe.
 *
 * Other providers keep the lines as written and get the merge risk as one line of text after them.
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
  mergeRisk: MergeRisk;
  /** The full SHA the verdict covers: the one the body names, already checked, or the head Factory read. */
  reviewedHead?: string;
  /** Something Factory has to tell the readers, shown above the findings. */
  notice?: string;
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
      notice,
      rest,
    );
  }

  const { line, heading, picture } = GITHUB_VERDICTS[verdict];
  const hidden = [
    line,
    reviewedHead && `Reviewed head: ${reviewedHead}`,
    `Merge risk: ${label} (${level}/5, 5 is safest)`,
  ];
  // Anything else the model wrote on those lines is kept as text.
  const written = header.map(textAfterHeader).filter(Boolean).join('\n').trim();
  const meter = themedImage(
    assetsBaseUrl,
    `merge-risk-${level}`,
    `alt="" width="${MERGE_RISK_METER_SIZE.width}" height="${MERGE_RISK_METER_SIZE.height}"`,
  );
  return blocks(
    attribution,
    // GitHub centers what is inside the div, and the blank lines keep the markdown in it working.
    [...hidden.filter(Boolean).map(text => `<!-- ${text} -->`), '<div align="center">'].join('\n'),
    `### ${heading}`,
    themedImage(assetsBaseUrl, picture, `alt="" width="${REVIEW_PICTURE_WIDTH}"`),
    `${meter}<br>Merge risk **${label}**`,
    reason,
    '</div>',
    notice,
    written,
    rest,
    reviewedHead && `<h6 align="right">Reviewed head <code>${reviewedHead.slice(0, 7)}</code></h6>`,
  );
}
