/**
 * The Platform GitHub proxy prefixes bodies it writes for a session with
 * `> Opened by @<actor>`, which pushes the skill's verdict off the first line.
 */
export const ACTOR_ATTRIBUTION_LINE = /^>\s*Opened by\s+\S+$/;

const HIDDEN_VERDICT_LINE = /^<!--\s*(verdict:.*?)\s*-->$/i;

function verdictLine(body: string | undefined): string | undefined {
  const lines = body
    ?.split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0);
  return lines?.[0] && ACTOR_ATTRIBUTION_LINE.test(lines[0]) ? lines[1] : lines?.[0];
}

/**
 * Normalizes the first non-empty line of a review body so its `Verdict:` line can be read
 * regardless of the markdown it is wrapped in (`**Verdict:** request changes`, `# Verdict: ...`).
 * A leading proxy attribution line is skipped. Reviews published on GitHub open with it as a hidden
 * line (`<!-- Verdict: approve -->`, see `layOutReview`), which reads the same.
 */
export function normalizedVerdictLine(body: string | undefined): string | undefined {
  const line = verdictLine(body);
  if (!line) return undefined;
  return (HIDDEN_VERDICT_LINE.exec(line)?.[1] ?? line)
    .replaceAll(/[*_`#>\s]+/g, ' ')
    .trim()
    .toLowerCase()
    .replace(/^verdict :/, 'verdict:')
    .replace(/^(verdict: ?(?:request|changes))-/, '$1 ');
}

/** The verdict a body's leading `Verdict:` line names, if it has one. */
export function leadingVerdict(body: string | undefined): 'approve' | 'request-changes' | undefined {
  const match = /^verdict: ?(approved?|request changes|changes requested)\b/.exec(normalizedVerdictLine(body) ?? '');
  if (!match) return undefined;
  return match[1]!.startsWith('approve') ? 'approve' : 'request-changes';
}

/** Whether a line names a verdict `leadingVerdict` reads and says nothing else. */
export function namesOnlyVerdict(line: string): boolean {
  return /^verdict: ?(?:approved?|request changes|changes requested)[ .]*$/.test(normalizedVerdictLine(line) ?? '');
}

/** Whether a body opens the way `layOutReview` publishes one, so it is not a verdict written for this pass. */
export function opensLaidOut(body: string | undefined): boolean {
  return HIDDEN_VERDICT_LINE.test(verdictLine(body) ?? '');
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
  return leadingVerdict(body) ?? (event === 'comment' ? undefined : event);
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
