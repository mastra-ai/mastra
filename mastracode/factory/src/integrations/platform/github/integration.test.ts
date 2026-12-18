import { RequestContext } from '@mastra/core/request-context';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBoardRegistry } from '../../../boards/index.js';
import { groupedRepositoryAccess } from '../../../environment/repository-access.js';

import type { SourceControlStorageHandle } from '../../../storage/domains/source-control/base.js';
import type { IntegrationContext } from '../../base.js';
import { defaultGithubRules } from '../../github/default-rules.js';

import { registerGithubRefreshTarget } from '../../github/token-refresh.js';
import { createPlatformStorageForTests, mountApiRoutes } from '../test-utils.js';
import { PlatformGithubIntegration } from './integration.js';
import { PlatformGithubModes } from './mode.js';

const config = {
  baseUrl: 'https://platform.example.com',
  accessToken: 'platform-token',
};

function fakeAuth(tenant: { orgId?: string; userId: string } | undefined = { orgId: 'org-1', userId: 'user-1' }) {
  return {
    enabled: () => true,
    ensureUser: vi.fn(async () => ({ workosId: tenant?.userId ?? 'user-1', organizationId: tenant?.orgId })),
    tenant: () => tenant,
    isOrganizationAdmin: vi.fn(async () => true),
  };
}

const actor = { login: 'ada', avatarUrl: null, htmlUrl: 'https://github.com/ada' };
const issue = {
  number: 12,
  state: 'open' as const,
  title: 'Fix intake',
  body: 'Issue body',
  htmlUrl: 'https://github.com/acme/app/issues/12',
  labels: ['bug'],
  assignees: ['grace'],
  commentCount: 1,
  user: actor,
  createdAt: '2026-07-01T00:00:00Z',
  updatedAt: '2026-07-02T00:00:00Z',
};
const pullRequest = {
  number: 34,
  title: 'Ship intake',
  body: 'Ready to ship',
  state: 'open' as const,
  htmlUrl: 'https://github.com/acme/app/pull/34',
  merged: false,
  mergeable: true,
  draft: false,
  head: { ref: 'feat/intake', sha: 'abc123' },
  base: { ref: 'main', repo: { id: 101, fullName: 'acme/app' } },
  user: actor,
  createdAt: '2026-07-01T00:00:00Z',
  updatedAt: '2026-07-02T00:00:00Z',
};

/** A minted token's expiry: GitHub's installation tokens last an hour. */
function inAnHour(): string {
  return new Date(Date.now() + 60 * 60_000).toISOString();
}

