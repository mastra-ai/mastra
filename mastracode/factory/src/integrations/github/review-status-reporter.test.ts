import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

vi.mock('./acceptance-labels.js', () => ({
  resolveRepository: vi.fn(async () => ({ installationId: 9, slug: 'acme/app' })),
}));

import type { FactoryReviewStatusEvent } from '../../rules/dispatcher.js';
import {
  createGithubReviewStatusReporter,
  DEFAULT_REVIEW_STATUS_GIF_DARK_URL,
  DEFAULT_REVIEW_STATUS_GIF_URL,
  reviewStatusAnimationFromEnv,
} from './review-status-reporter.js';

const BOT = 'factory[bot]';
const HEAD = 'a'.repeat(40);
const REVIEWED = 'b'.repeat(40);
const startedAt = new Date('2026-11-05T10:00:00Z');

function card(metadata: Record<string, unknown>, type = 'pull-request') {
  return {
    id: 'item-1',
    externalSource: { integrationId: 'github', type, externalId: 'github-pr:7' },
    workItem: { metadata: { githubRepositoryId: 42, githubPullRequestNumber: 7 } },
    metadata: { pullRequestHeadSha: HEAD, ...metadata },
  };
}

function setup(item: ReturnType<typeof card> | null) {
  const comments: Array<{ id: string; author: string; body: string; createdAt: string }> = [];
  const versionControl = {
    listComments: vi.fn(async () => ({ comments: [...comments], nextCursor: null })),
    createComment: vi.fn(async ({ body }: { body: string }) => {
      const comment = { id: String(comments.length + 1), url: 'u', author: BOT, body, createdAt: '', updatedAt: '' };
      comments.push(comment);
      return comment;
    }),
    updateComment: vi.fn(async ({ commentId, body }: { commentId: string; body: string }) => {
      const comment = comments.find(entry => entry.id === commentId)!;
      comment.body = body;
      return comment;
    }),
    deleteComment: vi.fn(async () => {}),
  };
  const report = createGithubReviewStatusReporter({
    github: { versionControl: versionControl as never, isFactoryCommentAuthor: login => login === BOT },
    sourceControl: {} as never,
    workItems: { get: async () => item as never },
    reviewerName: 'Shipyard',
    gifUrl: 'https://assets.test/reviewing.gif',
    gifDarkUrl: 'https://assets.test/reviewing-dark.gif',
  });
  return { report, versionControl, comments };
}

function event(phase: FactoryReviewStatusEvent['phase'], extra: Partial<FactoryReviewStatusEvent> = {}) {
  return {
    orgId: 'org-1',
    factoryProjectId: 'project-1',
    workItemId: 'item-1',
    run: 'decision-1',
    requestedAt: new Date('2026-11-05T09:59:00Z'),
    generation: 0,
    attempt: 1,
    phase,
    ...extra,
  } satisfies FactoryReviewStatusEvent;
}

