import { normalizedVerdictLine } from './review-verdict.js';

const ACTOR_ATTRIBUTION_LINE = /^>\s*Opened by\s+\S+$/;
const VERDICT_LINE = /^## Verdict: (approve|request changes)( \(approval not recorded\))?$/;
const REVIEWED_HEAD_LINE = /^Reviewed head: [0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const MISCONFIGURATION_LINE = /^> ⚠️ \*\*Factory misconfiguration:\*\*/;
const FINDINGS_HEADER = /^\|\s*#\s*\|\s*Severity\s*\|\s*Blocks merge\s*\|\s*Type\s*\|\s*Finding\s*\|\s*Where\s*\|$/;
const TABLE_DIVIDER = /^\|(?:\s*:?-+:?\s*\|)+$/;
const SEVERITIES = ['●○○○ low', '●●○○ medium', '●●●○ high', '●●●● critical'];
const FINDING_TYPES = [
  'Correctness',
  'Security',
  'Tests',
  'Design',
  'Scope',
  'Compatibility',
  'Docs',
  'Merge conflict',
  'Verification',
];
const BARE_ISSUE_REFERENCE = /(?<![\w/&#])#\d+\b/;
const CODE_SPAN = /(`+)[^`]*?\1/g;

/** True when prose (outside code spans, which GitHub never links) names an issue as "#n". */
function hasBareIssueReference(line: string): boolean {
  return BARE_ISSUE_REFERENCE.test(line.replace(CODE_SPAN, ''));
}
const LINKED_LOCATION = /^\[(?:`[^`]+`|[^\]`]+)\]\(https?:\/\/\S+\)$/;
const FOOTER = /^<sub>\[Factory session\]\(\S+\).*<\/sub>$/;
const BARE_REFERENCE_PROBLEM =
  'Name findings by subject and file:line, never by "#n": GitHub turns "#n" into an issue link.';
const FOOTER_PROBLEM = 'End with the session footer "<sub>[Factory session](<sessionUrl>)…</sub>" as the last line.';

/** True when a verdict body is the GitLab approval fallback comment, which only the comment tool may post. */
export function isApprovalFallbackBody(body: string | undefined): boolean {
  return /^## Verdict: approve \(approval not recorded\)$/.test(
    (body ?? '')
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.length > 0 && !ACTOR_ATTRIBUTION_LINE.test(line))[0] ?? '',
  );
}

/** True when a review or comment body opens with a `Verdict:` line, so it is a Factory review verdict. */
export function isReviewVerdictBody(body: string | undefined): boolean {
  return /^verdict\b/.test(normalizedVerdictLine(body) ?? '');
}

function cells(row: string): string[] {
  return row
    .replace(/^\|/, '')
    .replace(/(?<!\\)\|$/, '')
    .split(/(?<!\\)\|/)
    .map(cell => cell.trim());
}

/**
 * Lists how a Factory review verdict departs from the review skills' published body: the verdict and reviewed-head
 * lines, a one-sentence summary, the findings table (or `No findings.`), required changes on request changes, the
 * collapsed review notes, and the session footer. An empty list means the body matches.
 */