function json(data: unknown, status = 200): Response {
  return new Response(status === 204 ? null : JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

beforeEach(() => {
  vi.stubEnv('MASTRA_INTEGRATIONS_API_URL', config.baseUrl);
  vi.stubEnv('MASTRA_PLATFORM_SECRET_KEY', config.accessToken);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function createIntegration(fetchImpl?: typeof fetch): PlatformGithubIntegration {
  if (fetchImpl) vi.stubGlobal('fetch', fetchImpl);
  return new PlatformGithubIntegration();
}

describe('PlatformGithubIntegration', () => {
  it('updates the oldest Platform-owned triage marker across comment pages and learns the actual writer', async () => {
    const older = {
      id: 10,
      body: '<!-- mastra-factory-triage --> oldest',
      htmlUrl: 'https://github.com/acme/app/issues/7#issuecomment-10',
      user: { login: 'mastra-platform[bot]', avatarUrl: null, htmlUrl: 'https://github.com/apps/mastra-platform' },
      createdAt: '2026-07-01T00:00:00Z',
      updatedAt: '2026-07-01T00:00:00Z',
    };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        json({
          comments: [
            { ...older, id: 20, user: { ...older.user, login: 'person' } },
            { ...older, id: 30 },
            ...Array.from({ length: 28 }, (_, index) => ({
              ...older,
              id: 100 + index,
              body: 'unmarked',
              user: { ...older.user, login: 'person' },
            })),
          ],
        }),
      )
      .mockResolvedValueOnce(json({ comments: [older] }))
      .mockResolvedValueOnce(json({ ...older, user: { ...older.user, login: 'actual-factory-writer[bot]' } }));
    const integration = createIntegration(fetchImpl);

    await expect(
      integration.upsertFactoryTriageComment({
        installationId: 7,
        repository: 'acme/app',
        issueNumber: 7,
        body: '<!-- mastra-factory-triage -->\nFinal',
      }),
    ).resolves.toEqual({ action: 'updated', commentId: '10', url: older.htmlUrl });

    expect(
      fetchImpl.mock.calls.map(
        ([url, init]) => `${init?.method ?? 'GET'} ${new URL(String(url)).pathname}${new URL(String(url)).search}`,
      ),
    ).toEqual([
      'GET /v1/server/github/repos/acme/app/issues/7/comments?page=1&per_page=30',
      'GET /v1/server/github/repos/acme/app/issues/7/comments?page=2&per_page=30',
      'PATCH /v1/server/github/repos/acme/app/issues/comments/10',
    ]);
    expect(JSON.parse(String(fetchImpl.mock.calls[2]![1]?.body))).toEqual({
      body: '<!-- mastra-factory-triage -->\nFinal',
    });
    expect(integration.isFactoryCommentAuthor('actual-factory-writer[bot]')).toBe(true);
  });

  it('creates a triage marker through the Platform proxy when no Factory marker exists', async () => {
    const created = {
      id: 42,
      body: '<!-- mastra-factory-triage --> Pending',
      htmlUrl: 'https://github.com/acme/app/issues/7#issuecomment-42',
      user: { login: 'mastra-platform[bot]', avatarUrl: null, htmlUrl: 'https://github.com/apps/mastra-platform' },
      createdAt: '2026-07-01T00:00:00Z',
      updatedAt: '2026-07-01T00:00:00Z',
    };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json({ comments: [{ ...created, id: 9, user: { ...created.user, login: 'person' } }] }))
      .mockResolvedValueOnce(json(created));
    const integration = createIntegration(fetchImpl);

    await expect(
      integration.upsertFactoryTriageComment({
        installationId: 7,
        repository: 'acme/app',
        issueNumber: 7,
        body: '<!-- mastra-factory-triage -->\nPending',
      }),
    ).resolves.toEqual({ action: 'created', commentId: '42', url: created.htmlUrl });
    expect(
      fetchImpl.mock.calls.map(
        ([url, init]) => `${init?.method ?? 'GET'} ${new URL(String(url)).pathname}${new URL(String(url)).search}`,
      ),
    ).toEqual([
      'GET /v1/server/github/repos/acme/app/issues/7/comments?page=1&per_page=30',
      'POST /v1/server/github/repos/acme/app/issues/7/comments',
    ]);
  });

  it('lists platform-owned installations and repositories as Intake sources', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        json({
          installations: [
            {
              installationId: 7,
              accountLogin: 'acme',
              accountType: 'Organization',
              suspendedAt: null,
              usable: true,
            },
            {
              installationId: 8,
              accountLogin: 'old',
              accountType: 'Organization',
              suspendedAt: '2026-07-01T00:00:00Z',
              usable: false,
            },
          ],
          pendingRequests: [],
        }),
      )
      .mockResolvedValueOnce(
        json({
          repositories: [
            {
              id: 101,
              owner: 'acme',
              name: 'app',
              fullName: 'acme/app',
              private: true,
              defaultBranch: 'main',
              htmlUrl: 'https://github.com/acme/app',
            },
          ],
        }),
      );
    const { sourceControl } = await createPlatformStorageForTests();
    const integration = createIntegration(fetchImpl);
    const storage = sourceControl.forIntegration('github');
    integration.versionControl.initialize({ storage });

    await expect(integration.intake.listSources({ orgId: 'org-1', userId: 'user-1' })).resolves.toEqual([
      {
        id: 'acme/app',
        name: 'acme/app',
        type: 'repository',
        metadata: expect.objectContaining({ installationId: 7, repositoryId: 101, defaultBranch: 'main' }),
      },
    ]);
    expect(fetchImpl).toHaveBeenNthCalledWith(
      1,
      'https://platform.example.com/v1/server/github-app/installations',
      expect.objectContaining({ headers: expect.objectContaining({ authorization: 'Bearer platform-token' }) }),
    );
    expect(fetchImpl).toHaveBeenNthCalledWith(
      2,
      'https://platform.example.com/v1/server/github-app/installations/7/repositories',
      expect.anything(),
    );
    const [storedInstallation] = await storage.installations.list({ orgId: 'org-1' });
    expect(storedInstallation).toMatchObject({ externalId: '7', accountName: 'acme' });
    await expect(
      storage.repositories.list({ orgId: 'org-1', installationId: storedInstallation!.id }),
    ).resolves.toEqual([expect.objectContaining({ externalId: '101', slug: 'acme/app' })]);
  });

  it('normalizes issue and PR resources through the shared capabilities', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async input => {
      const url = String(input);
      if (url.includes('/issues?')) return json({ issues: [issue] });
      if (url.includes('/pulls?')) return json({ pullRequests: [pullRequest] });
      throw new Error(`Unexpected request: ${url}`);
    });
    const integration = createIntegration(fetchImpl);
    const oauthConnection = { type: 'oauth' as const, accessToken: 'unused-provider-token' };
    const installationConnection = { type: 'app-installation' as const, installationId: 7 };

    await expect(
      integration.intake.listIssues({
        connection: oauthConnection,
        sourceIds: ['acme/app'],
        labels: ['bug', 'urgent'],
      }),
    ).resolves.toEqual({
      issues: [
        expect.objectContaining({
          id: '12',
          identifier: '#12',
          source: 'acme/app',
          author: 'ada',
          assignee: 'grace',
          labels: ['bug'],
        }),
      ],
      nextCursor: '2',
    });
    await expect(
      integration.versionControl.listPullRequests({ connection: installationConnection, sourceId: 'acme/app' }),
    ).resolves.toEqual({
      pullRequests: [expect.objectContaining({ id: '34', baseBranch: 'main', headBranch: 'feat/intake' })],
      nextCursor: null,
    });
    expect(String(fetchImpl.mock.calls[0]?.[0])).toContain('label=bug%2Curgent');
  });

  it('continues platform issue pagination after a short filtered page and stops on an empty page', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async input => {
      const url = new URL(String(input));
      return json({ issues: url.searchParams.get('page') === '1' ? [issue] : [] });
    });
    const integration = createIntegration(fetchImpl);
    const connection = { type: 'app-installation' as const, installationId: 7 };

    const firstPage = await integration.intake.listIssues({
      connection,
      sourceIds: ['acme/app'],
      cursor: '1',
    });
    const secondPage = await integration.intake.listIssues({
      connection,
      sourceIds: ['acme/app'],
      cursor: firstPage.nextCursor ?? undefined,
    });

    expect(firstPage).toMatchObject({ issues: [expect.objectContaining({ id: '12' })], nextCursor: '2' });
    expect(secondPage).toEqual({ issues: [], nextCursor: null });
  });

  it('fetches issue details, creates comments, and preserves not-found semantics', async () => {
    const comment = {
      id: 91,
      body: 'Looking now',
      htmlUrl: 'https://github.com/acme/app/issues/12#issuecomment-91',
      user: { login: 'grace', avatarUrl: null, htmlUrl: null },
      createdAt: '2026-07-03T00:00:00Z',
      updatedAt: '2026-07-03T00:00:00Z',
    };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json(issue))
      .mockResolvedValueOnce(json({ comments: [comment] }))
      .mockResolvedValueOnce(json(comment))
      .mockResolvedValueOnce(json({ detail: 'Not found' }, 404))
      .mockResolvedValueOnce(json({ detail: 'Not found' }, 404));
    const integration = createIntegration(fetchImpl);
    const connection = { type: 'app-installation' as const, installationId: 7 };

    await expect(integration.intake.getIssue({ connection, sourceId: 'acme/app', issueId: '12' })).resolves.toEqual(
      expect.objectContaining({
        description: 'Issue body',
        comments: [{ author: 'grace', body: 'Looking now', createdAt: comment.createdAt }],
      }),
    );
    await expect(
      integration.intake.createComment({ connection, sourceId: 'acme/app', issueId: '12', body: 'Done' }),
    ).resolves.toEqual({ id: '91', url: comment.htmlUrl });
    await expect(integration.intake.getIssue({ connection, sourceId: 'acme/app', issueId: '99' })).resolves.toBeNull();
  });

  it('exposes the number, URL, base repository id and head ref through the octokit pulls shim, so provenance can verify the pull request', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(json(pullRequest));
    const integration = createIntegration(fetchImpl);

    await expect(
      integration.getInstallationOctokit(7).pulls.get({ owner: 'acme', repo: 'app', pull_number: 34 }),
    ).resolves.toEqual({
      data: {
        number: 34,
        html_url: 'https://github.com/acme/app/pull/34',
        base: { repo: { id: 101 } },
        head: { ref: 'feat/intake' },
      },
    });
    expect(String(fetchImpl.mock.calls[0]?.[0])).toContain('/repos/acme/app/pulls/34');
  });

  it('updates issue state via PATCH after probing the pulls endpoint', async () => {
    const closedIssue = { ...issue, state: 'closed' as const };
    const fetchImpl = vi
      .fn<typeof fetch>()
      // Pulls probe → 404 (it's an issue, not a PR)
      .mockResolvedValueOnce(json({ detail: 'Not found' }, 404))
      // PATCH issue → returns closed issue
      .mockResolvedValueOnce(json(closedIssue));
    const integration = createIntegration(fetchImpl);

    await expect(
      integration.intake.updateIssue({
        connection: { type: 'app-installation', installationId: 7 },
        sourceId: 'acme/app',
        issueId: '12',
        state: { kind: 'byType', stateType: 'completed' },
      }),
    ).resolves.toMatchObject({ id: '12', state: 'closed' });

    expect(String(fetchImpl.mock.calls[0]?.[0])).toContain('/repos/acme/app/pulls/12');
    expect((fetchImpl.mock.calls[1]?.[1] as RequestInit).method).toBe('PATCH');
    const patchBody = JSON.parse(String((fetchImpl.mock.calls[1]?.[1] as RequestInit).body)) as {
      state: string;
      state_reason: string;
    };
    expect(patchBody).toEqual({ state: 'closed', state_reason: 'completed' });
  });

  it('refuses to update a pull request through updateIssue', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      // Pulls probe → 200 (target IS a PR)
      .mockResolvedValueOnce(json(pullRequest));
    const integration = createIntegration(fetchImpl);

    await expect(
      integration.intake.updateIssue({
        connection: { type: 'app-installation', installationId: 7 },
        sourceId: 'acme/app',
        issueId: '34',
        state: { kind: 'byType', stateType: 'completed' },
      }),
    ).resolves.toBeNull();

    // Only the pulls probe was made — no PATCH.
    expect(fetchImpl.mock.calls).toHaveLength(1);
  });

  it('ignores byName targets on updateIssue (GitHub has no custom states)', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const integration = createIntegration(fetchImpl);

    await expect(
      integration.intake.updateIssue({
        connection: { type: 'app-installation', installationId: 7 },
        sourceId: 'acme/app',
        issueId: '12',
        state: { kind: 'byName', name: 'In Review' },
      }),
    ).resolves.toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('propagates platform rate limits through GitHub capabilities', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ detail: 'Rate limited' }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '9' },
      }),
    );
    const integration = createIntegration(fetchImpl);

    await expect(
      integration.intake.listIssues({
        connection: { type: 'app-installation', installationId: 7 },
        sourceIds: ['acme/app'],
      }),
    ).rejects.toMatchObject({ status: 429, retryAfterMs: 9000 });
  });

  it('maps PR, review, inline-comment, and reviewer writes onto platform routes', async () => {
    const review = {
      id: 55,
      htmlUrl: 'https://github.com/acme/app/pull/34#pullrequestreview-55',
      body: 'Ship it',
      state: 'APPROVED' as const,
      commitId: 'abc123',
      submittedAt: '2026-07-03T00:00:00Z',
      user: actor,
    };
    const reviewComment = {
      id: 77,
      body: 'Nit',
      htmlUrl: 'https://github.com/acme/app/pull/34#discussion_r77',
      path: 'src/a.ts',
      line: 10,
      side: 'RIGHT' as const,
      commitId: 'abc123',
      replyToId: null,
      user: actor,
      createdAt: '2026-07-03T00:00:00Z',
      updatedAt: '2026-07-03T00:00:00Z',
    };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json(pullRequest))
      .mockResolvedValueOnce(json(review))
      .mockResolvedValueOnce(json(reviewComment))
      .mockResolvedValueOnce(json({ users: ['grace'], teams: ['platform'] }));
    const integration = createIntegration(fetchImpl);
    const ref = {
      connection: { type: 'app-installation' as const, installationId: 7 },
      sourceId: 'acme/app',
      pullRequestId: '34',
    };

    await integration.versionControl.createPullRequest({
      connection: ref.connection,
      sourceId: ref.sourceId,
      title: 'Ship intake',
      baseBranch: 'main',
      headBranch: 'feat/intake',
    });
    await integration.versionControl.createReview({ ...ref, event: 'approve', body: 'Ship it' });
    await integration.versionControl.createReviewComment({
      ...ref,
      body: 'Nit',
      commitId: 'abc123',
      path: 'src/a.ts',
      line: 10,
      side: 'right',
    });
    await expect(
      integration.versionControl.requestReviewers({ ...ref, users: ['grace'], teams: ['platform'] }),
    ).resolves.toEqual({
      users: ['grace'],
      teams: ['platform'],
    });

    expect(fetchImpl.mock.calls.map(call => [String(call[0]), (call[1] as RequestInit).method])).toEqual([
      ['https://platform.example.com/v1/server/github/repos/acme/app/pulls', 'POST'],
      ['https://platform.example.com/v1/server/github/repos/acme/app/pulls/34/reviews', 'POST'],
      ['https://platform.example.com/v1/server/github/repos/acme/app/pulls/34/comments', 'POST'],
      ['https://platform.example.com/v1/server/github/repos/acme/app/pulls/34/requested-reviewers', 'POST'],
    ]);
    expect(JSON.parse(String((fetchImpl.mock.calls[1]?.[1] as RequestInit).body))).toMatchObject({ event: 'APPROVE' });
    expect(JSON.parse(String((fetchImpl.mock.calls[2]?.[1] as RequestInit).body))).toMatchObject({ side: 'RIGHT' });
    for (const call of fetchImpl.mock.calls) {
      expect((call[1] as RequestInit).headers).not.toHaveProperty('x-acting-user-id');
    }
  });

  it('authors an OAuth review straight to GitHub as that user, without Connect or an acting user', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
      json(
        {
          id: 55,
          html_url: 'https://github.com/acme/app/pull/34#pullrequestreview-55',
          body: 'LGTM',
          state: 'APPROVED',
          commit_id: 'abc123',
          submitted_at: '2026-07-03T00:00:00Z',
          user: { login: 'separate-reviewer', avatar_url: null, html_url: 'https://github.com/separate-reviewer' },
        },
        201,
      ),
    );
    const integration = createIntegration(fetchImpl);

    await expect(
      integration.versionControl.createReview({
        connection: { type: 'oauth', accessToken: 'ghp_reviewer' },
        sourceId: 'acme/app',
        pullRequestId: '34',
        commitId: 'abc123',
        event: 'approve',
        body: 'LGTM',
      }),
    ).resolves.toEqual({
      id: '55',
      url: 'https://github.com/acme/app/pull/34#pullrequestreview-55',
      author: 'separate-reviewer',
      body: 'LGTM',
      state: 'approved',
      commitId: 'abc123',
      submittedAt: '2026-07-03T00:00:00Z',
    });

    // One call, to GitHub — never the Platform Connect proxy under the App identity.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe('https://api.github.com/repos/acme/app/pulls/34/reviews');
    expect(init?.method).toBe('POST');
    const headers = init?.headers as Record<string, string>;
    expect(headers.authorization).toBe('token ghp_reviewer');
    expect(headers).not.toHaveProperty('x-acting-user-id');
    expect(JSON.parse(String(init?.body))).toMatchObject({
      body: 'LGTM',
      commit_id: 'abc123',
      event: 'APPROVE',
    });
  });

  it('publishes commit checks through the platform check-run route', async () => {
    const head = 'cd1e5903851234567890abcdef1234567890abcd';
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json({ id: 9, htmlUrl: 'https://github.com/acme/app/runs/9' }))
      .mockResolvedValueOnce(json({ id: 10, htmlUrl: 'https://github.com/acme/app/runs/10' }));
    const integration = createIntegration(fetchImpl);
    const base = {
      connection: { type: 'app-installation' as const, installationId: 7 },
      sourceId: 'acme/app',
      headSha: head,
      name: 'Factory Review / tests',
    };

    await expect(
      integration.versionControl.publishCommitCheck!({
        ...base,
        status: 'in-progress',
        title: 'Running',
        summary: 'Plan',
      }),
    ).resolves.toEqual({
      id: '9',
      name: 'Factory Review / tests',
      headSha: head,
      status: 'in-progress',
      url: 'https://github.com/acme/app/runs/9',
    });
    await integration.versionControl.publishCommitCheck!({
      ...base,
      status: 'failure',
      title: 'x'.repeat(300),
      summary: '1 failed',
      details: 'stack',
    });

    expect(String(fetchImpl.mock.calls[0]?.[0])).toBe(
      'https://platform.example.com/v1/server/github/repos/acme/app/check-runs',
    );
    expect(JSON.parse(String((fetchImpl.mock.calls[0]?.[1] as RequestInit).body))).toEqual({
      name: 'Factory Review / tests',
      headSha: head,
      status: 'in_progress',
      output: { title: 'Running', summary: 'Plan' },
    });
    expect(JSON.parse(String((fetchImpl.mock.calls[1]?.[1] as RequestInit).body))).toEqual({
      name: 'Factory Review / tests',
      headSha: head,
      status: 'completed',
      conclusion: 'failure',
      output: { title: 'x'.repeat(255), summary: '1 failed', text: 'stack' },
    });
  });

  it('sends the acting user header on writes when actingUserId is provided', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json(pullRequest))
      .mockResolvedValueOnce(json({ connected: false, githubUsername: null }))
      .mockResolvedValueOnce(
        json({
          id: 91,
          body: 'Done',
          htmlUrl: 'https://github.com/acme/app/issues/12#issuecomment-91',
          user: actor,
          createdAt: '2026-07-03T00:00:00Z',
          updatedAt: '2026-07-03T00:00:00Z',
        }),
      );
    const integration = createIntegration(fetchImpl);
    const connection = { type: 'app-installation' as const, installationId: 7 };

    await integration.versionControl.createPullRequest({
      connection,
      sourceId: 'acme/app',
      title: 'Ship intake',
      baseBranch: 'main',
      headBranch: 'feat/intake',
      actingUserId: 'user-42',
    });
    await integration.intake.createComment({
      connection,
      sourceId: 'acme/app',
      issueId: '12',
      body: 'Done',
      actingUserId: 'user-42',
    });

    expect((fetchImpl.mock.calls[0]?.[1] as RequestInit).headers).toMatchObject({ 'x-acting-user-id': 'user-42' });
    expect((fetchImpl.mock.calls[2]?.[1] as RequestInit).headers).toMatchObject({ 'x-acting-user-id': 'user-42' });
  });

  it('sends the acting user only on the write that names one', async () => {
    const comment = {
      id: 91,
      body: 'Done',
      htmlUrl: 'https://github.com/acme/app/issues/12#issuecomment-91',
      user: actor,
      createdAt: '2026-07-03T00:00:00Z',
      updatedAt: '2026-07-03T00:00:00Z',
    };
    const fetchImpl = vi.fn<typeof fetch>(async () => json(comment));
    const integration = createIntegration(fetchImpl);
    const write = { connection: { type: 'app-installation' as const, installationId: 7 }, sourceId: 'acme/app' };

    await integration.intake.createComment({ ...write, issueId: '12', body: 'Done', actingUserId: 'user-42' });
    await integration.intake.createComment({ ...write, issueId: '12', body: 'Done again' });

    const headers = fetchImpl.mock.calls.map(call => new Headers((call[1] as RequestInit).headers));
    expect(headers).toHaveLength(2);
    expect(headers[0]?.get('x-acting-user-id')).toBe('user-42');
    expect(headers[1]?.has('x-acting-user-id')).toBe(false);
  });

  it("tells a session's source control tools its people's verified GitHub logins", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async input => {
      const url = String(input);
      if (url.includes('/user-connection?userId=user-42')) return json({ connected: true, githubUsername: 'grace' });
      if (url.includes('/user-connection?')) return json({ connected: false, githubUsername: null });
      throw new Error(`Unexpected request: ${url}`);
    });
    const integration = createIntegration(fetchImpl);

    await expect(
      integration.versionControl.getPullRequestAssigneeLogins?.({ orgId: 'org-1', userIds: ['user-42', 'user-7', 'user-42'] }),
    ).resolves.toEqual(['grace']);
  });

  it('assigns a PR to the verified GitHub account of its opener', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/pulls')) return json(pullRequest);
      if (url.includes('/user-connection?')) return json({ connected: true, githubUsername: 'grace' });
      if (url.endsWith('/token')) return json({ token: 'installation-token' });
      if (url.endsWith('/issues/34/assignees')) return json({ assignees: [{ login: 'grace' }] });
      throw new Error(`Unexpected request: ${url} ${init?.method}`);
    });
    const integration = createIntegration(fetchImpl);
    const created = await integration.versionControl.createPullRequest({
      connection: { type: 'app-installation', installationId: 7 },
      sourceId: 'acme/app',
      title: 'Ship intake',
      baseBranch: 'main',
      headBranch: 'feat/intake',
      actingUserId: 'user-42',
    });

    expect(created.assignees).toEqual(['grace']);
    expect(fetchImpl.mock.calls.map(call => String(call[0]))).toEqual([
      'https://platform.example.com/v1/server/github/repos/acme/app/pulls',
      'https://platform.example.com/v1/server/github-app/user-connection?userId=user-42',
      'https://platform.example.com/v1/server/github-app/installations/7/token',
      'https://api.github.com/repos/acme/app/issues/34/assignees',
    ]);
    expect(JSON.parse(String((fetchImpl.mock.calls[2]?.[1] as RequestInit).body))).toEqual({
      repositories: ['app'],
      permissions: {
        contents: 'write',
        issues: 'write',
        pull_requests: 'write',
        checks: 'read',
        actions: 'read',
        statuses: 'read',
      },
    });
    expect(JSON.parse(String((fetchImpl.mock.calls[3]?.[1] as RequestInit).body))).toEqual({ assignees: ['grace'] });
  });

  it.each([true, false])('uses the linked requester separately from credentials (connected=%s)', async connected => {
    const fetchImpl = vi.fn<typeof fetch>(async input => {
      const url = String(input);
      if (url.endsWith('/pulls')) return json(pullRequest);
      if (url.includes('/user-connection?')) {
        expect(url).toContain('userId=slack-requester');
        return json({ connected, githubUsername: connected ? 'grace' : null });
      }
      if (url.endsWith('/token')) return json({ token: 'installation-token' });
      if (url.endsWith('/issues/34/assignees')) return json({ assignees: [{ login: 'existing' }, { login: 'grace' }] });
      throw new Error(`Unexpected request: ${url}`);
    });
    const integration = createIntegration(fetchImpl);
    const created = await integration.versionControl.createPullRequest({
      connection: { type: 'app-installation', installationId: 7 },
      sourceId: 'acme/app',
      title: 'Slack request',
      baseBranch: 'main',
      headBranch: 'feat/intake',
      actingUserId: 'credential-owner',
      assigneeUserId: 'slack-requester',
    });
    expect(created.id).toBe('34');
    expect(new Headers((fetchImpl.mock.calls[0]?.[1] as RequestInit).headers).get('x-acting-user-id')).toBe(
      'credential-owner',
    );
    if (connected) {
      expect(created.assignees).toEqual(['existing', 'grace']);
      expect(JSON.parse(String((fetchImpl.mock.calls[3]?.[1] as RequestInit).body))).toEqual({ assignees: ['grace'] });
    } else {
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    }
  });

  it.each([false, true])('assigns CLI-created PRs to the Slack requester (delegated=%s)', async delegated => {
    const seed = await createPlatformStorageForTests();
    const sourceControl = seed.sourceControl.forIntegration('github');
    const userId = delegated ? 'slack-requester' : 'credential-owner';
    const project = await seed.projects.create({ orgId: 'org-1', userId, input: { name: 'App' } });
    const installation = await sourceControl.installations.upsert({
      orgId: 'org-1',
      connectedByUserId: userId,
      externalId: '7',
    });
    const repository = await sourceControl.repositories.upsert({
      orgId: 'org-1',
      input: {
        installationId: installation.id,
        externalId: '101',
        slug: 'acme/app',
        defaultBranch: 'main',
      },
    });
    const connection = await sourceControl.connections.create({
      orgId: 'org-1',
      factoryProjectId: project.id,
      installationId: installation.id,
      createdByUserId: userId,
    });
    const link = await sourceControl.projectRepositories.link({
      orgId: 'org-1',
      connectionId: connection.id,
      repositoryId: repository.id,
    });
    await sourceControl.sessions.create({
      sessionId: 'session-1',
      projectRepositoryId: link.id,
      factoryProjectId: project.id,
      orgId: 'org-1',
      userId,
      branch: 'feat/intake',
      baseBranch: 'main',
    });
    const assignments: unknown[] = [];
    const lookups: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.includes('/user-connection?')) {
        lookups.push(url);
        return json({ connected: true, githubUsername: 'grace' });
      }
      if (url.endsWith('/token')) return json({ token: 'installation-token' });
      if (url.endsWith('/issues/34/assignees')) {
        assignments.push(JSON.parse(String(init?.body)));
        return json({ assignees: [{ login: 'existing' }, { login: 'grace' }] });
      }
      if (url.endsWith('/pulls/34')) return json(pullRequest);
      throw new Error(`Unexpected request: ${url}`);
    });
    const integration = createIntegration(fetchImpl);
    integration.initialize?.({ storage: seed.integrations.forIntegration('github') });
    integration.versionControl.initialize({ storage: sourceControl });
    const requestContext = new RequestContext();
    requestContext.set('user', { workosId: userId, organizationId: 'org-1' });
    if (!delegated) requestContext.set('mastra__factorySlackSender', { userId: 'slack-requester', orgId: 'org-1' });
    requestContext.set('controller', {
      sessionId: 'session-1',
      threadId: 'thread-1',
      resourceId: project.id,
      session: { id: 'session-1', ownerId: userId, modeId: 'build' },
      getState: () => ({ factoryProjectId: project.id }),
    });
    await integration.postToolObserver({
      toolContext: {
        toolName: 'execute_command',
        input: { command: 'gh pr create --title "Slack request" --body "Done"' },
        output: { exitCode: 0, stdout: pullRequest.htmlUrl },
      },
      requestContext,
    });
    expect(lookups).toEqual([]);
    expect(assignments).toEqual([]);
    expect(await sourceControl.sessionRepositories.listBySession({ sessionId: 'session-1' })).toEqual([
      expect.objectContaining({ changeRequestId: '34', projectRepositoryId: link.id }),
    ]);
  });

  it.each([
    { creator: 'creator', login: 'ada', expected: ['grace', 'ada'] },
    { creator: 'starter', login: 'grace', expected: ['grace'] },
    { creator: 'creator', login: 'GRACE', expected: ['GRACE'] },
    { creator: 'unlinked', login: null, expected: ['grace'] },
  ])(
    'assigns verified participants at creation without replacing assignees: $creator/$login',
    async ({ creator, login, expected }) => {
      const lookups: string[] = [];
      const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input);
        if (url.endsWith('/pulls')) return json(pullRequest);
        if (url.includes('/user-connection?')) {
          const id = new URL(url).searchParams.get('userId')!;
          lookups.push(id);
          return json({
            connected: id === 'starter' || Boolean(login),
            githubUsername: id === 'starter' ? 'grace' : login,
          });
        }
        if (url.endsWith('/token')) return json({ token: 'installation-token' });
        if (url.endsWith('/issues/34/assignees')) {
          expect(JSON.parse(String(init?.body))).toEqual({ assignees: expected });
          return json({ assignees: ['existing', ...expected].map(login => ({ login })) });
        }
        throw new Error('Unexpected request: ' + url);
      });
      const integration = createIntegration(fetchImpl);
      const created = await integration.versionControl.createPullRequest({
        connection: { type: 'app-installation', installationId: 7 },
        sourceId: 'acme/app',
        title: 'Ship it',
        baseBranch: 'main',
        headBranch: 'feat/intake',
        actingUserId: 'credential-owner',
        assigneeUserId: 'starter',
        additionalAssigneeUserIds: [creator, creator],
      });
      expect(lookups).toEqual([...new Set(['starter', creator])]);
      expect(created.assignees).toEqual(['existing', ...expected]);
    },
  );

  it('does not claim an assignment when GitHub silently ignores the requested user', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async input => {
      const url = String(input);
      if (url.endsWith('/pulls')) return json(pullRequest);
      if (url.includes('/user-connection?')) return json({ connected: true, githubUsername: 'grace' });
      if (url.endsWith('/token')) return json({ token: 'installation-token' });
      if (url.endsWith('/issues/34/assignees')) return json({ assignees: [] });
      throw new Error(`Unexpected request: ${url}`);
    });
    const integration = createIntegration(fetchImpl);
    const created = await integration.versionControl.createPullRequest({
      connection: { type: 'app-installation', installationId: 7 },
      sourceId: 'acme/app',
      title: 'Ship intake',
      baseBranch: 'main',
      headBranch: 'feat/intake',
      actingUserId: 'user-42',
    });
    expect(created.assignees).toEqual([]);
  });

  it('keeps a created PR when assignment fails', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async input => {
      const url = String(input);
      if (url.endsWith('/pulls')) return json(pullRequest);
      if (url.includes('/user-connection?')) return json({ connected: true, githubUsername: 'grace' });
      if (url.endsWith('/token')) return json({ token: 'installation-token' });
      if (url.endsWith('/issues/34/assignees')) return json({ message: 'Forbidden' }, 403);
      throw new Error(`Unexpected request: ${url}`);
    });
    const integration = createIntegration(fetchImpl);
    await expect(
      integration.versionControl.createPullRequest({
        connection: { type: 'app-installation', installationId: 7 },
        sourceId: 'acme/app',
        title: 'Ship intake',
        baseBranch: 'main',
        headBranch: 'feat/intake',
        actingUserId: 'user-42',
      }),
    ).resolves.toMatchObject({ id: '34', url: pullRequest.htmlUrl });
  });

  it('maps every version-control operation to its platform endpoint', async () => {
    const comment = {
      id: 91,
      body: 'Looks good',
      htmlUrl: 'https://github.com/acme/app/issues/34#issuecomment-91',
      user: actor,
      createdAt: '2026-07-03T00:00:00Z',
      updatedAt: '2026-07-03T00:00:00Z',
    };
    const review = {
      id: 55,
      htmlUrl: 'https://github.com/acme/app/pull/34#pullrequestreview-55',
      body: 'Ship it',
      state: 'APPROVED' as const,
      commitId: 'abc123',
      submittedAt: '2026-07-03T00:00:00Z',
      user: actor,
    };
    const reviewComment = {
      ...comment,
      id: 77,
      htmlUrl: 'https://github.com/acme/app/pull/34#discussion_r77',
      path: 'src/a.ts',
      line: 10,
      side: 'RIGHT' as const,
      commitId: 'abc123',
      replyToId: null,
    };
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const pathname = new URL(url).pathname;
      const method = init?.method;
      if (method === 'DELETE' || pathname.endsWith('/thread')) return json(undefined, 204);
      if (pathname.endsWith('/merge')) return json({ merged: true, message: 'merged', sha: 'def456' });
      if (url.includes('/requested-reviewers')) return json({ users: ['grace'], teams: ['platform'] });
      if (url.includes('/pulls/comments/')) return json(reviewComment);
      if (url.includes('/issues/comments/')) return json(comment);
      if (url.includes('/reviews/')) return json(review);
      if (url.includes('/reviews')) return method === 'GET' ? json({ reviews: [review] }) : json(review);
      if (url.includes('/pulls/34/comments')) {
        return method === 'GET' ? json({ comments: [reviewComment] }) : json(reviewComment);
      }
      if (url.includes('/issues/34/comments')) return method === 'GET' ? json({ comments: [comment] }) : json(comment);
      if (pathname.endsWith('/pulls')) {
        return method === 'GET' ? json({ pullRequests: [pullRequest] }) : json(pullRequest);
      }
      return json(pullRequest);
    });
    const integration = createIntegration(fetchImpl);
    const connection = { type: 'app-installation' as const, installationId: 7 };
    const sourceId = 'acme/app';
    const ref = { connection, sourceId, pullRequestId: '34' };

    await integration.versionControl.listPullRequests({ connection, sourceId });
    await integration.versionControl.getPullRequest(ref);
    await integration.versionControl.createPullRequest({
      connection,
      sourceId,
      title: 'Ship intake',
      baseBranch: 'main',
      headBranch: 'feat/intake',
    });
    await integration.versionControl.updatePullRequest({ ...ref, title: 'Ship all intake' });
    await integration.versionControl.closePullRequest(ref);
    await integration.versionControl.mergePullRequest({ ...ref, method: 'squash' });
    await integration.versionControl.listComments(ref);
    await integration.versionControl.createComment({ ...ref, body: 'Looks good' });
    await integration.versionControl.updateComment({ connection, sourceId, commentId: '91', body: 'Updated' });
    await integration.versionControl.deleteComment({ connection, sourceId, commentId: '91' });
    await integration.versionControl.listReviews(ref);
    await integration.versionControl.getReview({ ...ref, reviewId: '55' });
    await integration.versionControl.createReview({ ...ref, event: 'approve', body: 'Ship it' });
    await integration.versionControl.updateReview({ ...ref, reviewId: '55', body: 'Updated' });
    await integration.versionControl.submitReview({ ...ref, reviewId: '55', event: 'approve', body: 'Ship it' });
    await integration.versionControl.dismissReview({ ...ref, reviewId: '55', message: 'Outdated' });
    await integration.versionControl.deletePendingReview({ ...ref, reviewId: '55' });
    await integration.versionControl.listReviewComments(ref);
    await integration.versionControl.createReviewComment({
      ...ref,
      body: 'Nit',
      commitId: 'abc123',
      path: 'src/a.ts',
      line: 10,
      side: 'right',
    });
    await integration.versionControl.updateReviewComment({
      connection,
      sourceId,
      commentId: '77',
      body: 'Updated nit',
    });
    await integration.versionControl.deleteReviewComment({ connection, sourceId, commentId: '77' });
    await integration.versionControl.resolveReviewThread!({ connection, sourceId, commentId: '77', resolved: true });
    await integration.versionControl.listRequestedReviewers(ref);
    await integration.versionControl.requestReviewers({ ...ref, users: ['grace'] });
    await integration.versionControl.removeRequestedReviewers({ ...ref, teams: ['platform'] });

    expect(
      fetchImpl.mock.calls.map(call => `${(call[1] as RequestInit).method} ${new URL(String(call[0])).pathname}`),
    ).toEqual([
      'GET /v1/server/github/repos/acme/app/pulls',
      'GET /v1/server/github/repos/acme/app/pulls/34',
      'POST /v1/server/github/repos/acme/app/pulls',
      'PATCH /v1/server/github/repos/acme/app/pulls/34',
      'PATCH /v1/server/github/repos/acme/app/pulls/34',
      'PUT /v1/server/github/repos/acme/app/pulls/34/merge',
      'GET /v1/server/github/repos/acme/app/issues/34/comments',
      'POST /v1/server/github/repos/acme/app/issues/34/comments',
      'PATCH /v1/server/github/repos/acme/app/issues/comments/91',
      'DELETE /v1/server/github/repos/acme/app/issues/comments/91',
      'GET /v1/server/github/repos/acme/app/pulls/34/reviews',
      'GET /v1/server/github/repos/acme/app/pulls/34/reviews/55',
      'POST /v1/server/github/repos/acme/app/pulls/34/reviews',
      'PUT /v1/server/github/repos/acme/app/pulls/34/reviews/55',
      'POST /v1/server/github/repos/acme/app/pulls/34/reviews/55/events',
      'PUT /v1/server/github/repos/acme/app/pulls/34/reviews/55/dismissals',
      'DELETE /v1/server/github/repos/acme/app/pulls/34/reviews/55',
      'GET /v1/server/github/repos/acme/app/pulls/34/comments',
      'POST /v1/server/github/repos/acme/app/pulls/34/comments',
      'PATCH /v1/server/github/repos/acme/app/pulls/comments/77',
      'DELETE /v1/server/github/repos/acme/app/pulls/comments/77',
      'PUT /v1/server/github/repos/acme/app/pulls/comments/77/thread',
      'GET /v1/server/github/repos/acme/app/pulls/34/requested-reviewers',
      'POST /v1/server/github/repos/acme/app/pulls/34/requested-reviewers',
      'DELETE /v1/server/github/repos/acme/app/pulls/34/requested-reviewers',
    ]);
    const threadCall = fetchImpl.mock.calls.find(call => String(call[0]).endsWith('/pulls/comments/77/thread'));
    expect(JSON.parse(String((threadCall?.[1] as RequestInit).body))).toEqual({ resolved: true });
  });

  it('mints a repository-scoped platform token for git access', async () => {
    const { sourceControl } = await createPlatformStorageForTests();
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(json({ token: 'ghs_scoped', expiresAt: inAnHour() }));
    const integration = createIntegration(fetchImpl);
    integration.versionControl.initialize({ storage: sourceControl.forIntegration('github') });
    const installation = await integration.versionControl.registerInstallation({
      orgId: 'org-1',
      userId: 'user-1',
      installation: { externalId: '7', accountName: 'acme', accountType: 'Organization' },
    });
    const [repository] = await integration.versionControl.registerRepositories({
      orgId: 'org-1',
      installationId: installation.id,
      repositories: [{ externalId: '101', slug: 'acme/app', defaultBranch: 'main' }],
    });

    await expect(
      integration.versionControl.getRepositoryAccess({ orgId: 'org-1', repositoryId: repository!.id }),
    ).resolves.toEqual({
      cloneUrl: 'https://github.com/acme/app.git',
      authorization: { scheme: 'bearer', token: 'ghs_scoped' },
    });
    expect(JSON.parse(String((fetchImpl.mock.calls[0]?.[1] as RequestInit).body))).toEqual({
      repositories: ['app'],
      permissions: {
        contents: 'write',
        issues: 'write',
        pull_requests: 'write',
        checks: 'read',
        actions: 'read',
        statuses: 'read',
      },
    });
  });

  describe('getRepositoriesAccess', () => {
    async function seed(fetchImpl: ReturnType<typeof vi.fn<typeof fetch>>) {
      const { sourceControl } = await createPlatformStorageForTests();
      const integration = createIntegration(fetchImpl);
      integration.versionControl.initialize({ storage: sourceControl.forIntegration('github') });
      const register = async (externalId: string, accountName: string) =>
        integration.versionControl.registerInstallation({
          orgId: 'org-1',
          userId: 'user-1',
          installation: { externalId, accountName, accountType: 'Organization' },
        });
      const acme = await register('7', 'acme');
      const repositories = await integration.versionControl.registerRepositories({
        orgId: 'org-1',
        installationId: acme.id,
        repositories: [
          { externalId: '101', slug: 'acme/app', defaultBranch: 'main' },
          { externalId: '102', slug: 'acme/docs', defaultBranch: 'main' },
        ],
      });
      return { integration, acme, repositories, register };
    }

    it('mints one token naming every repository of a single installation', async () => {
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValue(json({ token: 'ghs_environment', expiresAt: inAnHour() }));
      const { integration, repositories } = await seed(fetchImpl);

      const access = await integration.versionControl.getRepositoriesAccess!({
        orgId: 'org-1',
        repositoryIds: repositories.map(repository => repository.id),
      });
      expect(access).toMatchObject({
        cloneUrl: 'https://github.com/acme/app.git',
        authorization: { scheme: 'bearer', token: 'ghs_environment' },
      });
      expect(String((fetchImpl.mock.calls[0] as unknown[])[0])).toContain('/github-app/installations/7/token');
      expect(JSON.parse(String((fetchImpl.mock.calls[0]?.[1] as RequestInit).body))).toEqual({
        repositories: ['app', 'docs'],
        permissions: {
          contents: 'write',
          issues: 'write',
          pull_requests: 'write',
          checks: 'read',
          actions: 'read',
          statuses: 'read',
        },
      });

      // The grant is reused for the same set, in any order.
      const again = await integration.versionControl.getRepositoriesAccess!({
        orgId: 'org-1',
        repositoryIds: [...repositories.map(repository => repository.id)].reverse(),
      });
      expect(again).toBe(access);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it("returns each repository's access under the group token without widening its own token", async () => {
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(json({ token: 'ghs_environment', expiresAt: inAnHour() }))
        .mockResolvedValueOnce(json({ token: 'ghs_docs_only', expiresAt: inAnHour() }));
      const { integration, repositories } = await seed(fetchImpl);
      const [app, docs] = repositories;

      const group = await integration.versionControl.getRepositoriesAccess!({
        orgId: 'org-1',
        repositoryIds: [app!.id, docs!.id],
      });
      expect(group?.repositories?.[docs!.id]).toEqual({
        cloneUrl: 'https://github.com/acme/docs.git',
        authorization: { scheme: 'bearer', token: 'ghs_environment' },
      });

      // A caller asking for one repository still gets a token for that repository only.
      const own = await integration.versionControl.getRepositoryAccess({ orgId: 'org-1', repositoryId: docs!.id });
      expect(own.authorization?.token).toBe('ghs_docs_only');
      expect(JSON.parse(String((fetchImpl.mock.calls[1]?.[1] as RequestInit).body)).repositories).toEqual(['docs']);
    });

    it('declines a set spanning two installations without minting', async () => {
      const fetchImpl = vi.fn<typeof fetch>();
      const { integration, repositories, register } = await seed(fetchImpl);
      const other = await register('8', 'globex');
      const [elsewhere] = await integration.versionControl.registerRepositories({
        orgId: 'org-1',
        installationId: other.id,
        repositories: [{ externalId: '201', slug: 'globex/site', defaultBranch: 'main' }],
      });

      await expect(
        integration.versionControl.getRepositoriesAccess!({
          orgId: 'org-1',
          repositoryIds: [repositories[0]!.id, elsewhere!.id],
        }),
      ).resolves.toBeUndefined();
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('declines more than ten repositories without minting', async () => {
      const fetchImpl = vi.fn<typeof fetch>();
      const { integration, acme } = await seed(fetchImpl);
      const many = await integration.versionControl.registerRepositories({
        orgId: 'org-1',
        installationId: acme.id,
        repositories: Array.from({ length: 11 }, (_, index) => ({
          externalId: String(300 + index),
          slug: `acme/repo-${index}`,
          defaultBranch: 'main',
        })),
      });

      await expect(
        integration.versionControl.getRepositoriesAccess!({
          orgId: 'org-1',
          repositoryIds: many.map(repository => repository.id),
        }),
      ).resolves.toBeUndefined();
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('serves an eleven-repository environment from two tokens', async () => {
      let minted = 0;
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockImplementation(async () => json({ token: `ghs_${++minted}`, expiresAt: inAnHour() }));
      const { integration, acme } = await seed(fetchImpl);
      const many = await integration.versionControl.registerRepositories({
        orgId: 'org-1',
        installationId: acme.id,
        repositories: Array.from({ length: 11 }, (_, index) => ({
          externalId: String(300 + index),
          slug: `acme/repo-${index}`,
          defaultBranch: 'main',
        })),
      });
      const access = groupedRepositoryAccess(
        integration.versionControl,
        'org-1',
        many.map(repository => repository.id),
      );

      const results = await Promise.all(many.map(repository => access(repository.id)));

      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(results.map(result => result.cloneUrl)).toEqual(many.map(r => `https://github.com/${r.slug}.git`));
      expect(new Set(results.slice(0, 10).map(result => result.authorization?.token)).size).toBe(1);
    });
  });

  it('requests all write permissions when minting an installation token', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        json({
          repositories: [
            {
              id: 101,
              owner: 'acme',
              name: 'app',
              fullName: 'acme/app',
              private: true,
              defaultBranch: 'main',
            },
          ],
        }),
      )
      .mockResolvedValueOnce(json({ token: 'ghs_installation', expiresAt: inAnHour() }));
    const integration = createIntegration(fetchImpl);

    await expect(integration.mintInstallationToken(7)).resolves.toBe('ghs_installation');
    expect(JSON.parse(String((fetchImpl.mock.calls[1]?.[1] as RequestInit).body))).toEqual({
      repositories: ['app'],
      permissions: {
        contents: 'write',
        issues: 'write',
        pull_requests: 'write',
        checks: 'read',
        actions: 'read',
        statuses: 'read',
      },
    });
  });

  it('reuses installation repository listings within the cache TTL', async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () =>
        json({
          repositories: [
            { id: 101, owner: 'acme', name: 'app', fullName: 'acme/app', private: true, defaultBranch: 'main' },
          ],
        }),
      );
      const integration = createIntegration(fetchImpl);

      const first = await integration.listInstallationRepos(7);
      const second = await integration.listInstallationRepos(7);
      expect(second).toBe(first);
      expect(fetchImpl).toHaveBeenCalledTimes(1);

      // A different installation is a different cache entry.
      await integration.listInstallationRepos(8);
      expect(fetchImpl).toHaveBeenCalledTimes(2);

      // Expired entries are refetched.
      vi.advanceTimersByTime(31_000);
      await integration.listInstallationRepos(7);
      expect(fetchImpl).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('looks up one installation repository from the cached listing', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () =>
      json({
        repositories: [
          { id: 101, owner: 'acme', name: 'app', fullName: 'acme/app', private: true, defaultBranch: 'main' },
        ],
      }),
    );
    const integration = createIntegration(fetchImpl);
    await integration.listInstallationRepos(7);

    await expect(integration.getInstallationRepo(7, 'acme/app')).resolves.toMatchObject({ id: 101 });
    await expect(integration.getInstallationRepo(7, 'acme/other')).resolves.toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('searches the installation by name for a repository when no listing is cached', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () =>
      json({
        repositories: [
          { id: 102, owner: 'acme', name: 'app-two', fullName: 'acme/app-two', private: true, defaultBranch: 'main' },
          { id: 101, owner: 'acme', name: 'app', fullName: 'acme/app', private: true, defaultBranch: 'main' },
        ],
      }),
    );
    const integration = createIntegration(fetchImpl);

    await expect(integration.getInstallationRepo(7, 'acme/app')).resolves.toMatchObject({ id: 101 });
    const url = new URL(String(fetchImpl.mock.calls[0]![0]));
    expect(url.pathname).toMatch(/\/github-app\/installations\/7\/repositories$/);
    expect(url.searchParams.get('q')).toBe('app');
    expect(url.searchParams.get('limit')).toBe('100');
  });

  it('falls back to the full listing when the name search window misses the repository', async () => {
    const window = Array.from({ length: 100 }, (_, i) => ({
      id: i + 1,
      owner: `fork-${i}`,
      name: 'app',
      fullName: `fork-${i}/app`,
      private: false,
      defaultBranch: 'main',
    }));
    const wanted = { id: 500, owner: 'acme', name: 'app', fullName: 'acme/app', private: true, defaultBranch: 'main' };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(async input =>
        json({ repositories: new URL(String(input)).searchParams.has('q') ? window : [...window, wanted] }),
      );
    const integration = createIntegration(fetchImpl);

    await expect(integration.getInstallationRepo(7, 'acme/app')).resolves.toMatchObject({ id: 500 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(new URL(String(fetchImpl.mock.calls[1]![0])).searchParams.has('q')).toBe(false);
  });

  it('asks the Platform for a narrowed listing without caching it as the full grant', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () =>
      json({
        repositories: [
          {
            id: 101,
            owner: 'acme',
            name: 'app',
            fullName: 'acme/app',
            private: true,
            defaultBranch: 'main',
            pushedAt: '2026-11-13T00:00:00Z',
          },
        ],
      }),
    );
    const integration = createIntegration(fetchImpl);

    const recent = await integration.listInstallationRepos(7, { limit: 8 });

    expect(recent).toEqual([
      expect.objectContaining({ fullName: 'acme/app', installationId: 7, pushedAt: '2026-11-13T00:00:00Z' }),
    ]);
    expect(new URL(String(fetchImpl.mock.calls[0]![0])).searchParams.get('limit')).toBe('8');
    await integration.listInstallationRepos(7);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('drops the cached full listing when a narrowed refresh reads a newly granted repository', async () => {
    const repository = (id: number, name: string) => ({
      id,
      owner: 'acme',
      name,
      fullName: `acme/${name}`,
      private: true,
      defaultBranch: 'main',
    });
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async () => json({ repositories: [repository(101, 'app')] }))
      .mockImplementation(async () => json({ repositories: [repository(101, 'app'), repository(102, 'granted')] }));
    const integration = createIntegration(fetchImpl);

    await integration.listInstallationRepos(7);
    await integration.listInstallationRepos(7, { fresh: true, limit: 8 });

    await expect(integration.getInstallationRepo(7, 'acme/granted')).resolves.toEqual(
      expect.objectContaining({ fullName: 'acme/granted', installationId: 7 }),
    );
  });

  it('evicts the oldest installation listing once the cache bound is reached', async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => json({ repositories: [] }));
      const integration = createIntegration(fetchImpl);

      // Fill the cache past its 1000-entry bound; installation 1 is oldest.
      for (let installationId = 1; installationId <= 1001; installationId++) {
        await integration.listInstallationRepos(installationId);
      }
      expect(fetchImpl).toHaveBeenCalledTimes(1001);

      // Installation 1 was evicted (refetches); a recent entry is still cached.
      await integration.listInstallationRepos(1);
      expect(fetchImpl).toHaveBeenCalledTimes(1002);
      await integration.listInstallationRepos(1001);
      expect(fetchImpl).toHaveBeenCalledTimes(1002);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reuses repository access grants within the cache TTL', async () => {
    vi.useFakeTimers();
    try {
      const { sourceControl } = await createPlatformStorageForTests();
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockImplementation(async () => json({ token: 'ghs_scoped', expiresAt: inAnHour() }));
      const integration = createIntegration(fetchImpl);
      integration.versionControl.initialize({ storage: sourceControl.forIntegration('github') });
      const installation = await integration.versionControl.registerInstallation({
        orgId: 'org-1',
        userId: 'user-1',
        installation: { externalId: '7', accountName: 'acme', accountType: 'Organization' },
      });
      const [repository] = await integration.versionControl.registerRepositories({
        orgId: 'org-1',
        installationId: installation.id,
        repositories: [{ externalId: '101', slug: 'acme/app', defaultBranch: 'main' }],
      });

      const input = { orgId: 'org-1', repositoryId: repository!.id };
      const first = await integration.versionControl.getRepositoryAccess(input);
      const second = await integration.versionControl.getRepositoryAccess(input);
      expect(second).toBe(first);
      expect(fetchImpl).toHaveBeenCalledTimes(1);

      // Expired grants re-mint through the platform.
      vi.advanceTimersByTime(20 * 60_000 + 1_000);
      await integration.versionControl.getRepositoryAccess(input);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('never hands a set the grant of one of its repositories, nor the other way round', async () => {
    const { sourceControl } = await createPlatformStorageForTests();
    let minted = 0;
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => json({ token: `ghs_${++minted}`, expiresAt: inAnHour() }));
    const integration = createIntegration(fetchImpl);
    integration.versionControl.initialize({ storage: sourceControl.forIntegration('github') });
    const installation = await integration.versionControl.registerInstallation({
      orgId: 'org-1',
      userId: 'user-1',
      installation: { externalId: '7', accountName: 'acme', accountType: 'Organization' },
    });
    const [repository] = await integration.versionControl.registerRepositories({
      orgId: 'org-1',
      installationId: installation.id,
      repositories: [{ externalId: '101', slug: 'acme/app', defaultBranch: 'main' }],
    });

    // Asked at once, so a shared mint would hand one kind's answer to the other.
    const [one, set] = await Promise.all([
      integration.versionControl.getRepositoryAccess({ orgId: 'org-1', repositoryId: repository!.id }),
      integration.versionControl.getRepositoriesAccess!({ orgId: 'org-1', repositoryIds: [repository!.id] }),
    ]);
    expect(one).not.toHaveProperty('repositories');
    expect(set).toMatchObject({ repositories: { [repository!.id]: { cloneUrl: 'https://github.com/acme/app.git' } } });

    // And from the cache.
    const again = await integration.versionControl.getRepositoriesAccess!({
      orgId: 'org-1',
      repositoryIds: [repository!.id],
    });
    expect(again).toBe(set);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("mints for a repository's new installation once it moved, though its old grant is still cached", async () => {
    const { sourceControl } = await createPlatformStorageForTests();
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async input => {
      const installationId = /installations\/(\d+)\/token/.exec(String(input))?.[1];
      return json({ token: `ghs_${installationId}`, expiresAt: inAnHour() });
    });
    const integration = createIntegration(fetchImpl);
    const storage = sourceControl.forIntegration('github');
    integration.versionControl.initialize({ storage });
    const old = await integration.versionControl.registerInstallation({
      orgId: 'org-1',
      userId: 'user-1',
      installation: { externalId: '7', accountName: 'acme', accountType: 'Organization' },
    });
    const replacement = await integration.versionControl.registerInstallation({
      orgId: 'org-1',
      userId: 'user-1',
      installation: { externalId: '8', accountName: 'acme', accountType: 'Organization' },
    });
    const [repository] = await integration.versionControl.registerRepositories({
      orgId: 'org-1',
      installationId: old.id,
      repositories: [{ externalId: '101', slug: 'acme/app', defaultBranch: 'main' }],
    });
    const input = { orgId: 'org-1', repositoryId: repository!.id };
    const sets = { orgId: 'org-1', repositoryIds: [repository!.id] };

    expect((await integration.versionControl.getRepositoryAccess(input)).authorization).toMatchObject({
      token: 'ghs_7',
    });
    expect((await integration.versionControl.getRepositoriesAccess!(sets))?.authorization).toMatchObject({
      token: 'ghs_7',
    });
    await storage.repositories.migrateInstallation({
      orgId: 'org-1',
      id: repository!.id,
      newInstallationId: replacement.id,
    });

    expect((await integration.versionControl.getRepositoryAccess(input)).authorization).toMatchObject({
      token: 'ghs_8',
    });
    expect((await integration.versionControl.getRepositoriesAccess!(sets))?.authorization).toMatchObject({
      token: 'ghs_8',
    });
  });

  it('stops reusing a grant before its token has too little life left for a sandbox', async () => {
    vi.useFakeTimers();
    try {
      const { sourceControl } = await createPlatformStorageForTests();
      // The platform hands out a token it minted a while ago: it expires in 40 minutes.
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockImplementation(async () =>
          json({ token: 'ghs_scoped', expiresAt: new Date(Date.now() + 40 * 60_000).toISOString() }),
        );
      const integration = createIntegration(fetchImpl);
      integration.versionControl.initialize({ storage: sourceControl.forIntegration('github') });
      const installation = await integration.versionControl.registerInstallation({
        orgId: 'org-1',
        userId: 'user-1',
        installation: { externalId: '7', accountName: 'acme', accountType: 'Organization' },
      });
      const [repository] = await integration.versionControl.registerRepositories({
        orgId: 'org-1',
        installationId: installation.id,
        repositories: [{ externalId: '101', slug: 'acme/app', defaultBranch: 'main' }],
      });
      const input = { orgId: 'org-1', repositoryId: repository!.id };

      await integration.versionControl.getRepositoryAccess(input);
      vi.advanceTimersByTime(4 * 60_000);
      await integration.versionControl.getRepositoryAccess(input);
      expect(fetchImpl).toHaveBeenCalledTimes(1);

      // Five minutes on, a sandbox given it would see it expire before its 30-minute refresh.
      vi.advanceTimersByTime(60_000 + 1_000);
      await integration.versionControl.getRepositoryAccess(input);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('mints one repository token for concurrent requests instead of one per caller', async () => {
    const { sourceControl } = await createPlatformStorageForTests();
    const mints: Array<(response: Response) => void> = [];
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(
      () =>
        new Promise<Response>(resolve => {
          mints.push(resolve);
        }),
    );
    const integration = createIntegration(fetchImpl);
    integration.versionControl.initialize({ storage: sourceControl.forIntegration('github') });
    const installation = await integration.versionControl.registerInstallation({
      orgId: 'org-1',
      userId: 'user-1',
      installation: { externalId: '7', accountName: 'acme', accountType: 'Organization' },
    });
    const [repository] = await integration.versionControl.registerRepositories({
      orgId: 'org-1',
      installationId: installation.id,
      repositories: [{ externalId: '101', slug: 'acme/app', defaultBranch: 'main' }],
    });

    const input = { orgId: 'org-1', repositoryId: repository!.id };
    const pending = Array.from({ length: 5 }, () => integration.versionControl.getRepositoryAccess(input));
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalled());
    await new Promise(resolve => setTimeout(resolve, 20));
    for (const mint of mints) mint(json({ token: 'ghs_scoped', expiresAt: inAnHour() }));
    const grants = await Promise.all(pending);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(new Set(grants).size).toBe(1);
  });

  it('lets the next request mint again after a concurrent mint fails', async () => {
    const { sourceControl } = await createPlatformStorageForTests();
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json({ error: 'Per-installation token mint rate limit exceeded.' }, 429))
      .mockResolvedValueOnce(json({ token: 'ghs_scoped', expiresAt: inAnHour() }));
    const integration = createIntegration(fetchImpl);
    integration.versionControl.initialize({ storage: sourceControl.forIntegration('github') });
    const installation = await integration.versionControl.registerInstallation({
      orgId: 'org-1',
      userId: 'user-1',
      installation: { externalId: '7', accountName: 'acme', accountType: 'Organization' },
    });
    const [repository] = await integration.versionControl.registerRepositories({
      orgId: 'org-1',
      installationId: installation.id,
      repositories: [{ externalId: '101', slug: 'acme/app', defaultBranch: 'main' }],
    });

    const input = { orgId: 'org-1', repositoryId: repository!.id };
    await expect(integration.versionControl.getRepositoryAccess(input)).rejects.toThrow();
    await expect(integration.versionControl.getRepositoryAccess(input)).resolves.toBeDefined();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('exposes platform-backed routes and session tools without local callback or webhook routes', async () => {
    const seed = await createPlatformStorageForTests();
    const integration = createIntegration();
    const context = {
      auth: fakeAuth(),
      sandbox: { enabled: true, provider: 'stub' },
      storage: {
        generic: seed.integrations.forIntegration('github'),
        sourceControl: seed.sourceControl.forIntegration('github'),
        projects: seed.projects,
        intake: seed.intake,
      },
      controller: {},
      stateSigner: {},
    } as unknown as IntegrationContext;
    integration.initialize?.({ storage: context.storage.generic, projects: context.storage.projects });
    integration.versionControl.initialize({ storage: context.storage.sourceControl });
    const routes = integration.routes(context);

    expect(integration.id).toBe('github');
    expect(routes.map(route => route.path)).toEqual(
      expect.arrayContaining([
        '/web/github/status',
        '/auth/github/connect',
        '/web/github/subscriptions',
        '/web/github/repos',
        '/web/github/projects/:id/issues/:number',
        '/web/github/projects/:id/prs/:number',
        '/web/github/projects/:id/pr',
      ]),
    );
    expect(routes.some(route => route.path === '/auth/github/callback')).toBe(false);
    expect(routes.some(route => route.path === '/web/github/webhook')).toBe(false);
    const requestContext = new RequestContext();
    requestContext.set('user', { workosId: 'user-1', organizationId: 'org-1' });
    requestContext.set('controller', {
      resourceId: 'resource-1',
      threadId: 'thread-1',
      scope: '/worktrees/a',
      session: { id: 'session-1', ownerId: 'user-1', modeId: 'build' },
      getState: () => ({ factoryProjectId: 'resource-1', projectRepositoryId: 'project-repository-1' }),
    });
    registerGithubRefreshTarget(requestContext, { orgId: 'org-1', repositoryId: 'repository-1' });
    expect(Object.keys(integration.sessionTools({ requestContext }))).toEqual([
      'github_refresh_token',
      'github_upsert_factory_triage_comment',
      'github_subscribe_pr',
      'github_unsubscribe_pr',
    ]);
    // Without a Factory runtime there is nothing to reconcile, but legacy events are still read.
    expect(integration.workers(context).map(worker => worker.name)).toEqual(['platform-github-events']);
    expect(integration.diagnostics()).toEqual({
      mode: 'platform',
      endpointHost: 'platform.example.com',
      polling: { enabled: true },
      reconcile: {
        pullRequests: { enabled: true },
        issues: { enabled: true },
      },
    });
    expect(JSON.stringify(integration.diagnostics())).not.toContain(config.accessToken);
  });

  it("maps pull request relevance from the legacy route's response, leaving out what it doesn't say", async () => {
    // The platform's legacy route answers in its normalized shape (`parsePullRequest`), without labels or
    // who merged; a sweep must not read those as empty and clear them on the card.
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
      json({
        number: 34,
        title: 'Ship intake',
        body: null,
        state: 'closed',
        htmlUrl: 'https://github.com/acme/app/pull/34',
        merged: true,
        mergeable: null,
        draft: false,
        head: { ref: 'feat/intake', sha: 'abc' },
        base: { ref: 'main', repo: { id: 101, fullName: 'acme/app' } },
        user: { login: 'ada', avatarUrl: null, htmlUrl: null },
        assignees: ['linus'],
        requestedReviewers: ['margaret'],
        createdAt: '2026-07-01T00:00:00Z',
        updatedAt: '2026-07-02T00:00:00Z',
      }),
    );
    const integration = createIntegration(fetchImpl);

    await expect(
      integration.fetchPullRequestState({ installationId: 7, repository: 'acme/app', number: 34 }),
    ).resolves.toStrictEqual({
      title: 'Ship intake',
      url: 'https://github.com/acme/app/pull/34',
      state: 'closed',
      draft: false,
      merged: true,
      assignees: ['linus'],
      requestedReviewers: ['margaret'],
      headBranch: 'feat/intake',
      baseBranch: 'main',
      author: 'ada',
      createdAt: '2026-07-01T00:00:00Z',
    });
    expect(String(fetchImpl.mock.calls[0]?.[0])).toBe(
      'https://platform.example.com/v1/server/github/repos/acme/app/pulls/34',
    );
  });

  it("reconciles an issue from the legacy route, and refuses a number that is a pull request's", async () => {
    // The legacy route answers in its normalized shape (`parseIssue`), which drops GitHub's `pull_request`
    // field; a pull request's URL still says what it is.
    const issue = (number: number, kind: 'issues' | 'pull') => ({
      number,
      title: `Item ${number}`,
      body: null,
      state: 'open',
      htmlUrl: `https://github.com/acme/app/${kind}/${number}`,
      labels: ['bug'],
      assignees: ['linus'],
      commentCount: 0,
      user: { login: 'ada', avatarUrl: null, htmlUrl: null },
      createdAt: '2026-07-01T00:00:00Z',
      updatedAt: '2026-07-02T00:00:00Z',
    });
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json(issue(5, 'issues')))
      .mockResolvedValueOnce(json(issue(6, 'pull')));
    const integration = createIntegration(fetchImpl);

    await expect(
      integration.fetchIssueState({ installationId: 7, repository: 'acme/app', number: 5 }),
    ).resolves.toMatchObject({ title: 'Item 5', url: 'https://github.com/acme/app/issues/5', state: 'open' });
    await expect(
      integration.fetchIssueState({ installationId: 7, repository: 'acme/app', number: 6 }),
    ).resolves.toBeUndefined();
  });

  it('rejects the removed rules option', () => {
    expect(() => new PlatformGithubIntegration({ rules: {} } as never)).toThrow(
      "PlatformGithubIntegration: 'rules' was removed.",
    );
  });

  it('runs the built-in rules', () => {
    expect(new PlatformGithubIntegration().rules).toBe(defaultGithubRules);
  });

  it('imports a linked repository backlog through GitHub rules', async () => {
    const seed = await createPlatformStorageForTests();
    const fetchImpl = vi.fn<typeof fetch>(async input => {
      const url = String(input);
      const firstPage = new URL(url).searchParams.get('page') === '1';
      if (url.includes('/issues?')) return json({ issues: firstPage ? [issue] : [] });
      if (url.includes('/pulls?')) return json({ pullRequests: firstPage ? [pullRequest] : [] });
      if (url.endsWith('/collaborators/ada/permission')) return json({ permission: 'write' });
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchImpl);
    const onIssue = vi.fn();
    const onPullRequest = vi.fn();
    const integration = new PlatformGithubIntegration();
    // Integrations always run their built-in handlers; swap two in to record what reaches them.
    Object.defineProperty(integration, 'rules', {
      value: Object.freeze({ ...defaultGithubRules, issueOpened: onIssue, pullRequestOpened: onPullRequest }),
    });
    const sourceControl = seed.sourceControl.forIntegration('github');
    const project = await seed.projects.create({
      orgId: 'org-1',
      userId: 'user-1',
      input: { name: 'App' },
    });
    const installation = await sourceControl.installations.upsert({
      orgId: 'org-1',
      connectedByUserId: 'user-1',
      externalId: '7',
    });
    const repository = await sourceControl.repositories.upsert({
      orgId: 'org-1',
      input: { installationId: installation.id, externalId: '101', slug: 'acme/app', defaultBranch: 'main' },
    });
    const connection = await sourceControl.connections.create({
      orgId: 'org-1',
      factoryProjectId: project.id,
      installationId: installation.id,
      createdByUserId: 'user-1',
    });
    const projectRepository = await sourceControl.projectRepositories.link({
      orgId: 'org-1',
      connectionId: connection.id,
      repositoryId: repository.id,
    });
    await seed.intake.saveConfig({ orgId: 'org-1', config: { github: { enabled: true, sourceIds: ['acme/app'] } } });
    const context = {
      auth: fakeAuth(),
      // Only presence is read here; the callback is never invoked.
      sandbox: (() => ({})) as never,
      storage: {
        generic: seed.integrations.forIntegration('github'),
        sourceControl,
        projects: seed.projects,
        intake: seed.intake,
      },
      controller: {},
      stateSigner: {},
      runtime: {
        configVersion: 'test-rules',
        workItems: seed.workItems,
        boards: createBoardRegistry(),
      },
    } as unknown as IntegrationContext;
    integration.initialize?.({ storage: context.storage.generic });
    integration.versionControl.initialize({ storage: sourceControl });
    // Route assembly attaches the GitHub rules the backlog import files through.
    integration.routes(context);
    expect(onIssue).not.toHaveBeenCalled();
    expect(onPullRequest).not.toHaveBeenCalled();

    await integration.ingestLinkedRepositoryBacklog({ orgId: 'org-1', projectRepositoryId: projectRepository.id });

    expect(onIssue).toHaveBeenCalledOnce();
    expect(onIssue).toHaveBeenCalledWith(
      expect.objectContaining({ deliveryId: 'poll:101:issue:12:2026-07-01T00:00:00Z', event: 'issueOpened' }),
    );
    expect(onPullRequest).toHaveBeenCalledOnce();
    expect(onPullRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        deliveryId: 'poll:101:pull-request:34:2026-07-01T00:00:00Z',
        event: 'pullRequestOpened',
      }),
    );
  });

  it("refreshes only one Factory project's linked repositories when its board asks", async () => {
    const seed = await createPlatformStorageForTests();
    const requested: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async input => {
      const url = String(input);
      requested.push(url);
      if (url.includes('/installations/7/repositories'))
        return json({
          repositories: [
            { id: 101, fullName: 'acme/app', defaultBranch: 'main', private: true },
            { id: 202, fullName: 'acme/api', defaultBranch: 'main', private: true },
          ],
        });
      if (url.includes('/issues?')) return json({ issues: [] });
      if (url.includes('/pulls?')) return json({ pullRequests: [] });
      if (url.includes('/dependabot/alerts')) return json({ alerts: [] });
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchImpl);
    const integration = new PlatformGithubIntegration();
    const sourceControl = seed.sourceControl.forIntegration('github');
    const installation = await sourceControl.installations.upsert({
      orgId: 'org-1',
      connectedByUserId: 'user-1',
      externalId: '7',
    });
    const projects = [];
    for (const [externalId, slug] of [
      ['101', 'acme/app'],
      ['202', 'acme/api'],
    ] as const) {
      const project = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: slug } });
      const repository = await sourceControl.repositories.upsert({
        orgId: 'org-1',
        input: { installationId: installation.id, externalId, slug, defaultBranch: 'main' },
      });
      const connection = await sourceControl.connections.create({
        orgId: 'org-1',
        factoryProjectId: project.id,
        installationId: installation.id,
        createdByUserId: 'user-1',
      });
      await sourceControl.projectRepositories.link({
        orgId: 'org-1',
        connectionId: connection.id,
        repositoryId: repository.id,
      });
      projects.push(project);
    }
    await seed.intake.saveConfig({
      orgId: 'org-1',
      config: { github: { enabled: true, sourceIds: ['acme/app', 'acme/api'] } },
    });
    const context = {
      auth: fakeAuth(),
      sandbox: (() => ({})) as never,
      storage: {
        generic: seed.integrations.forIntegration('github'),
        sourceControl,
        projects: seed.projects,
        intake: seed.intake,
      },
      controller: {},
      stateSigner: {},
      runtime: {
        configVersion: 'test-rules',
        workItems: seed.workItems,
        boards: createBoardRegistry(),
      },
    } as unknown as IntegrationContext;
    integration.initialize?.({ storage: context.storage.generic });
    integration.versionControl.initialize({ storage: sourceControl });
    const scope = { orgId: 'org-1', factoryProjectId: projects[0]!.id };
    await expect(integration.refreshIntake(scope)).resolves.toBeNull();

    integration.workers(context);
    const summary = await integration.refreshIntake(scope);

    expect(summary).toMatchObject({ failed: 0 });
    const listed = requested.filter(url => url.includes('/issues?') || url.includes('/pulls?'));
    expect(listed.length).toBeGreaterThan(0);
    expect(listed.some(url => url.includes('/repos/acme/app/issues?'))).toBe(true);
    expect(listed.some(url => url.includes('/repos/acme/app/pulls?'))).toBe(true);
    expect(listed.some(url => url.includes('/repos/acme/api/'))).toBe(false);
    await expect(integration.refreshIntake({ orgId: 'org-2', factoryProjectId: projects[0]!.id })).resolves.toBeNull();
  });

  it("never reads or writes another org's cards when a repository both orgs link is refreshed", async () => {
    const seed = await createPlatformStorageForTests();
    const requested: string[] = [];
    const future = new Date(Date.now() + 60_000).toISOString();
    const commits = vi.spyOn(seed.workItems, 'commitRuleEvaluation');
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async input => {
        const url = String(input);
        requested.push(url);
        if (url.includes('/installations/7/repositories'))
          return json({ repositories: [{ id: 101, fullName: 'acme/app', defaultBranch: 'main', private: true }] });
        // Issue #9 is new: neither org has a card for it yet.
        if (url.includes('/issues?'))
          return json({
            issues: [{ ...issue, number: 9, htmlUrl: 'https://github.com/acme/app/issues/9', createdAt: future }],
          });
        if (url.includes('/pulls?')) return json({ pullRequests: [] });
        if (url.includes('/dependabot/alerts')) return json({ alerts: [] });
        if (url.endsWith('/collaborators/ada/permission')) return json({ permission: 'write' });
        throw new Error(`Unexpected request: ${url}`);
      }),
    );
    const integration = new PlatformGithubIntegration();
    const sourceControl = seed.sourceControl.forIntegration('github');
    const projects = [];
    for (const orgId of ['org-1', 'org-2']) {
      const installation = await sourceControl.installations.upsert({
        orgId,
        connectedByUserId: 'user-1',
        externalId: '7',
      });
      const project = await seed.projects.create({ orgId, userId: 'user-1', input: { name: orgId } });
      const repository = await sourceControl.repositories.upsert({
        orgId,
        input: { installationId: installation.id, externalId: '101', slug: 'acme/app', defaultBranch: 'main' },
      });
      const connection = await sourceControl.connections.create({
        orgId,
        factoryProjectId: project.id,
        installationId: installation.id,
        createdByUserId: 'user-1',
      });
      await sourceControl.projectRepositories.link({ orgId, connectionId: connection.id, repositoryId: repository.id });
      await seed.intake.saveConfig({ orgId, config: { github: { enabled: true, sourceIds: ['acme/app'] } } });
      projects.push(project);
    }
    const [refreshed, other] = projects as [(typeof projects)[number], (typeof projects)[number]];
    // Only the other org holds a card for issue #5, and it is out of date.
    const stale = await seed.workItems.upsert({
      orgId: other.orgId,
      userId: 'user-1',
      factoryProjectId: other.id,
      input: {
        externalSource: {
          integrationId: 'github',
          type: 'issue',
          externalId: 'github-issue:5',
          url: 'https://github.com/acme/app/issues/5',
        },
        title: 'Stale issue',
        stages: ['planning'],
        sessions: {},
        metadata: { githubRepositoryId: 101, state: 'open' },
      },
    });
    const context = {
      auth: fakeAuth(),
      sandbox: (() => ({})) as never,
      storage: {
        generic: seed.integrations.forIntegration('github'),
        sourceControl,
        projects: seed.projects,
        intake: seed.intake,
      },
      controller: {},
      stateSigner: {},
      runtime: { configVersion: 'test-rules', workItems: seed.workItems, boards: createBoardRegistry() },
    } as unknown as IntegrationContext;
    integration.initialize?.({ storage: context.storage.generic });
    integration.versionControl.initialize({ storage: sourceControl });
    integration.workers(context);

    await expect(
      integration.refreshIntake({ orgId: refreshed.orgId, factoryProjectId: refreshed.id }),
    ).resolves.toMatchObject({
      checked: 0,
      failed: 0,
    });

    // The other org's card is neither read back from GitHub nor rewritten.
    expect(requested.some(url => url.includes('/issues/5'))).toBe(false);
    const after = await seed.workItems.get({ orgId: other.orgId, id: stale.id });
    expect(after?.updatedAt).toEqual(stale.updatedAt);
    // The new issue goes through the refreshing org's rules only.
    expect(commits).toHaveBeenCalled();
    expect(new Set(commits.mock.calls.map(([input]) => input.factoryProjectId))).toEqual(new Set([refreshed.id]));
  });

  it('uses platform installations for status and platform install URL for connect redirects', async () => {
    const seed = await createPlatformStorageForTests();
    const fetchImpl = vi.fn<typeof fetch>(async input => {
      const url = String(input);
      if (url.includes('/github-app/installations')) {
        return json({
          installations: [
            {
              installationId: 7,
              accountLogin: 'acme',
              accountType: 'Organization',
              suspendedAt: null,
              usable: true,
            },
          ],
          pendingRequests: [],
        });
      }
      if (url.includes('/github-app/user-connection')) {
        return json({ connected: true, githubUsername: 'ada' });
      }
      if (url.includes('/github-app/install-url')) {
        return json({ url: 'https://github.com/apps/mastra/installations/new?state=platform-state' });
      }
      if (url.includes('/github-app/authenticate')) {
        return json({ url: 'https://github.com/login/oauth/authorize?client_id=abc&state=platform-state' });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    const integration = createIntegration(fetchImpl);
    const context = {
      auth: fakeAuth(),
      sandbox: { enabled: true, provider: 'stub' },
      storage: {
        generic: seed.integrations.forIntegration('github'),
        sourceControl: seed.sourceControl.forIntegration('github'),
        projects: seed.projects,
        intake: seed.intake,
      },
      controller: {},
      stateSigner: {},
      baseUrl: 'https://factory.example',
    } as unknown as IntegrationContext;
    integration.initialize?.({ storage: context.storage.generic, projects: context.storage.projects });
    integration.versionControl.initialize({ storage: context.storage.sourceControl });
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('webAuthUser' as never, { workosId: 'user-1', organizationId: 'org-1' } as never);
      await next();
    });
    mountApiRoutes(app as never, integration.routes(context));

    const status = await (await app.request('/web/github/status')).json();
    expect(status).toMatchObject({
      enabled: true,
      connected: true,
      installations: [{ installationId: 7, accountLogin: 'acme', accountType: 'Organization' }],
      userConnected: true,
      userGithubUsername: 'ada',
      reason: 'ready',
    });
    // The legacy app's installations aren't Connect connections, so there's no platform page to point at.
    expect(status).not.toHaveProperty('platformProjectId');
    expect(status.installations[0]).not.toHaveProperty('connectionId');
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://platform.example.com/v1/server/github-app/user-connection?userId=user-1',
      expect.anything(),
    );
    await expect(context.storage.sourceControl.installations.list({ orgId: 'org-1' })).resolves.toEqual([
      expect.objectContaining({ externalId: '7', accountName: 'acme' }),
    ]);

    // Factory offers the GitHub app on Connect here, so the legacy app can't be installed or managed from it.
    for (const path of ['/auth/github/connect', '/auth/github/connect?manage=1&redirectTo=%2Fsettings']) {
      const connect = await app.request(path);
      expect(connect.status).toBe(410);
      expect(await connect.json()).toMatchObject({ error: 'legacy_github_app_retired' });
    }
    expect(fetchImpl).not.toHaveBeenCalledWith(
      expect.stringContaining('/v1/server/github-app/install-url'),
      expect.anything(),
    );

    const connectUser = await app.request('/auth/github/connect-user');
    expect(connectUser.status).toBe(302);
    expect(connectUser.headers.get('location')).toBe(
      'https://github.com/login/oauth/authorize?client_id=abc&state=platform-state',
    );
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://platform.example.com/v1/server/github-app/authenticate?userId=user-1&redirectTo=%2F&originator=https%3A%2F%2Ffactory.example',
      expect.anything(),
    );
  });

  it('logs the user-connection verification failure reason', async () => {
    const warningLog = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const seed = await createPlatformStorageForTests();
    const fetchImpl = vi.fn<typeof fetch>(async input => {
      const url = String(input);
      if (url.includes('/github-app/installations')) {
        return json({ installations: [], pendingRequests: [] });
      }
      if (url.includes('/github-app/user-connection')) {
        return json({
          connected: false,
          githubUsername: 'ada',
          reason: 'missing-permissions',
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    const integration = createIntegration(fetchImpl);
    const context = {
      auth: fakeAuth(),
      sandbox: { enabled: true, provider: 'stub' },
      storage: {
        generic: seed.integrations.forIntegration('github'),
        sourceControl: seed.sourceControl.forIntegration('github'),
        projects: seed.projects,
        intake: seed.intake,
      },
      controller: {},
      stateSigner: {},
      baseUrl: 'https://factory.example',
    } as unknown as IntegrationContext;
    integration.initialize?.({ storage: context.storage.generic, projects: context.storage.projects });
    integration.versionControl.initialize({ storage: context.storage.sourceControl });
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('webAuthUser' as never, { workosId: 'user-1', organizationId: 'org-1' } as never);
      await next();
    });
    mountApiRoutes(app as never, integration.routes(context));

    const status = await app.request('/web/github/status');

    await expect(status.json()).resolves.toMatchObject({
      userConnected: false,
      userGithubUsername: 'ada',
    });
    const logged = warningLog.mock.calls.map(call => String(call[0])).join('\n');
    expect(logged).toContain('[Mastra Factory] WARN Platform GitHub user connection verification failed');
    expect(logged).toContain('"userId":"user-1"');
    expect(logged).toContain('"reason":"missing-permissions"');
    warningLog.mockRestore();
  });

  it('reports userConnected false when the platform lacks the user-connection endpoint', async () => {
    const seed = await createPlatformStorageForTests();
    const fetchImpl = vi.fn<typeof fetch>(async input => {
      const url = String(input);
      if (url.includes('/github-app/installations')) {
        return json({ installations: [], pendingRequests: [] });
      }
      if (url.includes('/github-app/user-connection')) {
        return json({ error: 'Not found' }, 404);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    const integration = createIntegration(fetchImpl);
    const context = {
      auth: fakeAuth(),
      sandbox: { enabled: true, provider: 'stub' },
      storage: {
        generic: seed.integrations.forIntegration('github'),
        sourceControl: seed.sourceControl.forIntegration('github'),
        projects: seed.projects,
        intake: seed.intake,
      },
      controller: {},
      stateSigner: {},
      baseUrl: 'https://factory.example',
    } as unknown as IntegrationContext;
    integration.initialize?.({ storage: context.storage.generic, projects: context.storage.projects });
    integration.versionControl.initialize({ storage: context.storage.sourceControl });
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('webAuthUser' as never, { workosId: 'user-1', organizationId: 'org-1' } as never);
      await next();
    });
    mountApiRoutes(app as never, integration.routes(context));

    const status = await app.request('/web/github/status');
    await expect(status.json()).resolves.toMatchObject({
      enabled: true,
      connected: false,
      userConnected: false,
      userGithubUsername: null,
      reason: 'not_connected',
    });
  });

  it.each([
    {
      scenario: 'says Platform withheld a personal install instead of reporting nothing installed',
      installations: [],
      expected: { connected: false, reason: 'personal_install_hidden' },
    },
    {
      scenario: 'stays ready when another installation is usable beside the withheld personal one',
      installations: [
        { installationId: 7, accountLogin: 'acme', accountType: 'Organization', suspendedAt: null, usable: true },
      ],
      expected: { connected: true, reason: 'ready' },
    },
  ])('$scenario', async ({ installations, expected }) => {
    const seed = await createPlatformStorageForTests();
    const fetchImpl = vi.fn<typeof fetch>(async input => {
      const url = String(input);
      if (url.includes('/github-app/installations')) {
        return json({
          installations,
          pendingRequests: [],
          hiddenPersonalInstallReason: 'personal_install_requires_single_member_org',
        });
      }
      if (url.includes('/github-app/user-connection')) {
        return json({ error: 'Not found' }, 404);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    const integration = createIntegration(fetchImpl);
    const context = {
      auth: fakeAuth(),
      sandbox: { enabled: true, provider: 'stub' },
      storage: {
        generic: seed.integrations.forIntegration('github'),
        sourceControl: seed.sourceControl.forIntegration('github'),
        projects: seed.projects,
        intake: seed.intake,
      },
      controller: {},
      stateSigner: {},
      baseUrl: 'https://factory.example',
    } as unknown as IntegrationContext;
    integration.initialize?.({ storage: context.storage.generic, projects: context.storage.projects });
    integration.versionControl.initialize({ storage: context.storage.sourceControl });
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('webAuthUser' as never, { workosId: 'user-1', organizationId: 'org-1' } as never);
      await next();
    });
    mountApiRoutes(app as never, integration.routes(context));

    const status = await app.request('/web/github/status');
    await expect(status.json()).resolves.toMatchObject(expected);
  });

  it('defaults the integrations API URL and requires a platform credential', () => {
    vi.stubEnv('MASTRA_INTEGRATIONS_API_URL', '');
    expect(new PlatformGithubIntegration().diagnostics()).toMatchObject({ endpointHost: 'integrations.mastra.ai' });

    vi.stubEnv('MASTRA_PLATFORM_SECRET_KEY', '');
    vi.stubEnv('MASTRA_PLATFORM_ACCESS_TOKEN', 'injected-token');
    expect(() => new PlatformGithubIntegration()).not.toThrow();

    vi.stubEnv('MASTRA_PLATFORM_ACCESS_TOKEN', '');
    expect(() => new PlatformGithubIntegration()).toThrow(/MASTRA_PLATFORM_ACCESS_TOKEN/);
  });

  it('exposes an explicitly configured GitHub App slug to webhook rules', () => {
    expect(new PlatformGithubIntegration({ slug: 'factory-app' }).slug).toBe('factory-app');
    expect(new PlatformGithubIntegration().slug).toBeUndefined();
  });

  it('can disable polling and resolves collaborator permissions through the platform API', async () => {
    vi.stubEnv('MASTRA_PLATFORM_GITHUB_POLLING_ENABLED', 'false');
    vi.stubEnv('MASTRA_PLATFORM_GITHUB_POLLING_INTERVAL_MS', '9000');
    vi.stubEnv('MASTRA_PLATFORM_GITHUB_RECONCILE_ENABLED', 'false');
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      json({
        permission: 'maintain',
        roleName: 'maintain',
        user: actor,
      }),
    );
    const integration = createIntegration(fetchImpl);

    await expect(integration.getRepositoryCollaboratorPermission(7, 'acme/app', 'grace')).resolves.toBe('maintain');
    expect(String(fetchImpl.mock.calls[0]?.[0])).toBe(
      'https://platform.example.com/v1/server/github/repos/acme/app/collaborators/grace/permission',
    );
    expect(integration.workers({} as IntegrationContext)).toEqual([]);
    expect(integration.diagnostics()).toEqual({
      mode: 'platform',
      endpointHost: 'platform.example.com',
      polling: { enabled: false, intervalMs: 9_000 },
      reconcile: {
        pullRequests: { enabled: false },
        issues: { enabled: false },
      },
    });
  });

  it('reuses a resolved collaborator permission instead of re-requesting it per card and event', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json({ permission: 'write', roleName: 'write', user: actor }))
      .mockResolvedValueOnce(json({ error: 'rate limited' }, 403))
      .mockResolvedValueOnce(json({ permission: 'read', roleName: 'read', user: actor }));
    const integration = createIntegration(fetchImpl);

    await expect(integration.getRepositoryCollaboratorPermission(7, 'acme/app', 'Grace')).resolves.toBe('write');
    await expect(integration.getRepositoryCollaboratorPermission(7, 'acme/app', 'grace')).resolves.toBe('write');
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // A failed lookup is not cached: the next call for that login retries.
    await expect(integration.getRepositoryCollaboratorPermission(7, 'acme/app', 'hank')).resolves.toBeUndefined();
    await expect(integration.getRepositoryCollaboratorPermission(7, 'acme/app', 'hank')).resolves.toBe('read');
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('shares one in-flight request between overlapping lookups for the same login', async () => {
    let release!: (value: Response) => void;
    const fetchImpl = vi.fn<typeof fetch>(() => new Promise<Response>(resolve => (release = resolve)));
    const integration = createIntegration(fetchImpl);

    const first = integration.getRepositoryCollaboratorPermission(7, 'acme/app', 'grace');
    const second = integration.getRepositoryCollaboratorPermission(7, 'acme/app', 'GRACE');
    // The lookup picks the org's transport before it fetches.
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    release(json({ permission: 'write', roleName: 'write', user: actor }));
    await expect(Promise.all([first, second])).resolves.toEqual(['write', 'write']);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("keeps a coalesced lookup alive for other callers when one caller's signal aborts", async () => {
    let release!: (value: Response) => void;
    const fetchImpl = vi.fn<typeof fetch>(() => new Promise<Response>(resolve => (release = resolve)));
    const integration = createIntegration(fetchImpl);
    const aborter = new AbortController();

    const aborted = integration.getRepositoryCollaboratorPermission(7, 'acme/app', 'grace', aborter.signal);
    const patient = integration.getRepositoryCollaboratorPermission(7, 'acme/app', 'grace');
    aborter.abort();
    await expect(aborted).resolves.toBeUndefined();

    release(json({ permission: 'write', roleName: 'write', user: actor }));
    await expect(patient).resolves.toBe('write');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    // The shared request never carried the caller's signal.
    expect((fetchImpl.mock.calls[0]?.[1] as RequestInit).signal?.aborted).toBe(false);
  });

  it('re-requests a collaborator permission once the cache entry expires', async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(json({ permission: 'write', roleName: 'write', user: actor }))
        .mockResolvedValueOnce(json({ permission: 'read', roleName: 'read', user: actor }));
      const integration = createIntegration(fetchImpl);

      await expect(integration.getRepositoryCollaboratorPermission(7, 'acme/app', 'grace')).resolves.toBe('write');
      vi.advanceTimersByTime(29 * 60_000);
      await expect(integration.getRepositoryCollaboratorPermission(7, 'acme/app', 'grace')).resolves.toBe('write');
      expect(fetchImpl).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(2 * 60_000);
      await expect(integration.getRepositoryCollaboratorPermission(7, 'acme/app', 'grace')).resolves.toBe('read');
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  function reconcileContext(seed: Awaited<ReturnType<typeof createPlatformStorageForTests>>) {
    return {
      controller: {},
      storage: {
        generic: seed.integrations.forIntegration('github'),
        sourceControl: seed.sourceControl.forIntegration('github'),
      },
      runtime: { configVersion: 'test-rules', workItems: seed.workItems, boards: createBoardRegistry() },
    } as unknown as IntegrationContext;
  }

  it('runs the legacy event poller and the reconcile worker, each under its own lease', async () => {
    const seed = await createPlatformStorageForTests();
    const integration = createIntegration();
    const context = reconcileContext(seed);
    integration.versionControl.initialize({ storage: context.storage.sourceControl });

    const workers = integration.workers(context);
    expect(workers.map(worker => worker.name)).toEqual(['platform-github-events', 'platform-github-reconcile']);
    expect(integration.diagnostics()).toMatchObject({
      polling: { enabled: true },
      reconcile: {
        pullRequests: { enabled: true },
        issues: { enabled: true },
      },
    });
  });

  it('reads events from the Connect GitHub App’s connections', async () => {
    const seed = await createPlatformStorageForTests();
    const integration = createIntegration();
    const route = integration.connectEventRoute(reconcileContext(seed));

    expect(route?.binding.providerKeys).toEqual(['github']);
  });

  it('keeps the reconcile worker alive when polling is disabled', async () => {
    vi.stubEnv('MASTRA_PLATFORM_GITHUB_POLLING_ENABLED', 'false');
    const seed = await createPlatformStorageForTests();
    const integration = createIntegration();
    const context = reconcileContext(seed);
    integration.versionControl.initialize({ storage: context.storage.sourceControl });

    expect(integration.workers(context).map(worker => worker.name)).toEqual(['platform-github-reconcile']);
    expect(integration.diagnostics()).toMatchObject({ polling: { enabled: false } });
  });

  it('allows issue reconciliation to override a disabled legacy reconcile switch', async () => {
    vi.stubEnv('MASTRA_PLATFORM_GITHUB_POLLING_ENABLED', 'false');
    vi.stubEnv('MASTRA_PLATFORM_GITHUB_RECONCILE_ENABLED', 'false');
    vi.stubEnv('MASTRACODE_PLATFORM_GITHUB_ISSUE_RECONCILE_ENABLED', 'true');
    const seed = await createPlatformStorageForTests();
    const integration = createIntegration();
    const context = reconcileContext(seed);
    integration.versionControl.initialize({ storage: context.storage.sourceControl });

    const workers = integration.workers(context);
    expect(workers.map(worker => worker.name)).toEqual(['platform-github-reconcile']);
    expect(integration.diagnostics()).toMatchObject({
      reconcile: {
        pullRequests: { enabled: false },
        issues: { enabled: true },
      },
    });
  });

  it('runs no reconcile worker when both sweeps are switched off', async () => {
    vi.stubEnv('MASTRA_PLATFORM_GITHUB_RECONCILE_ENABLED', 'false');
    const seed = await createPlatformStorageForTests();
    const integration = createIntegration();
    expect(integration.workers(reconcileContext(seed)).map(worker => worker.name)).toEqual(['platform-github-events']);
  });

  it('removes one issue label through the Platform proxy and surfaces a missing label as a 404', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(json({})).mockResolvedValueOnce(json({}, 404));
    const integration = createIntegration(fetchImpl);

    await integration.removeIssueLabel(7, 'acme/app', 12, 'status: needs approval');
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(init?.method).toBe('DELETE');
    expect(String(url)).toContain('/issues/12/labels/status%3A%20needs%20approval');

    await expect(integration.removeIssueLabel(7, 'acme/app', 12, 'gone')).rejects.toMatchObject({ status: 404 });
    await expect(integration.removeIssueLabel(7, 'acme/app', 12, '  ')).resolves.toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  describe('transport selection by org mode', () => {
    async function switchedIntegration() {
      const seed = await createPlatformStorageForTests();
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(json({ pullRequests: [] }));
      const integration = createIntegration(fetchImpl);
      const generic = seed.integrations.forIntegration('github');
      integration.initialize?.({ storage: generic });
      integration.versionControl.initialize({ storage: seed.sourceControl.forIntegration('github') });
      await new PlatformGithubModes(() => generic).saveConnect('org-switched', {
        switchedAt: Date.parse('2026-11-13T00:00:00.000Z'),
        installations: [{ installationId: 900, connectionId: 'conn-github' }],
      });
      return { integration, fetchImpl };
    }

    it('keeps an org that has not switched on the legacy routes', async () => {
      const { integration, fetchImpl } = await switchedIntegration();

      await integration.versionControl.listPullRequests({
        connection: { type: 'app-installation', installationId: 1, orgId: 'org-legacy' },
        sourceId: 'acme/app',
      });

      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(String(fetchImpl.mock.calls[0]![0])).toContain('/v1/server/github/repos/acme/app/pulls');
    });
  });

  describe('resolveIntakeDispatch', () => {
    it('derives repository + issue number from the intake externalId format', async () => {
      const integration = createIntegration();
      await expect(
        integration.intake.resolveIntakeDispatch!({
          orgId: 'org-1',
          externalSource: { type: 'issue', externalId: 'acme/app:34' },
        }),
      ).resolves.toEqual({
        connection: { type: 'app-installation', installationId: 1, orgId: 'org-1' },
        sourceId: 'acme/app',
        issueId: '34',
      });
    });

    it('resolves numeric repository locators with one direct storage lookup', async () => {
      const { sourceControl } = await createPlatformStorageForTests();
      const integration = createIntegration();
      const storage = sourceControl.forIntegration('github');
      integration.versionControl.initialize({ storage });
      const installation = await integration.versionControl.registerInstallation({
        orgId: 'org-1',
        userId: 'user-1',
        installation: { externalId: '7', accountName: 'acme', accountType: 'Organization' },
      });
      await integration.versionControl.registerRepositories({
        orgId: 'org-1',
        installationId: installation.id,
        repositories: [{ externalId: '101', slug: 'acme/app', defaultBranch: 'main' }],
      });

      await expect(
        integration.intake.resolveIntakeDispatch!({
          orgId: 'org-1',
          externalSource: { type: 'issue', externalId: 'github:101:issue:12' },
        }),
      ).resolves.toMatchObject({ sourceId: 'acme/app', issueId: '12' });
    });

    it('returns null when the target cannot be derived', async () => {
      const integration = createIntegration();
      await expect(
        integration.intake.resolveIntakeDispatch!({
          orgId: 'org-1',
          externalSource: { type: 'issue', externalId: 'github-issue:7' },
        }),
      ).resolves.toBeNull();
    });
  });

  describe('installation recovery', () => {
    it('recovers when a GitHub App installation is reinstalled with a new installation ID', async () => {
      const { sourceControl } = await createPlatformStorageForTests();
      const storage = sourceControl.forIntegration('github');

      // Create an OLD installation (simulating before reinstall)
      const oldInstallation = await storage.installations.upsert({
        orgId: 'org-1',
        connectedByUserId: 'user-1',
        externalId: '7', // OLD GitHub installation ID
        accountName: 'acme',
        accountType: 'Organization',
      });

      // Create an OLD repository for the OLD installation
      const oldRepository = await storage.repositories.upsert({
        orgId: 'org-1',
        input: {
          installationId: oldInstallation.id,
          externalId: '101',
          slug: 'acme/app',
          defaultBranch: 'main',
        },
      });

      // Create a NEW installation (simulating after reinstall)
      // This would be created by intake.listSources after the reinstall
      const newInstallation = await storage.installations.upsert({
        orgId: 'org-1',
        connectedByUserId: 'user-1',
        externalId: '456', // NEW GitHub installation ID
        accountName: 'acme', // Same account name
        accountType: 'Organization',
      });

      // NOTE: We don't create a new repository row here.
      // In a real scenario, intake.listSources creates the installation row,
      // but repositories are registered lazily. The recovery flow will
      // migrate the old repository's installation_id to the new installation.

      // Mock Platform API:
      // - Returns 404 for OLD installation token request
      // - Returns token for NEW installation token request
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ error: 'Installation not found' }), {
            status: 404,
            headers: { 'content-type': 'application/json' },
          }),
        )
        .mockResolvedValueOnce(json({ token: 'ghs_recovered', expiresAt: inAnHour() }));

      const integration = createIntegration(fetchImpl);
      integration.versionControl.initialize({ storage });

      // Try to get repository access using OLD repository
      // This should recover and succeed using the NEW installation
      await expect(
        integration.versionControl.getRepositoryAccess({ orgId: 'org-1', repositoryId: oldRepository.id }),
      ).resolves.toEqual({
        cloneUrl: 'https://github.com/acme/app.git',
        authorization: { scheme: 'bearer', token: 'ghs_recovered' },
      });

      // Verify the repository's installation_id was migrated to the new installation
      const migratedRepository = await storage.repositories.get({ orgId: 'org-1', id: oldRepository.id });
      expect(migratedRepository?.installationId).toBe(newInstallation.id);
    });

    /** Old installation on `7`, new one on `456`, both owned by `acme`. */
    async function seedReinstalledOrg(storage: SourceControlStorageHandle) {
      const oldInstallation = await storage.installations.upsert({
        orgId: 'org-1',
        connectedByUserId: 'user-1',
        externalId: '7',
        accountName: 'acme',
        accountType: 'Organization',
      });
      const oldRepository = await storage.repositories.upsert({
        orgId: 'org-1',
        input: { installationId: oldInstallation.id, externalId: '101', slug: 'acme/app', defaultBranch: 'main' },
      });
      const newInstallation = await storage.installations.upsert({
        orgId: 'org-1',
        connectedByUserId: 'user-1',
        externalId: '456',
        accountName: 'acme',
        accountType: 'Organization',
      });
      return { oldInstallation, oldRepository, newInstallation };
    }

    it('recovers when Platform reports the installation as suspended or soft-deleted', async () => {
      const { sourceControl } = await createPlatformStorageForTests();
      const storage = sourceControl.forIntegration('github');
      const { oldRepository, newInstallation } = await seedReinstalledOrg(storage);

      // Platform answers 409 while its own row still exists but is unusable.
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ type: 'conflict', detail: 'GitHub App installation is not available.' }), {
            status: 409,
            headers: { 'content-type': 'application/json' },
          }),
        )
        .mockResolvedValueOnce(json({ token: 'ghs_recovered', expiresAt: inAnHour() }));

      const integration = createIntegration(fetchImpl);
      integration.versionControl.initialize({ storage });

      await expect(
        integration.versionControl.getRepositoryAccess({ orgId: 'org-1', repositoryId: oldRepository.id }),
      ).resolves.toEqual({
        cloneUrl: 'https://github.com/acme/app.git',
        authorization: { scheme: 'bearer', token: 'ghs_recovered' },
      });

      const migratedRepository = await storage.repositories.get({ orgId: 'org-1', id: oldRepository.id });
      expect(migratedRepository?.installationId).toBe(newInstallation.id);
    });

    it('skips stale installations from earlier reinstalls and only migrates to a live one', async () => {
      const { sourceControl } = await createPlatformStorageForTests();
      const storage = sourceControl.forIntegration('github');
      const { oldRepository } = await seedReinstalledOrg(storage);
      // A third install of the same account: 456 is now stale too and 789 is live.
      await new Promise(resolve => setTimeout(resolve, 5));
      const liveInstallation = await storage.installations.upsert({
        orgId: 'org-1',
        connectedByUserId: 'user-1',
        externalId: '789',
        accountName: 'acme',
        accountType: 'Organization',
      });
      const dead = () =>
        new Response(JSON.stringify({ error: 'Installation not found' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      const fetchImpl = vi.fn<typeof fetch>(async input =>
        String(input).includes('/installations/789/token')
          ? json({ token: 'ghs_live', expiresAt: inAnHour() })
          : dead(),
      );

      const integration = createIntegration(fetchImpl);
      integration.versionControl.initialize({ storage });

      await expect(
        integration.versionControl.getRepositoryAccess({ orgId: 'org-1', repositoryId: oldRepository.id }),
      ).resolves.toMatchObject({ authorization: { scheme: 'bearer', token: 'ghs_live' } });
      const repository = await storage.repositories.get({ orgId: 'org-1', id: oldRepository.id });
      expect(repository?.installationId).toBe(liveInstallation.id);
    });

    /** Adds a third, newest install of `acme` on `789`. */
    async function seedThirdInstall(storage: SourceControlStorageHandle) {
      await new Promise(resolve => setTimeout(resolve, 5));
      return storage.installations.upsert({
        orgId: 'org-1',
        connectedByUserId: 'user-1',
        externalId: '789',
        accountName: 'acme',
        accountType: 'Organization',
      });
    }

    const tokenCallOrder = (fetchImpl: ReturnType<typeof vi.fn<typeof fetch>>) =>
      fetchImpl.mock.calls
        .map(([input]) => /\/installations\/(\d+)\/token/.exec(String(input))?.[1])
        .filter((id): id is string => id !== undefined);

    it('skips a dead newer installation and migrates to an older live one', async () => {
      const { sourceControl } = await createPlatformStorageForTests();
      const storage = sourceControl.forIntegration('github');
      const { oldRepository, newInstallation } = await seedReinstalledOrg(storage);
      await seedThirdInstall(storage);
      const fetchImpl = vi.fn<typeof fetch>(async input =>
        String(input).includes('/installations/456/token')
          ? json({ token: 'ghs_older_live', expiresAt: inAnHour() })
          : new Response(JSON.stringify({ error: 'Installation not found' }), {
              status: 404,
              headers: { 'content-type': 'application/json' },
            }),
      );

      const integration = createIntegration(fetchImpl);
      integration.versionControl.initialize({ storage });

      await expect(
        integration.versionControl.getRepositoryAccess({ orgId: 'org-1', repositoryId: oldRepository.id }),
      ).resolves.toMatchObject({ authorization: { scheme: 'bearer', token: 'ghs_older_live' } });
      expect(tokenCallOrder(fetchImpl)).toEqual(['7', '789', '456']);
      const repository = await storage.repositories.get({ orgId: 'org-1', id: oldRepository.id });
      expect(repository?.installationId).toBe(newInstallation.id);
    });

    it('migrates to the newest live installation when several are live', async () => {
      const { sourceControl } = await createPlatformStorageForTests();
      const storage = sourceControl.forIntegration('github');
      const { oldRepository } = await seedReinstalledOrg(storage);
      const newestInstallation = await seedThirdInstall(storage);
      const fetchImpl = vi.fn<typeof fetch>(async input => {
        const url = String(input);
        if (url.includes('/installations/789/token'))
          return json({ token: 'ghs_newest', expiresAt: inAnHour() });
        if (url.includes('/installations/456/token'))
          return json({ token: 'ghs_older', expiresAt: inAnHour() });
        return new Response(JSON.stringify({ error: 'Installation not found' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      });

      const integration = createIntegration(fetchImpl);
      integration.versionControl.initialize({ storage });

      await expect(
        integration.versionControl.getRepositoryAccess({ orgId: 'org-1', repositoryId: oldRepository.id }),
      ).resolves.toMatchObject({ authorization: { scheme: 'bearer', token: 'ghs_newest' } });
      expect(tokenCallOrder(fetchImpl)).toEqual(['7', '789']);
      const repository = await storage.repositories.get({ orgId: 'org-1', id: oldRepository.id });
      expect(repository?.installationId).toBe(newestInstallation.id);
    });

    it('does not repoint the repository at another dead installation', async () => {
      const { sourceControl } = await createPlatformStorageForTests();
      const storage = sourceControl.forIntegration('github');
      const { oldInstallation, oldRepository } = await seedReinstalledOrg(storage);
      const fetchImpl = vi.fn<typeof fetch>(
        async () =>
          new Response(JSON.stringify({ error: 'Installation not found' }), {
            status: 404,
            headers: { 'content-type': 'application/json' },
          }),
      );

      const integration = createIntegration(fetchImpl);
      integration.versionControl.initialize({ storage });

      await expect(
        integration.versionControl.getRepositoryAccess({ orgId: 'org-1', repositoryId: oldRepository.id }),
      ).rejects.toThrow();
      const repository = await storage.repositories.get({ orgId: 'org-1', id: oldRepository.id });
      expect(repository?.installationId).toBe(oldInstallation.id);
    });

    it('leaves the repository alone when the mint fails for a transient reason', async () => {
      const { sourceControl } = await createPlatformStorageForTests();
      const storage = sourceControl.forIntegration('github');
      const { oldInstallation, oldRepository } = await seedReinstalledOrg(storage);

      // A 502 covers a dead installation and a GitHub outage alike — migrating on it
      // would repoint healthy repositories during an incident.
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
        new Response(JSON.stringify({ type: 'github_app_token_mint_failed' }), {
          status: 502,
          headers: { 'content-type': 'application/json' },
        }),
      );

      const integration = createIntegration(fetchImpl);
      integration.versionControl.initialize({ storage });

      await expect(
        integration.versionControl.getRepositoryAccess({ orgId: 'org-1', repositoryId: oldRepository.id }),
      ).rejects.toThrow();

      const repository = await storage.repositories.get({ orgId: 'org-1', id: oldRepository.id });
      expect(repository?.installationId).toBe(oldInstallation.id);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });
  });
});