describe('createGithubReviewStatusReporter', () => {
  it('reports measured stats and the verdict this run recorded', async () => {
    const { report, comments } = setup(
      card({ reviewVerdict: 'request changes', reviewedHeadSha: REVIEWED, reviewedAt: '2026-11-05T10:03:00Z' }),
    );
    await report(event('reviewing', { startedAt }));
    expect(comments[0]!.body).toContain('Shipyard is reviewing this pull request');
    expect(comments[0]!.body).toContain('aaaaaaa');
    expect(comments[0]!.body).toContain(
      '<source media="(prefers-color-scheme: dark)" srcset="https://assets.test/reviewing-dark.gif">',
    );
    expect(comments[0]!.body).toContain('<img src="https://assets.test/reviewing.gif"');

    await report(event('completed', { endedAt: new Date('2026-11-05T10:04:05Z') }));
    const body = comments[0]!.body;
    expect(body).toContain('Review complete: changes requested');
    expect(body).toContain(
      `<sub>Reviewed [\`bbbbbbb\`](https://github.com/acme/app/commit/${REVIEWED}) · took 4m 5s</sub>`,
    );
  });

  it('does not claim an older verdict as this run’s', async () => {
    const { report, comments } = setup(
      card({ reviewVerdict: 'approve', reviewedHeadSha: REVIEWED, reviewedAt: '2026-11-04T10:00:00Z' }),
    );
    await report(event('reviewing', { startedAt }));
    await report(event('completed', { endedAt: new Date('2026-11-05T10:01:00Z') }));
    expect(comments[0]!.body).toContain('Review finished');
    expect(comments[0]!.body).not.toContain('approved');
    expect(comments[0]!.body).not.toContain('bbbbbbb');
    expect(comments[0]!.body).toContain(
      '<sub>Started on [`aaaaaaa`](https://github.com/acme/app/commit/' + 'a'.repeat(40) + ') · took 1m 0s</sub>',
    );
    expect(comments[0]!.body).not.toContain('Reviewed');
  });

  it('shows the verdict that covered a queued re-review, which never started a run of its own', async () => {
    const { report, comments } = setup(
      card({ reviewVerdict: 'request changes', reviewedHeadSha: REVIEWED, reviewedAt: '2026-11-05T10:03:00Z' }),
    );
    await report(event('queued'));
    expect(comments[0]!.body).toContain('Review queued');

    const requestedAt = event('queued').requestedAt;
    await report(event('completed', { startedAt: requestedAt, endedAt: new Date('2026-11-05T10:03:00Z') }));
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toContain('Review complete: changes requested');
    expect(comments[0]!.body).toContain(
      `<sub>Reviewed [\`bbbbbbb\`](https://github.com/acme/app/commit/${REVIEWED}) · took 4m 0s</sub>`,
    );
  });

  it("never shows the card's review of another pull request as this one's", async () => {
    const review = (changeRequestNumber: number) => ({
      outcome: 'approve',
      label: 'Approved',
      to: 'review',
      reason: 'Looks right',
      context: 'review',
      sentBack: false,
      at: '2026-11-05T10:03:00Z',
      headSha: REVIEWED,
      changeRequestNumber,
    });
    const { report, comments } = setup(card({ outcomeRecords: { review: review(8) } }));
    await report(event('reviewing', { startedAt }));
    await report(event('completed', { endedAt: new Date('2026-11-05T10:04:00Z') }));
    expect(comments[0]!.body).toContain('Review finished');
    expect(comments[0]!.body).not.toContain('bbbbbbb');

    const own = setup(card({ outcomeRecords: { review: review(7) } }));
    await own.report(event('reviewing', { startedAt }));
    await own.report(event('completed', { endedAt: new Date('2026-11-05T10:04:00Z') }));
    expect(own.comments[0]!.body).toContain('Review complete: approved');
  });

  it('reports on the pull request attached to an issue card', async () => {
    const issue = {
      id: 'item-1',
      externalSource: { integrationId: 'github', type: 'issue', externalId: 'github-issue:3' },
      workItem: {
        metadata: { githubRepositoryId: 42, githubIssueNumber: 3 },
        sources: [
          { integrationId: 'github', sourceType: 'issue', externalId: 'issue:github-issue:3', metadata: {} },
          {
            integrationId: 'github',
            sourceType: 'pull-request',
            externalId: 'pull-request:github-pr:7',
            state: 'open',
            metadata: { githubRepositoryId: 42, githubPullRequestNumber: 7 },
          },
        ],
      },
      metadata: { pullRequestHeadSha: HEAD, openPullRequestNumber: 7 },
    };
    const { report, comments, versionControl } = setup(issue as never);
    await report(event('reviewing', { startedAt }));
    expect(versionControl.createComment).toHaveBeenCalledWith(expect.objectContaining({ pullRequestId: '7' }));
    expect(comments[0]!.body).toContain('Shipyard is reviewing this pull request');
  });

  it('skips cards that are not GitHub pull requests and swallows provider errors', async () => {
    const issue = setup(card({}, 'issue'));
    await issue.report(event('queued'));
    expect(issue.versionControl.listComments).not.toHaveBeenCalled();

    const down = setup(card({}));
    down.versionControl.listComments.mockRejectedValueOnce(new Error('502'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(down.report(event('queued'))).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('reviewStatusAnimationFromEnv', () => {
  it('serves both theme variants from the repository by default', () => {
    expect(reviewStatusAnimationFromEnv({})).toEqual({
      gifUrl: DEFAULT_REVIEW_STATUS_GIF_URL,
      gifDarkUrl: DEFAULT_REVIEW_STATUS_GIF_DARK_URL,
    });
    for (const url of [DEFAULT_REVIEW_STATUS_GIF_URL, DEFAULT_REVIEW_STATUS_GIF_DARK_URL]) {
      const path = url.split('/mastra-ai/mastra/main/mastracode/factory/')[1]!;
      expect(existsSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)))).toBe(true);
    }
  });

  it('never pairs a self-hosted image with a stock variant', () => {
    expect(reviewStatusAnimationFromEnv({ FACTORY_REVIEW_STATUS_GIF_URL: ' https://a.test/l.gif ' })).toEqual({
      gifUrl: 'https://a.test/l.gif',
    });
    expect(
      reviewStatusAnimationFromEnv({
        FACTORY_REVIEW_STATUS_GIF_URL: 'https://a.test/l.gif',
        FACTORY_REVIEW_STATUS_GIF_DARK_URL: 'https://a.test/d.gif',
      }),
    ).toEqual({ gifUrl: 'https://a.test/l.gif', gifDarkUrl: 'https://a.test/d.gif' });
    expect(reviewStatusAnimationFromEnv({ FACTORY_REVIEW_STATUS_GIF_DARK_URL: 'https://a.test/d.gif' })).toEqual({
      gifUrl: DEFAULT_REVIEW_STATUS_GIF_URL,
      gifDarkUrl: DEFAULT_REVIEW_STATUS_GIF_DARK_URL,
    });
  });
});
