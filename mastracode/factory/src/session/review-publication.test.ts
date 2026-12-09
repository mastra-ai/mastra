import { describe, expect, it, vi } from 'vitest';
import type { Review, VersionControl } from '../capabilities/version-control.js';
import { MISCONFIGURATION_LINE, publishGithubReviewVerdict } from './review-publication.js';

const head = 'cd1e5903851234567890abcdef1234567890abcd';
const older = 'a'.repeat(40);
const ref = { connection: { type: 'oauth', accessToken: 't' }, sourceId: 'repo-1', pullRequestId: '17' } as any;
const body = (verdict: string) =>
  `## Verdict: ${verdict}\nReviewed head: ${head}\n\nSummary.\n\nNo findings.\n\n<details>\n<summary>Review notes</summary>\n\nTests.\n\n</details>\n\n<sub>[Factory session](https://factory.example/s/1)</sub>`;

function review(overrides: Partial<Review>): Review {
  return {
    id: 'r-old',
    url: 'https://github.com/o/r/pull/17#pullrequestreview-1',
    author: 'factory[bot]',
    body: body('approve'),
    state: 'approved',
    commitId: head,
    submittedAt: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

function fakeVersionControl(options: {
  reviews?: Review[];
  comments?: { id: string; body: string }[];
  createError?: Error;
}) {
  const comment = (id: string, text: string) => ({
    id,
    url: `https://github.com/o/r/pull/17#issuecomment-${id}`,
    author: 'factory[bot]',
    body: text,
    createdAt: '2026-12-09T00:00:00Z',
  });
  return {
    listReviews: vi.fn(async () => ({ reviews: options.reviews ?? [], nextCursor: null })),
    updateReview: vi.fn(async (input: { reviewId: string; body: string }) =>
      review({ id: input.reviewId, body: input.body }),
    ),
    createReview: vi.fn(async (input: { body: string }) => {
      if (options.createError) throw options.createError;
      return review({ id: 'r-new', body: input.body });
    }),
    listComments: vi.fn(async () => ({
      comments: (options.comments ?? []).map(c => comment(c.id, c.body)),
      nextCursor: null,
    })),
    updateComment: vi.fn(async (input: { commentId: string; body: string }) => comment(input.commentId, input.body)),
    createComment: vi.fn(async (input: { body: string }) => comment('c-new', input.body)),
  };
}

const publish = (
  vc: ReturnType<typeof fakeVersionControl>,
  event: 'approve' | 'request-changes',
  author: string | null,
) =>
  publishGithubReviewVerdict({
    versionControl: vc as unknown as VersionControl,
    ref,
    event,
    body: body(event === 'approve' ? 'approve' : 'request changes'),
    headSha: head,
    pullRequestAuthor: author,
  });

describe('publishGithubReviewVerdict', () => {
  it('creates a review when there is no earlier Factory verdict', async () => {
    const vc = fakeVersionControl({});
    await expect(publish(vc, 'approve', 'alice')).resolves.toMatchObject({ id: 'r-new', publication: 'created' });
    expect(vc.createReview).toHaveBeenCalledWith(expect.objectContaining({ commitId: head, event: 'approve' }));
  });

  it('edits the earlier approval on the same head instead of stacking a second one', async () => {
    const vc = fakeVersionControl({ reviews: [review({})] });
    await expect(publish(vc, 'approve', 'alice')).resolves.toMatchObject({ id: 'r-old', publication: 'edited' });
    expect(vc.createReview).not.toHaveBeenCalled();
  });

  it('posts a new approval when the earlier one is pinned to an older commit', async () => {
    const vc = fakeVersionControl({ reviews: [review({ commitId: older })] });
    await expect(publish(vc, 'approve', 'alice')).resolves.toMatchObject({ publication: 'created' });
    expect(vc.updateReview).not.toHaveBeenCalled();
  });

  it('posts a new review when the verdict flips', async () => {
    const vc = fakeVersionControl({ reviews: [review({})] });
    await expect(publish(vc, 'request-changes', 'alice')).resolves.toMatchObject({ publication: 'created' });
    expect(vc.updateReview).not.toHaveBeenCalled();
  });

  it('posts a new request-changes review on a person-authored PR so the author is notified', async () => {
    const vc = fakeVersionControl({ reviews: [review({ state: 'changes-requested', body: body('request changes') })] });
    await expect(publish(vc, 'request-changes', 'alice')).resolves.toMatchObject({ publication: 'created' });
    expect(vc.updateReview).not.toHaveBeenCalled();
  });

  it('edits an earlier request-changes review on a bot-authored PR', async () => {
    const vc = fakeVersionControl({ reviews: [review({ state: 'changes-requested', body: body('request changes') })] });
    await expect(publish(vc, 'request-changes', 'renovate[bot]')).resolves.toMatchObject({ publication: 'edited' });
  });

  it('ignores reviews that are not Factory verdicts', async () => {
    const vc = fakeVersionControl({
      reviews: [review({ body: 'LGTM' }), review({ id: 'r-dismissed', state: 'dismissed' })],
    });
    await expect(publish(vc, 'approve', 'alice')).resolves.toMatchObject({ publication: 'created' });
  });

  it('falls back to a comment with the misconfiguration warning when GitHub refuses a review on its own PR', async () => {
    const vc = fakeVersionControl({ createError: new Error('Can not approve your own pull request') });
    const result = await publish(vc, 'approve', 'factory[bot]');
    expect(result).toMatchObject({ id: 'c-new', publication: 'comment-created', state: 'commented' });
    const posted = vc.createComment.mock.calls[0]![0].body.split('\n');
    expect(posted[0]).toBe('## Verdict: approve');
    expect(posted[1]).toBe(`Reviewed head: ${head}`);
    expect(posted).toContain(MISCONFIGURATION_LINE);
  });

  it('edits the earlier fallback comment instead of posting another', async () => {
    const vc = fakeVersionControl({
      createError: new Error('Can not approve your own pull request'),
      comments: [{ id: 'c-old', body: body('approve') }],
    });
    await expect(publish(vc, 'approve', 'factory[bot]')).resolves.toMatchObject({
      id: 'c-old',
      publication: 'comment-edited',
    });
    expect(vc.createComment).not.toHaveBeenCalled();
  });

  it('rethrows other review failures without posting a comment', async () => {
    const vc = fakeVersionControl({ createError: new Error('Bad credentials') });
    await expect(publish(vc, 'approve', 'alice')).rejects.toThrow('Bad credentials');
    expect(vc.createComment).not.toHaveBeenCalled();
  });
});
