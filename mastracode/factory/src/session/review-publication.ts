import type { PullRequestRef, Review, ReviewState, VersionControl } from '../capabilities/version-control.js';
import { isReviewVerdictBody } from '../review-body-format.js';

export const MISCONFIGURATION_LINE =
  '> ⚠️ **Factory misconfiguration:** the review token is the PR author, so GitHub cannot record this verdict as a review or count it toward branch protection. Configure a separate reviewer token for Factory reviews.';

/** How a verdict reached the pull request. */
export type ReviewPublication = 'created' | 'edited' | 'comment-created' | 'comment-edited';

type VerdictEvent = 'approve' | 'request-changes';

function isFactoryVerdict(body: string | null | undefined): body is string {
  return Boolean(body && isReviewVerdictBody(body) && body.includes('[Factory session]('));
}

async function latestFactoryVerdictReview(versionControl: VersionControl, ref: PullRequestRef) {
  let latest: Review | undefined;
  let cursor: string | undefined;
  do {
    const page = await versionControl.listReviews({ ...ref, ...(cursor ? { cursor } : {}) });
    for (const review of page.reviews) {
      if (review.state === 'dismissed' || review.state === 'pending' || !isFactoryVerdict(review.body)) continue;
      latest = review;
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return latest;
}

async function latestFactoryVerdictComment(versionControl: VersionControl, ref: PullRequestRef) {
  let latest: { id: string } | undefined;
  let cursor: string | undefined;
  do {
    const page = await versionControl.listComments({ ...ref, ...(cursor ? { cursor } : {}) });
    for (const comment of page.comments) if (isFactoryVerdict(comment.body)) latest = comment;
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return latest;
}

/** GitHub refuses approve and request changes from the pull request's own author. */
export function isOwnPullRequestRefusal(error: unknown): boolean {
  return error instanceof Error && /own pull request/i.test(error.message);
}

/** Puts the misconfiguration warning right after the `Reviewed head:` line, keeping the verdict on line 1. */
export function withMisconfigurationLine(body: string): string {
  const lines = body.split('\n');
  const headIndex = lines.findIndex(line => /^Reviewed head:/.test(line.trim()));
  if (headIndex === -1 || lines.some(line => line.trim() === MISCONFIGURATION_LINE)) return body;
  return [...lines.slice(0, headIndex + 1), '', MISCONFIGURATION_LINE, ...lines.slice(headIndex + 1)].join('\n');
}

/**
 * Publishes a Factory review verdict on a GitHub pull request once, replacing the earlier verdict where GitHub allows:
 *
 * - The latest Factory verdict in the same state is edited, except a request-changes verdict on a person's pull
 *   request (an edit sends no notification, so the author would never hear of the pass) and an approval pinned to
 *   an older commit (an edit would leave the approval on that commit). GitHub cannot change a submitted review's
 *   state, so a flipped verdict is a new review.
 * - When GitHub refuses the review because the review identity authored the pull request, the verdict lands as a
 *   comment with a misconfiguration warning, editing the earlier verdict comment when there is one.
 */
export async function publishGithubReviewVerdict(input: {
  versionControl: VersionControl;
  ref: PullRequestRef;
  event: VerdictEvent;
  body: string;
  headSha: string;
  pullRequestAuthor: string | null;
}): Promise<Review & { publication: ReviewPublication }> {
  const { versionControl, ref, event, body, headSha } = input;
  const state: ReviewState = event === 'approve' ? 'approved' : 'changes-requested';
  const personAuthored = !input.pullRequestAuthor?.endsWith('[bot]');

  const latest = await latestFactoryVerdictReview(versionControl, ref);
  const editable =
    latest?.state === state &&
    !(event === 'request-changes' && personAuthored) &&
    (event !== 'approve' || latest.commitId?.toLowerCase() === headSha.toLowerCase());
  if (latest && editable) {
    try {
      const review = await versionControl.updateReview({ ...ref, reviewId: latest.id, body });
      return { ...review, publication: 'edited' };
    } catch {
      // GitHub refused the edit; a new review still records the verdict.
    }
  }

  try {
    const review = await versionControl.createReview({ ...ref, commitId: headSha, event, body });
    return { ...review, publication: 'created' };
  } catch (error) {
    if (!isOwnPullRequestRefusal(error)) throw error;
  }

  const commentBody = withMisconfigurationLine(body);
  const earlier =
    event === 'request-changes' && personAuthored ? undefined : await latestFactoryVerdictComment(versionControl, ref);
  const toReview = (comment: { id: string; url: string; author: string | null; body: string; createdAt: string }) => ({
    id: comment.id,
    url: comment.url,
    author: comment.author,
    body: comment.body,
    state: 'commented' as const,
    commitId: headSha,
    submittedAt: comment.createdAt,
  });
  if (earlier) {
    try {
      const comment = await versionControl.updateComment({
        connection: ref.connection,
        sourceId: ref.sourceId,
        commentId: earlier.id,
        body: commentBody,
        ...(ref.actingUserId ? { actingUserId: ref.actingUserId } : {}),
      });
      return { ...toReview(comment), publication: 'comment-edited' };
    } catch {
      // Fall through to a new comment.
    }
  }
  const comment = await versionControl.createComment({ ...ref, body: commentBody });
  return { ...toReview(comment), publication: 'comment-created' };
}