export function reviewBodyFormatProblems(body: string): string[] {
  const lines = body
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0);
  if (lines[0] && ACTOR_ATTRIBUTION_LINE.test(lines[0])) lines.shift();

  const problems: string[] = [];
  const verdict = VERDICT_LINE.exec(lines[0] ?? '');
  if (!verdict) {
    problems.push(
      'Line 1 must be exactly "## Verdict: approve" or "## Verdict: request changes" ("## Verdict: approve (approval not recorded)" only for the GitLab approval fallback comment).',
    );
  }
  if (!REVIEWED_HEAD_LINE.test(lines[1] ?? '')) {
    problems.push('Line 2 must be "Reviewed head: <full 40- or 64-character commit SHA>" and nothing else.');
  }
  const requestsChanges = verdict?.[1] === 'request changes';
  // The GitLab approval fallback comment explains a refused approval; it carries no findings of its own.
  if (verdict?.[2] && requestsChanges) {
    problems.push('"(approval not recorded)" applies only to "## Verdict: approve".');
  }
  if (verdict?.[2] && !requestsChanges) {
    if (!FOOTER.test(lines.at(-1) ?? '')) problems.push(FOOTER_PROBLEM);
    if (lines.some(hasBareIssueReference)) problems.push(BARE_REFERENCE_PROBLEM);
    return problems;
  }

  let index = 2;
  if (lines[index] && MISCONFIGURATION_LINE.test(lines[index]!)) index += 1;
  const summary = lines[index];
  if (!summary || summary.startsWith('|') || summary.startsWith('#') || summary.startsWith('<')) {
    problems.push('Add the one-sentence summary after the "Reviewed head:" line.');
  }

  const headerIndex = lines.findIndex(line => FINDINGS_HEADER.test(line));
  if (headerIndex === -1) {
    if (!lines.includes('No findings.')) {
      problems.push(
        'Add the findings table with columns "| # | Severity | Blocks merge | Type | Finding | Where |", or "No findings." when there are none.',
      );
    }
  } else {
    if (!TABLE_DIVIDER.test(lines[headerIndex + 1] ?? '')) {
      problems.push('The findings table header must be followed by its divider row.');
    }
    const rows: string[] = [];
    for (let i = headerIndex + 2; i < lines.length && lines[i]!.startsWith('|'); i += 1) rows.push(lines[i]!);
    if (rows.length === 0)
      problems.push('The findings table has no rows; write "No findings." instead of an empty table.');
    rows.forEach((row, rowIndex) => {
      const rowCells = cells(row);
      const [number, severity, blocks, type, finding, where] = rowCells;
      const label = `Findings row ${rowIndex + 1}`;
      if (rowCells.length !== 6)
        problems.push(`${label}: give exactly six cells (#, Severity, Blocks merge, Type, Finding, Where).`);
      if (!finding) problems.push(`${label}: Finding must say what breaks.`);
      if (!where || (where !== '—' && !LINKED_LOCATION.test(where)))
        problems.push(`${label}: Where must be a linked file:line, or "—" when there is no code location.`);
      if (number !== String(rowIndex + 1)) problems.push(`${label}: number rows 1, 2, 3… in order.`);
      if (!SEVERITIES.includes(severity ?? '')) {
        problems.push(`${label}: Severity must be one of ${SEVERITIES.map(s => `"${s}"`).join(', ')}.`);
      }
      if (blocks !== 'Yes' && blocks !== 'No') problems.push(`${label}: Blocks merge must be "Yes" or "No".`);
      if (!FINDING_TYPES.includes(type ?? ''))
        problems.push(`${label}: Type must be one of ${FINDING_TYPES.join(', ')}.`);
    });
  }

  const requiredIndex = lines.indexOf('### Required changes');
  if (requestsChanges) {
    if (requiredIndex === -1 || !/^1\. /.test(lines[requiredIndex + 1] ?? '')) {
      problems.push('A request-changes verdict needs "### Required changes" followed by a numbered list.');
    }
  } else if (verdict && requiredIndex !== -1) {
    problems.push('An approve verdict has no "### Required changes" section.');
  }

  const detailsOpen = lines.indexOf('<details>');
  const detailsClose = lines.indexOf('</details>');
  if (
    detailsOpen === -1 ||
    lines.lastIndexOf('<details>') !== detailsOpen ||
    lines[detailsOpen + 1] !== '<summary>Review notes</summary>' ||
    detailsClose < detailsOpen ||
    lines.lastIndexOf('</details>') !== detailsClose
  ) {
    problems.push('Put the review notes in one collapsed "<details>" block with "<summary>Review notes</summary>".');
  }

  if (!FOOTER.test(lines.at(-1) ?? '')) {
    problems.push(FOOTER_PROBLEM);
  }

  if (lines.some(hasBareIssueReference)) {
    problems.push(BARE_REFERENCE_PROBLEM);
  }

  return problems;
}

/** The rejection message for a verdict body that departs from the template, or `undefined` when it matches. */
export function reviewBodyFormatError(body: string | undefined): string | undefined {
  if (!body || !isReviewVerdictBody(body)) return undefined;
  const problems = reviewBodyFormatProblems(body);
  if (problems.length === 0) return undefined;
  return `Review verdict does not match the review template; nothing was posted. Fix and resubmit:\n- ${problems.join('\n- ')}`;
}
