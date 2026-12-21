/**
 * The Platform GitHub proxy prefixes bodies it writes for a session with
 * `> Opened by @<actor>`, which pushes the skill's verdict off the first line.
 */
export const ACTOR_ATTRIBUTION_LINE = /^>\s*Opened by\s+\S+$/;

/**
 * Normalizes the first non-empty line of a review body so its `Verdict:` line can be read
 * regardless of the markdown it is wrapped in (`**Verdict:** request changes`, `# Verdict: ...`).
 * A leading proxy attribution line is skipped.
 */
export function normalizedVerdictLine(body: string | undefined): string | undefined {
  const lines = body
    ?.split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0);
  const firstLine = lines?.[0] && ACTOR_ATTRIBUTION_LINE.test(lines[0]) ? lines[1] : lines?.[0];
  if (!firstLine) return undefined;
  return firstLine
    .replaceAll(/[*_`#>\s]+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * The outcomes a review phase ending with `source_control_review_change_request` reports: an
 * approval, changes for Factory's builder (the change request is one Factory opened), or changes
 * for the change request's author (anyone else's), which keeps the card in review.
 */
export const REVIEW_EXIT_OUTCOMES = {
  approve: 'approve',
  requestChanges: 'request-changes',
  authorChanges: 'author-changes',
} as const;

/**
 * The verdict a review publishes: its leading `Verdict:` line, else its event. A comment without
 * a verdict line publishes none.
 */
export function reviewVerdict(
  event: 'approve' | 'request-changes' | 'comment',
  body: string | undefined,
): 'approve' | 'request-changes' | undefined {
  const match = /^verdict: ?(approve|request changes|changes requested)\b/.exec(normalizedVerdictLine(body) ?? '');
  if (match) return match[1] === 'approve' ? 'approve' : 'request-changes';
  return event === 'comment' ? undefined : event;
}

/**
 * Detects the `factory-review` handoff verdict in a comment body.
 *
 * GitHub forbids an app from reviewing a pull request it authored, so on
 * Factory-authored PRs the review skill falls back to posting its verdict as a
 * plain comment. That comment is the only signal the authoring agent gets, so
 * it has to be readable back out. The skill's handoff contract puts the verdict
 * on the first line (`Verdict: request changes`), so only that line is
 * inspected — a verdict quoted later in the findings must not count.
 */
export function requestsChangesVerdict(body: string | undefined): boolean {
  // Tolerate the markdown the skill wraps the line in (`**Verdict: ...**`).
  const normalized = normalizedVerdictLine(body);
  if (!normalized) return false;
  // Match the verdict exactly so negated phrasings ("Verdict: do not request
  // changes") cannot wake the author.
  return /^verdict: ?(request changes|changes requested)$/.test(normalized);
}

const LEADING_VERDICT_LINE = /^[\s*_#>]*verdict\b/i;
const LEADING_REVIEWED_HEAD = /^[\s*_>-]*reviewed head[*_]*:[*_]*\s*`?([0-9a-f]{40}|[0-9a-f]{64})`?\s*$/i;

/**
 * Moves the `Reviewed head:` line out of a GitHub verdict's way: the model writes it as line 2, where Factory reads and
 * checks it before publishing, and the published review ends with it as a small right-aligned note instead. Only that
 * line moves; a body without a leading verdict and a well-formed `Reviewed head:` line is returned as written.
 */
export function withReviewedHeadFooter(body: string): string {
  const lines = body.split('\n');
  const nextLine = (from: number) => {
    for (let i = from; i < lines.length; i++) if (lines[i]!.trim()) return i;
    return -1;
  };
  let verdict = nextLine(0);
  if (verdict !== -1 && ACTOR_ATTRIBUTION_LINE.test(lines[verdict]!.trim())) verdict = nextLine(verdict + 1);
  if (verdict === -1 || !LEADING_VERDICT_LINE.test(lines[verdict]!)) return body;
  const head = nextLine(verdict + 1);
  const sha = head === -1 ? undefined : LEADING_REVIEWED_HEAD.exec(lines[head]!)?.[1];
  if (!sha) return body;
  // Drop the line and the blank line that separated it, so the verdict keeps a single blank line below it.
  lines.splice(head, lines[head + 1]?.trim() === '' && lines[head - 1]?.trim() === '' ? 2 : 1);
  while (lines.length > 0 && !lines.at(-1)!.trim()) lines.pop();
  return [...lines, '', `<p align="right"><sub>Reviewed head: ${sha.toLowerCase()}</sub></p>`].join('\n');
}
