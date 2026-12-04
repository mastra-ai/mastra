import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi, afterEach } from 'vitest';

import { fakeRouteAuth } from '../../routes/test-utils.js';
import { createStateSigner } from '../../state-signing.js';
import { createFactoryStorageForTests } from '../../storage/test-utils.js';
import { GithubIntegration, narrowRepos, normalizePrivateKey } from './integration.js';
import { openPullRequestLister } from './rules.js';

// Real RSA key so we can prove Node's PEM decoder accepts the normalized
// output (the failure mode is `error:1E08010C:DECODER routines::unsupported`).
const { privateKey: pem } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

function validConfig() {
  return {
    appId: '12345',
    privateKey: pem,
    clientId: 'Iv1.client',
    clientSecret: 'shhh',
    slug: 'test-app',
    webhookSecret: 'hook-secret',
  };
}

function pullRequestData() {
  return {
    number: 34,
    title: 'Ship intake',
    html_url: 'https://github.com/acme/app/pull/34',
    user: { login: 'ada' },
    body: 'Ready to ship',
    state: 'open',
    base: { ref: 'main' },
    head: { ref: 'feat/intake', sha: 'abc123' },
    draft: false,
    merged: false,
    mergeable: true,
    created_at: '2026-07-01T00:00:00Z',
    updated_at: '2026-07-02T00:00:00Z',
  };
}

function commentData() {
  return {
    id: 91,
    html_url: 'https://github.com/acme/app/pull/34#issuecomment-91',
    user: { login: 'grace' },
    body: 'Looks good',
    created_at: '2026-07-03T00:00:00Z',
    updated_at: '2026-07-03T00:00:00Z',
  };
}

describe('normalizePrivateKey', () => {
  it('passes a proper multi-line PEM through unchanged', () => {
    expect(normalizePrivateKey(pem)).toBe(pem);
    expect(() => createPrivateKey(normalizePrivateKey(pem))).not.toThrow();
  });

  it('converts \\n-escaped single-line PEMs', () => {
    const escaped = pem.replace(/\n/g, '\\n');
    expect(() => createPrivateKey(normalizePrivateKey(escaped))).not.toThrow();
  });

  it('rebuilds fully flattened PEMs (newlines stripped by env tooling)', () => {
    const flattened = pem.replace(/\n/g, '');
    expect(flattened).not.toContain('\n');
    const normalized = normalizePrivateKey(flattened);
    expect(() => createPrivateKey(normalized)).not.toThrow();
  });

  it('leaves non-PEM values untouched', () => {
    expect(normalizePrivateKey('not-a-key')).toBe('not-a-key');
  });
});

describe('narrowRepos', () => {
  const repo = (fullName: string, pushedAt: string | null) => ({
    id: fullName.length,
    fullName,
    name: fullName.split('/')[1]!,
    owner: fullName.split('/')[0]!,
    defaultBranch: 'main',
    private: false,
    installationId: 1,
    pushedAt,
  });
  const repos = [
    repo('acme/old-agent', '2026-01-01T00:00:00Z'),
    repo('acme/web', '2026-11-01T00:00:00Z'),
    repo('acme/never-pushed-agent', null),
    repo('acme/Agent-New', '2026-10-01T00:00:00Z'),
  ];

  it('keeps names containing the query case-insensitively, most recently pushed first', () => {
    expect(narrowRepos(repos, ' AGENT ').map(r => r.fullName)).toEqual([
      'acme/Agent-New',
      'acme/old-agent',
      'acme/never-pushed-agent',
    ]);
  });

  it('returns only the most recent repositories up to the limit', () => {
    expect(narrowRepos(repos, '', 2).map(r => r.fullName)).toEqual(['acme/web', 'acme/Agent-New']);
  });
});

describe('GithubIntegration constructor', () => {
  it('isolates frozen event handlers between installations and caller mutations', () => {
    const handler = vi.fn();
    const rules = { issueOpened: handler, issueClosed: null };
    const first = new GithubIntegration({ ...validConfig(), rules });
    rules.issueOpened = vi.fn();
    const second = new GithubIntegration(validConfig());
    expect(first.rules.issueOpened).toBe(handler);
    expect(first.rules.issueClosed).toBeNull();
    expect(second.rules.issueOpened).not.toBe(handler);
    expect(second.rules.issueClosed).toBeTypeOf('function');
    expect(Object.isFrozen(first.rules)).toBe(true);
    expect(first.rules).not.toBe(second.rules);
  });

  it('rejects invalid event overrides at construction', () => {
    // @ts-expect-error Verify JavaScript configuration validation.
    expect(() => new GithubIntegration({ ...validConfig(), rules: { issueOpened: false } })).toThrow();
  });
  it('constructs from a full config', () => {
    const github = new GithubIntegration(validConfig());
    expect(github.id).toBe('github');
    expect(github.requiresStableStateSigner).toBe(true);
    expect(github.slug).toBe('test-app');
    expect(github.webhookSecret).toBe('hook-secret');
  });

  it('matches its App comment author case-insensitively', () => {
    const github = new GithubIntegration(validConfig());
    expect(github.isFactoryCommentAuthor('TEST-APP[bot]')).toBe(true);
    expect(github.isFactoryCommentAuthor('person')).toBe(false);
  });

  it('throws listing every missing required field', () => {
    expect(() => new GithubIntegration({ ...validConfig(), appId: '', slug: '' })).toThrow(/appId, slug/);
  });

  it('treats an empty webhook secret as unconfigured', () => {
    const github = new GithubIntegration({ ...validConfig(), webhookSecret: '' });
    expect(github.webhookSecret).toBeUndefined();
  });

  it('normalizes an \\n-escaped private key at construction', () => {
    const escaped = pem.replace(/\n/g, '\\n');
    expect(() => new GithubIntegration({ ...validConfig(), privateKey: escaped })).not.toThrow();
  });
});

describe('GithubIntegration collaborator permission', () => {
  it('reuses a resolved permission per installation, repo, and login; failures are retried', async () => {
    const github = new GithubIntegration(validConfig());
    const getCollaboratorPermissionLevel = vi
      .fn()
      .mockResolvedValueOnce({ data: { permission: 'write' } })
      .mockRejectedValueOnce(new Error('rate limited'))
      .mockResolvedValueOnce({ data: { permission: 'read' } });
    vi.spyOn(github, 'getInstallationOctokit').mockReturnValue({
      repos: { getCollaboratorPermissionLevel },
    } as any);

    await expect(github.getRepositoryCollaboratorPermission(7, 'acme/app', 'Grace')).resolves.toBe('write');
    await expect(github.getRepositoryCollaboratorPermission(7, 'acme/app', 'grace')).resolves.toBe('write');
    expect(getCollaboratorPermissionLevel).toHaveBeenCalledTimes(1);

    await expect(github.getRepositoryCollaboratorPermission(7, 'acme/app', 'hank')).resolves.toBeUndefined();
    await expect(github.getRepositoryCollaboratorPermission(7, 'acme/app', 'hank')).resolves.toBe('read');
    expect(getCollaboratorPermissionLevel).toHaveBeenCalledTimes(3);

    // The entry expires: a lookup after the TTL goes back to GitHub.
    vi.useFakeTimers();
    try {
      vi.advanceTimersByTime(31 * 60_000);
      getCollaboratorPermissionLevel.mockResolvedValueOnce({ data: { permission: 'none' } });
      await expect(github.getRepositoryCollaboratorPermission(7, 'acme/app', 'grace')).resolves.toBe('none');
      expect(getCollaboratorPermissionLevel).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }

    // A different installation is a different token and a different answer.
    await github.getRepositoryCollaboratorPermission(8, 'acme/app', 'grace');
    expect(getCollaboratorPermissionLevel).toHaveBeenCalledTimes(5);
  });
});

describe('GithubIntegration installation Octokit', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** Stubbed GitHub API: counts token mints and answers 401 for revoked tokens. */
  function stubGithubApi() {
    const revoked = new Set<string>();
    const minted: string[] = [];
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/app/installations/7/access_tokens')) {
          const token = `ghs_${minted.length + 1}`;
          minted.push(token);
          return json(201, {
            token,
            expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
            permissions: { metadata: 'read' },
            repository_selection: 'all',
          });
        }
        const token = new Headers(init?.headers).get('authorization')?.replace(/^token /, '') ?? '';
        if (revoked.has(token)) return json(401, { message: 'Bad credentials' });
        return json(200, { total_count: 0, repositories: [] });
      }),
    );
    return { minted, revoked };
  }

  it('reuses one client and token across calls for the same installation', async () => {
    const { minted } = stubGithubApi();
    const github = new GithubIntegration(validConfig());

    await github.getInstallationOctokit(7).apps.listReposAccessibleToInstallation();
    await github.getInstallationOctokit(7).apps.listReposAccessibleToInstallation();

    expect(github.getInstallationOctokit(7)).toBe(github.getInstallationOctokit(7));
    expect(minted).toEqual(['ghs_1']);
  });

  it('mints a fresh token after GitHub rejects the cached one', async () => {
    const { minted, revoked } = stubGithubApi();
    const github = new GithubIntegration(validConfig());
    await github.getInstallationOctokit(7).apps.listReposAccessibleToInstallation();

    // Past auth-app's 5 s replication retry window, so the 401 surfaces.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 10_000 });
    revoked.add('ghs_1');
    await expect(github.getInstallationOctokit(7).apps.listReposAccessibleToInstallation()).rejects.toMatchObject({
      status: 401,
    });

    await github.getInstallationOctokit(7).apps.listReposAccessibleToInstallation();
    expect(minted).toEqual(['ghs_1', 'ghs_2']);
  });
});

describe('GithubIntegration.getInstallationRepo', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubRepoApi() {
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const repoRequests: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/app/installations/7/access_tokens')) {
          return json(201, {
            token: 'ghs_1',
            expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
            permissions: { metadata: 'read' },
            repository_selection: 'all',
          });
        }
        const path = new URL(url).pathname;
        repoRequests.push(path);
        const repo = (fullName: string, isPrivate: boolean) => {
          const [owner, name] = fullName.split('/');
          return json(200, {
            id: 456,
            full_name: fullName,
            name,
            owner: { login: owner },
            default_branch: 'main',
            private: isPrivate,
          });
        };
        // Installation 7 was granted acme/api only; acme/public is public but outside the grant,
        // and other/public belongs to a different installation.
        if (path === '/repos/acme/api/installation') return json(200, { id: 7 });
        if (path === '/repos/other/public/installation') return json(200, { id: 9 });
        if (path === '/repos/acme/boom/installation') return json(200, { id: 7 });
        if (path.endsWith('/installation')) return json(404, { message: 'Not Found' });
        if (path === '/repos/acme/api') return repo('acme/api', true);
        if (path === '/repos/acme/public') return repo('acme/public', false);
        if (path === '/repos/other/public') return repo('other/public', false);
        if (path === '/repos/acme/gone') return json(404, { message: 'Not Found' });
        return json(500, { message: 'Server Error' });
      }),
    );
    return repoRequests;
  }

  it('reads one repository and its installation in a single round trip', async () => {
    const repoRequests = stubRepoApi();
    const github = new GithubIntegration(validConfig());

    await expect(github.getInstallationRepo(7, 'acme/api')).resolves.toEqual({
      id: 456,
      fullName: 'acme/api',
      name: 'api',
      owner: 'acme',
      defaultBranch: 'main',
      private: true,
      installationId: 7,
    });
    expect(repoRequests.sort()).toEqual(['/repos/acme/api', '/repos/acme/api/installation']);
  });

  it('returns null for a public repository the installation was not granted', async () => {
    stubRepoApi();
    const github = new GithubIntegration(validConfig());

    await expect(github.getInstallationRepo(7, 'acme/public')).resolves.toBeNull();
    await expect(github.getInstallationRepo(7, 'other/public')).resolves.toBeNull();
  });

  it('returns null when the installation cannot see the repository, and throws on upstream failures', async () => {
    stubRepoApi();
    const github = new GithubIntegration(validConfig());

    await expect(github.getInstallationRepo(7, 'acme/gone')).resolves.toBeNull();
    await expect(github.getInstallationRepo(7, 'acme/boom')).rejects.toMatchObject({ status: 500 });
  });
});

describe('GithubIntegration collaborator permission coalescing', () => {
  it('shares one in-flight request between overlapping lookups for the same login', async () => {
    const github = new GithubIntegration(validConfig());
    let release!: (value: { data: { permission: string } }) => void;
    const getCollaboratorPermissionLevel = vi.fn(() => new Promise(resolve => (release = resolve)));
    vi.spyOn(github, 'getInstallationOctokit').mockReturnValue({
      repos: { getCollaboratorPermissionLevel },
    } as any);

    const first = github.getRepositoryCollaboratorPermission(7, 'acme/app', 'grace');
    const second = github.getRepositoryCollaboratorPermission(7, 'acme/app', 'grace');
    expect(getCollaboratorPermissionLevel).toHaveBeenCalledTimes(1);
    release({ data: { permission: 'write' } });
    await expect(Promise.all([first, second])).resolves.toEqual(['write', 'write']);
    expect(getCollaboratorPermissionLevel).toHaveBeenCalledTimes(1);
  });
});

describe('GithubIntegration collaborator permission cancellation', () => {
  it("keeps a coalesced lookup alive for other callers when one caller's signal aborts", async () => {
    const github = new GithubIntegration(validConfig());
    let release!: (value: { data: { permission: string } }) => void;
    const getCollaboratorPermissionLevel = vi.fn(() => new Promise(resolve => (release = resolve)));
    vi.spyOn(github, 'getInstallationOctokit').mockReturnValue({
      repos: { getCollaboratorPermissionLevel },
    } as any);
    const aborter = new AbortController();

    const aborted = github.getRepositoryCollaboratorPermission(7, 'acme/app', 'grace', aborter.signal);
    const patient = github.getRepositoryCollaboratorPermission(7, 'acme/app', 'grace');
    aborter.abort();
    await expect(aborted).resolves.toBeUndefined();

    release({ data: { permission: 'write' } });
    await expect(patient).resolves.toBe('write');
    expect(getCollaboratorPermissionLevel).toHaveBeenCalledTimes(1);
    const [request] = getCollaboratorPermissionLevel.mock.calls[0] as unknown as [{ request: { signal: AbortSignal } }];
    expect(request.request.signal).not.toBe(aborter.signal);
    expect(request.request.signal.aborted).toBe(false);
  });
});

describe('GithubIntegration triage comment upsert', () => {
  it('updates the oldest Factory marker across pages and ignores human marker comments', async () => {
    const github = new GithubIntegration(validConfig());
    const listComments = vi
      .fn()
      .mockResolvedValueOnce({
        data: [
          {
            id: 20,
            body: '<!-- mastra-factory-triage --> human quote',
            user: { login: 'person' },
            html_url: 'https://github.com/acme/app/issues/7#issuecomment-20',
          },
          {
            id: 30,
            body: '<!-- mastra-factory-triage --> newer',
            user: { login: 'test-app[bot]' },
            html_url: 'https://github.com/acme/app/issues/7#issuecomment-30',
          },
          ...Array.from({ length: 98 }, (_, index) => ({
            id: 100 + index,
            body: 'unmarked',
            user: { login: 'person' },
            html_url: `https://github.com/acme/app/issues/7#issuecomment-${100 + index}`,
          })),
        ],
      })
      .mockResolvedValueOnce({
        data: [
          {
            id: 10,
            body: '<!-- mastra-factory-triage --> oldest',
            user: { login: 'TEST-APP[bot]' },
            html_url: 'https://github.com/acme/app/issues/7#issuecomment-10',
          },
        ],
      });
    const updateComment = vi.fn(async () => ({
      data: { id: 10, html_url: 'https://github.com/acme/app/issues/7#issuecomment-10' },
    }));
    const createComment = vi.fn();
    vi.spyOn(github, 'getInstallationOctokit').mockReturnValue({
      issues: { listComments, updateComment, createComment },
    } as any);

    await expect(
      github.upsertFactoryTriageComment({
        installationId: 7,
        repository: 'acme/app',
        issueNumber: 7,
        body: '<!-- mastra-factory-triage -->\nFinal',
      }),
    ).resolves.toEqual({
      action: 'updated',
      commentId: '10',
      url: 'https://github.com/acme/app/issues/7#issuecomment-10',
    });

    expect(listComments).toHaveBeenNthCalledWith(1, {
      owner: 'acme',
      repo: 'app',
      issue_number: 7,
      per_page: 100,
      page: 1,
    });
    expect(listComments).toHaveBeenNthCalledWith(2, {
      owner: 'acme',
      repo: 'app',
      issue_number: 7,
      per_page: 100,
      page: 2,
    });
    expect(updateComment).toHaveBeenCalledWith({
      owner: 'acme',
      repo: 'app',
      comment_id: 10,
      body: '<!-- mastra-factory-triage -->\nFinal',
    });
    expect(createComment).not.toHaveBeenCalled();
  });

  it('creates a marker comment when no Factory-authored marker exists', async () => {
    const github = new GithubIntegration(validConfig());
    const listComments = vi.fn(async () => ({
      data: [{ id: 9, body: '<!-- mastra-factory-triage --> quoted', user: { login: 'person' } }],
    }));
    const createComment = vi.fn(async () => ({
      data: { id: 42, html_url: 'https://github.com/acme/app/issues/7#issuecomment-42' },
    }));
    const updateComment = vi.fn();
    vi.spyOn(github, 'getInstallationOctokit').mockReturnValue({
      issues: { listComments, updateComment, createComment },
    } as any);

    await expect(
      github.upsertFactoryTriageComment({
        installationId: 7,
        repository: 'acme/app',
        issueNumber: 7,
        body: '<!-- mastra-factory-triage -->\nPending',
      }),
    ).resolves.toEqual({
      action: 'created',
      commentId: '42',
      url: 'https://github.com/acme/app/issues/7#issuecomment-42',
    });
    expect(createComment).toHaveBeenCalledWith({
      owner: 'acme',
      repo: 'app',
      issue_number: 7,
      body: '<!-- mastra-factory-triage -->\nPending',
    });
    expect(updateComment).not.toHaveBeenCalled();
  });
});

describe('GithubIntegration capability surface', () => {
  it('normalizes GitHub issues through the shared Intake contract', async () => {
    const github = new GithubIntegration(validConfig());
    const listForRepo = vi.fn(async () => ({
      data: [
        {
          number: 12,
          title: 'Fix intake',
          html_url: 'https://github.com/acme/app/issues/12',
          user: { login: 'ada' },
          labels: [{ name: 'bug' }],
          comments: 3,
          created_at: '2026-07-01T00:00:00Z',
          updated_at: '2026-07-02T00:00:00Z',
        },
      ],
    }));
    vi.spyOn(github, 'getInstallationOctokit').mockReturnValue({ issues: { listForRepo } } as any);

    await expect(
      github.intake.listIssues({
        connection: { type: 'app-installation', installationId: 7 },
        sourceIds: ['acme/app'],
        labels: ['bug', 'urgent'],
      }),
    ).resolves.toEqual({
      issues: [
        expect.objectContaining({
          id: '12',
          identifier: '#12',
          source: 'acme/app',
          state: 'open',
          labels: ['bug'],
          commentCount: 3,
        }),
      ],
      nextCursor: null,
    });
    expect(listForRepo).toHaveBeenCalledWith(expect.objectContaining({ labels: 'bug,urgent' }));
  });

  it('fetches issue details and creates comments through the shared Intake contract', async () => {
    const github = new GithubIntegration(validConfig());
    const get = vi.fn(async () => ({
      data: {
        number: 12,
        title: 'Fix intake',
        html_url: 'https://github.com/acme/app/issues/12',
        user: { login: 'ada' },
        state: 'open',
        assignee: null,
        labels: [{ name: 'bug' }],
        comments: 1,
        body: 'Issue body',
        created_at: '2026-07-01T00:00:00Z',
        updated_at: '2026-07-02T00:00:00Z',
      },
    }));
    const createComment = vi.fn(async () => ({
      data: { id: 99, html_url: 'https://github.com/acme/app/issues/12#issuecomment-99' },
    }));
    const paginate = vi.fn(async () => [
      { user: { login: 'grace' }, body: 'Looking now', created_at: '2026-07-03T00:00:00Z' },
    ]);
    vi.spyOn(github, 'getInstallationOctokit').mockReturnValue({
      issues: { get, listComments: vi.fn(), createComment },
      paginate,
    } as any);
    const connection = { type: 'app-installation' as const, installationId: 7 };

    await expect(github.intake.getIssue({ connection, sourceId: 'acme/app', issueId: '12' })).resolves.toMatchObject({
      description: 'Issue body',
      comments: [{ author: 'grace', body: 'Looking now' }],
    });
    await expect(
      github.intake.createComment({ connection, sourceId: 'acme/app', issueId: '12', body: 'Done' }),
    ).resolves.toEqual({ id: '99', url: 'https://github.com/acme/app/issues/12#issuecomment-99' });
  });

  it('maps byType stateTypes to open/closed and updates the GitHub issue', async () => {
    const github = new GithubIntegration(validConfig());
    const get = vi.fn(async () => ({ data: { number: 12, pull_request: null } }));
    const update = vi.fn(async () => ({
      data: {
        number: 12,
        title: 'Fix intake',
        html_url: 'https://github.com/acme/app/issues/12',
        user: { login: 'ada' },
        state: 'closed',
        assignee: null,
        labels: [] as string[],
        comments: 0,
        created_at: '2026-07-01T00:00:00Z',
        updated_at: '2026-07-02T00:00:00Z',
      },
    }));
    vi.spyOn(github, 'getInstallationOctokit').mockReturnValue({ issues: { get, update } } as any);
    const connection = { type: 'app-installation' as const, installationId: 7 };

    await expect(
      github.intake.updateIssue({
        connection,
        sourceId: 'acme/app',
        issueId: '12',
        state: { kind: 'byType', stateType: 'completed' },
      }),
    ).resolves.toMatchObject({ id: '12', state: 'closed' });
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ state: 'closed', state_reason: 'completed', issue_number: 12 }),
    );
  });

  it('sets state_reason=not_planned when the target is canceled', async () => {
    const github = new GithubIntegration(validConfig());
    const get = vi.fn(async () => ({ data: { number: 12, pull_request: null } }));
    const update = vi.fn(async () => ({
      data: {
        number: 12,
        title: 'x',
        html_url: 'u',
        user: null,
        state: 'closed',
        assignee: null,
        labels: [] as string[],
        comments: 0,
        created_at: 'a',
        updated_at: 'b',
      },
    }));
    vi.spyOn(github, 'getInstallationOctokit').mockReturnValue({ issues: { get, update } } as any);

    await github.intake.updateIssue({
      connection: { type: 'app-installation', installationId: 7 },
      sourceId: 'acme/app',
      issueId: '12',
      state: { kind: 'byType', stateType: 'canceled' },
    });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ state: 'closed', state_reason: 'not_planned' }));
  });

  it('refuses to close a pull request through updateIssue', async () => {
    const github = new GithubIntegration(validConfig());
    const get = vi.fn(async () => ({ data: { number: 34, pull_request: { url: 'x' } } }));
    const update = vi.fn();
    vi.spyOn(github, 'getInstallationOctokit').mockReturnValue({ issues: { get, update } } as any);

    await expect(
      github.intake.updateIssue({
        connection: { type: 'app-installation', installationId: 7 },
        sourceId: 'acme/app',
        issueId: '34',
        state: { kind: 'byType', stateType: 'completed' },
      }),
    ).resolves.toBeNull();
    expect(update).not.toHaveBeenCalled();
  });

  it('ignores byName targets (GitHub has no custom states)', async () => {
    const github = new GithubIntegration(validConfig());
    const update = vi.fn();
    vi.spyOn(github, 'getInstallationOctokit').mockReturnValue({ issues: { get: vi.fn(), update } } as any);

    await expect(
      github.intake.updateIssue({
        connection: { type: 'app-installation', installationId: 7 },
        sourceId: 'acme/app',
        issueId: '12',
        state: { kind: 'byName', name: 'In Review' },
      }),
    ).resolves.toBeNull();
    expect(update).not.toHaveBeenCalled();
  });

  it('normalizes pull requests through the shared VersionControl contract', async () => {
    const github = new GithubIntegration(validConfig());
    const list = vi.fn(async () => ({ data: [pullRequestData()] }));
    vi.spyOn(github, 'getInstallationOctokit').mockReturnValue({ pulls: { list } } as any);

    await expect(
      github.versionControl.listPullRequests({
        connection: { type: 'app-installation', installationId: 7 },
        sourceId: 'acme/app',
      }),
    ).resolves.toEqual({
      pullRequests: [
        expect.objectContaining({ id: '34', baseBranch: 'main', headBranch: 'feat/intake', headSha: 'abc123' }),
      ],
      nextCursor: null,
    });
  });

  it('implements the full pull-request lifecycle through VersionControl', async () => {
    const github = new GithubIntegration(validConfig());
    const get = vi.fn(async () => ({ data: pullRequestData() }));
    const create = vi.fn(async () => ({ data: pullRequestData() }));
    const update = vi.fn(async () => ({ data: pullRequestData() }));
    const merge = vi.fn(async () => ({ data: { merged: true, message: 'merged', sha: 'merge-sha' } }));
    vi.spyOn(github, 'getInstallationOctokit').mockReturnValue({ pulls: { get, create, update, merge } } as any);
    const connection = { type: 'app-installation' as const, installationId: 7 };
    const ref = { connection, sourceId: 'acme/app', pullRequestId: '34' };

    await expect(github.versionControl.getPullRequest(ref)).resolves.toMatchObject({ id: '34', state: 'open' });
    await expect(
      github.versionControl.createPullRequest({
        connection,
        sourceId: 'acme/app',
        title: 'Ship intake',
        body: 'Ready to ship',
        baseBranch: 'main',
        headBranch: 'feat/intake',
        draft: true,
      }),
    ).resolves.toMatchObject({ id: '34' });
    await github.versionControl.updatePullRequest({ ...ref, title: 'Ship all intake', body: null });
    await github.versionControl.closePullRequest(ref);
    await expect(github.versionControl.mergePullRequest({ ...ref, method: 'squash' })).resolves.toEqual({
      merged: true,
      message: 'merged',
      sha: 'merge-sha',
    });

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ owner: 'acme', repo: 'app', base: 'main', head: 'feat/intake', draft: true }),
    );
    expect(update).toHaveBeenNthCalledWith(1, expect.objectContaining({ pull_number: 34, body: '' }));
    expect(update).toHaveBeenNthCalledWith(2, expect.objectContaining({ pull_number: 34, state: 'closed' }));
    expect(merge).toHaveBeenCalledWith(expect.objectContaining({ pull_number: 34, merge_method: 'squash' }));
  });

  it('authors a review with the user connection it is given, not the App', async () => {
    const github = new GithubIntegration(validConfig());
    const createReview = vi.fn(async () => ({
      data: {
        id: 55,
        html_url: 'https://github.com/acme/app/pull/34#pullrequestreview-55',
        body: 'LGTM',
        state: 'APPROVED',
        commit_id: 'abc123',
        submitted_at: '2026-01-01T00:00:00Z',
        user: { login: 'separate-reviewer', avatar_url: null, html_url: 'https://github.com/separate-reviewer' },
      },
    }));
    const getUserOctokit = vi
      .spyOn(github, 'getUserOctokit')
      .mockReturnValue({ pulls: { createReview } } as any);
    const getInstallationOctokit = vi.spyOn(github, 'getInstallationOctokit');

    await expect(
      github.versionControl.createReview({
        connection: { type: 'oauth', accessToken: 'ghp_reviewer' },
        sourceId: 'acme/app',
        pullRequestId: '34',
        event: 'approve',
        body: `Verdict: approve\nReviewed head: abc123\n`,
      }),
    ).resolves.toMatchObject({ id: '55', state: 'approved', author: 'separate-reviewer' });

    expect(getUserOctokit).toHaveBeenCalledWith('ghp_reviewer');
    expect(getInstallationOctokit).not.toHaveBeenCalled();
    expect(createReview).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: 'acme',
        repo: 'app',
        pull_number: 34,
        event: 'APPROVE',
        body: `Verdict: approve\nReviewed head: abc123\n`,
      }),
    );
  });

  it('still authors reviews as the App for an installation connection', async () => {
    const github = new GithubIntegration(validConfig());
    const createReview = vi.fn(async () => ({
      data: {
        id: 55,
        html_url: 'https://github.com/acme/app/pull/34#pullrequestreview-55',
        user: { login: 'factory-app[bot]' },
        body: 'Looks fine overall.',
        state: 'COMMENTED',
        commit_id: 'abc123',
        submitted_at: '2026-07-03T00:00:00Z',
      },
    }));
    const getInstallationOctokit = vi
      .spyOn(github, 'getInstallationOctokit')
      .mockReturnValue({ pulls: { createReview } } as any);
    const getUserOctokit = vi.spyOn(github, 'getUserOctokit');

    await expect(
      github.versionControl.createReview({
        connection: { type: 'app-installation', installationId: 7 },
        sourceId: 'acme/app',
        pullRequestId: '34',
        event: 'comment',
        body: 'Looks fine overall.',
      }),
    ).resolves.toMatchObject({ id: '55', state: 'commented' });

    expect(getInstallationOctokit).toHaveBeenCalledWith(7);
    expect(getUserOctokit).not.toHaveBeenCalled();
    expect(createReview).toHaveBeenCalledWith(
      expect.objectContaining({ owner: 'acme', repo: 'app', pull_number: 34, event: 'COMMENT' }),
    );
  });

  it('implements conversation and inline review comment CRUD through VersionControl', async () => {
    const github = new GithubIntegration(validConfig());
    const issueComment = commentData();
    const reviewComment = { ...commentData(), path: 'src/app.ts', line: 12, side: 'RIGHT', commit_id: 'abc123' };
    const issues = {
      listComments: vi.fn(async () => ({ data: [issueComment] })),
      createComment: vi.fn(async () => ({ data: issueComment })),
      updateComment: vi.fn(async () => ({ data: issueComment })),
      deleteComment: vi.fn(async () => undefined),
    };
    const pulls = {
      listReviewComments: vi.fn(async () => ({ data: [reviewComment] })),
      createReviewComment: vi.fn(async () => ({ data: reviewComment })),
      createReplyForReviewComment: vi.fn(async () => ({ data: { ...reviewComment, in_reply_to_id: 91 } })),
      updateReviewComment: vi.fn(async () => ({ data: reviewComment })),
      deleteReviewComment: vi.fn(async () => undefined),
    };
    vi.spyOn(github, 'getInstallationOctokit').mockReturnValue({ issues, pulls } as any);
    const connection = { type: 'app-installation' as const, installationId: 7 };
    const ref = { connection, sourceId: 'acme/app', pullRequestId: '34' };

    await expect(github.versionControl.listComments(ref)).resolves.toMatchObject({ comments: [{ id: '91' }] });
    await github.versionControl.createComment({ ...ref, body: 'Looks good' });
    await github.versionControl.updateComment({ connection, sourceId: 'acme/app', commentId: '91', body: 'Updated' });
    await github.versionControl.deleteComment({ connection, sourceId: 'acme/app', commentId: '91' });
    await expect(github.versionControl.listReviewComments(ref)).resolves.toMatchObject({
      comments: [{ id: '91', path: 'src/app.ts', line: 12, side: 'right' }],
    });
    await github.versionControl.createReviewComment({
      ...ref,
      body: 'Fix this',
      commitId: 'abc123',
      path: 'src/app.ts',
      line: 12,
      side: 'right',
    });
    await github.versionControl.createReviewComment({ ...ref, body: 'Agreed', replyToId: '91' });
    await github.versionControl.updateReviewComment({
      connection,
      sourceId: 'acme/app',
      commentId: '91',
      body: 'Updated',
    });
    await github.versionControl.deleteReviewComment({ connection, sourceId: 'acme/app', commentId: '91' });

    expect(pulls.createReviewComment).toHaveBeenCalledWith(
      expect.objectContaining({ pull_number: 34, commit_id: 'abc123', path: 'src/app.ts', line: 12, side: 'RIGHT' }),
    );
    expect(pulls.createReplyForReviewComment).toHaveBeenCalledWith(expect.objectContaining({ comment_id: 91 }));
  });

  describe('resolveReviewThread', () => {
    const connection = { type: 'app-installation' as const, installationId: 7 };
    const reviewCommentLookup = (pullNumber = 34) =>
      vi.fn(async () => ({
        data: { id: 91, pull_request_url: `https://api.github.com/repos/acme/app/pulls/${pullNumber}` },
      }));
    const page = (hasNextPage: boolean, endCursor: string | null = null) => ({ hasNextPage, endCursor });
    const thread = (id: string, commentIds: Array<number | string>, comments = page(false)) => ({
      id,
      comments: { nodes: commentIds.map(commentId => ({ fullDatabaseId: String(commentId) })), pageInfo: comments },
    });
    const threadsPage = (threads: ReturnType<typeof thread>[], pageInfo = page(false)) => ({
      repository: { pullRequest: { reviewThreads: { nodes: threads, pageInfo } } },
    });

    function setup(graphql: ReturnType<typeof vi.fn>, getReviewComment = reviewCommentLookup()) {
      const github = new GithubIntegration(validConfig());
      vi.spyOn(github, 'getInstallationOctokit').mockReturnValue({ pulls: { getReviewComment }, graphql } as any);
      return { github, graphql, getReviewComment };
    }

    it('finds the thread of a reply on a later page and resolves it', async () => {
      const graphql = vi
        .fn()
        .mockResolvedValueOnce(threadsPage([thread('T1', [10, 11])], page(true, 'threads-1')))
        .mockResolvedValueOnce(threadsPage([thread('T2', [80, 91])]))
        .mockResolvedValueOnce({ resolveReviewThread: { thread: { id: 'T2' } } });
      const { github, getReviewComment } = setup(graphql);

      await github.versionControl.resolveReviewThread!({
        connection,
        sourceId: 'acme/app',
        commentId: '91',
        resolved: true,
      });

      expect(getReviewComment).toHaveBeenCalledWith({ owner: 'acme', repo: 'app', comment_id: 91 });
      expect(graphql).toHaveBeenNthCalledWith(
        1,
        expect.stringContaining('reviewThreads'),
        expect.objectContaining({ owner: 'acme', repo: 'app', number: 34, cursor: null }),
      );
      expect(graphql).toHaveBeenNthCalledWith(
        2,
        expect.stringContaining('reviewThreads'),
        expect.objectContaining({ cursor: 'threads-1' }),
      );
      expect(graphql).toHaveBeenNthCalledWith(3, expect.stringContaining('resolveReviewThread('), {
        threadId: 'T2',
      });
      expect(graphql).toHaveBeenCalledTimes(3);
    });

    it('pages through the comments of a long thread and unresolves it', async () => {
      const graphql = vi
        .fn()
        .mockResolvedValueOnce(threadsPage([thread('T1', [10], page(true, 'comments-1')), thread('T2', [20])]))
        .mockResolvedValueOnce({
          node: { comments: { nodes: [{ fullDatabaseId: '12' }], pageInfo: page(true, 'comments-2') } },
        })
        .mockResolvedValueOnce({ node: { comments: { nodes: [{ fullDatabaseId: '91' }], pageInfo: page(false) } } })
        .mockResolvedValueOnce({ unresolveReviewThread: { thread: { id: 'T1' } } });
      const { github } = setup(graphql);

      await github.versionControl.resolveReviewThread!({
        connection,
        sourceId: 'acme/app',
        commentId: '91',
        resolved: false,
      });

      expect(graphql).toHaveBeenNthCalledWith(
        2,
        expect.stringContaining('PullRequestReviewThread'),
        expect.objectContaining({ threadId: 'T1', cursor: 'comments-1' }),
      );
      expect(graphql).toHaveBeenNthCalledWith(
        3,
        expect.stringContaining('PullRequestReviewThread'),
        expect.objectContaining({ threadId: 'T1', cursor: 'comments-2' }),
      );
      expect(graphql).toHaveBeenNthCalledWith(4, expect.stringContaining('unresolveReviewThread('), {
        threadId: 'T1',
      });
    });

    it('checks every thread on a page before paging the comments of long threads', async () => {
      const graphql = vi
        .fn()
        .mockResolvedValueOnce(threadsPage([thread('T1', [10], page(true, 'comments-1')), thread('T2', [91])]))
        .mockResolvedValueOnce({ resolveReviewThread: { thread: { id: 'T2' } } });
      const { github } = setup(graphql);

      await github.versionControl.resolveReviewThread!({
        connection,
        sourceId: 'acme/app',
        commentId: '91',
        resolved: true,
      });

      expect(graphql).toHaveBeenCalledTimes(2);
      expect(graphql).toHaveBeenLastCalledWith(expect.stringContaining('resolveReviewThread('), { threadId: 'T2' });
    });

    it('matches comment ids above the 32-bit GraphQL Int range', async () => {
      const graphql = vi
        .fn()
        .mockResolvedValueOnce(threadsPage([thread('T1', ['3000000000'])]))
        .mockResolvedValueOnce({ resolveReviewThread: { thread: { id: 'T1' } } });
      const getReviewComment = vi.fn(async () => ({
        data: { id: 3000000000, pull_request_url: 'https://api.github.com/repos/acme/app/pulls/34' },
      }));
      const { github } = setup(graphql, getReviewComment);

      await github.versionControl.resolveReviewThread!({
        connection,
        sourceId: 'acme/app',
        commentId: '3000000000',
        resolved: true,
      });

      expect(graphql).toHaveBeenNthCalledWith(1, expect.stringContaining('fullDatabaseId'), expect.anything());
      expect(graphql).toHaveBeenLastCalledWith(expect.stringContaining('resolveReviewThread('), { threadId: 'T1' });
    });

    it('explains what to do when no thread holds the comment', async () => {
      const graphql = vi.fn().mockResolvedValueOnce(threadsPage([thread('T1', [10])]));
      const { github } = setup(graphql);

      await expect(
        github.versionControl.resolveReviewThread!({
          connection,
          sourceId: 'acme/app',
          commentId: '91',
          resolved: true,
        }),
      ).rejects.toThrow(
        'GitHub review comment 91 on pull request #34 is not part of a published review thread, so there is no thread to resolve.',
      );
      expect(graphql).toHaveBeenCalledTimes(1);
    });

    it('explains what to do when the comment does not exist', async () => {
      const graphql = vi.fn();
      const getReviewComment = vi.fn(async () => {
        throw Object.assign(new Error('Not Found'), { status: 404 });
      });
      const { github } = setup(graphql, getReviewComment);

      await expect(
        github.versionControl.resolveReviewThread!({
          connection,
          sourceId: 'acme/app',
          commentId: '91',
          resolved: true,
        }),
      ).rejects.toThrow('GitHub review comment 91 was not found in acme/app.');
      expect(graphql).not.toHaveBeenCalled();
    });

    it('surfaces GitHub permission errors unchanged', async () => {
      const forbidden = new Error('Resource not accessible by integration');
      const graphql = vi
        .fn()
        .mockResolvedValueOnce(threadsPage([thread('T1', [91])]))
        .mockRejectedValueOnce(forbidden);
      const { github } = setup(graphql);

      await expect(
        github.versionControl.resolveReviewThread!({
          connection,
          sourceId: 'acme/app',
          commentId: '91',
          resolved: true,
        }),
      ).rejects.toBe(forbidden);
    });
  });

  it('implements reviews and reviewer requests through VersionControl', async () => {
    const github = new GithubIntegration(validConfig());
    const review = {
      id: 55,
      html_url: 'https://github.com/acme/app/pull/34#pullrequestreview-55',
      user: { login: 'grace' },
      body: 'Approved',
      state: 'APPROVED',
      commit_id: 'abc123',
      submitted_at: '2026-07-03T00:00:00Z',
    };
    const pulls = {
      listReviews: vi.fn(async () => ({ data: [review] })),
      getReview: vi.fn(async () => ({ data: review })),
      createReview: vi.fn(async () => ({ data: review })),
      updateReview: vi.fn(async () => ({ data: { ...review, state: 'PENDING' } })),
      submitReview: vi.fn(async () => ({ data: review })),
      dismissReview: vi.fn(async () => ({ data: { ...review, state: 'DISMISSED' } })),
      deletePendingReview: vi.fn(async () => undefined),
      listRequestedReviewers: vi.fn(async () => ({ data: { users: [{ login: 'grace' }], teams: [{ slug: 'core' }] } })),
      requestReviewers: vi.fn(async () => ({
        data: { requested_reviewers: [{ login: 'grace' }], requested_teams: [{ slug: 'core' }] },
      })),
      removeRequestedReviewers: vi.fn(async () => ({ data: { requested_reviewers: [], requested_teams: [] } })),
    };
    vi.spyOn(github, 'getInstallationOctokit').mockReturnValue({ pulls } as any);
    const connection = { type: 'app-installation' as const, installationId: 7 };
    const ref = { connection, sourceId: 'acme/app', pullRequestId: '34' };

    await expect(github.versionControl.listReviews(ref)).resolves.toMatchObject({ reviews: [{ state: 'approved' }] });
    await expect(github.versionControl.getReview({ ...ref, reviewId: '55' })).resolves.toMatchObject({ id: '55' });
    await github.versionControl.createReview({ ...ref, body: 'Approved', event: 'approve' });
    await github.versionControl.updateReview({ ...ref, reviewId: '55', body: 'Pending update' });
    await github.versionControl.submitReview({ ...ref, reviewId: '55', body: 'Approved', event: 'approve' });
    await github.versionControl.dismissReview({ ...ref, reviewId: '55', message: 'Superseded' });
    await github.versionControl.deletePendingReview({ ...ref, reviewId: '55' });
    await expect(github.versionControl.listRequestedReviewers(ref)).resolves.toEqual({
      users: ['grace'],
      teams: ['core'],
    });
    await expect(
      github.versionControl.requestReviewers({ ...ref, users: ['grace'], teams: ['core'] }),
    ).resolves.toEqual({
      users: ['grace'],
      teams: ['core'],
    });
    await expect(github.versionControl.removeRequestedReviewers({ ...ref, users: ['grace'] })).resolves.toEqual({
      users: [],
      teams: [],
    });

    expect(pulls.createReview).toHaveBeenCalledWith(expect.objectContaining({ event: 'APPROVE' }));
    expect(pulls.dismissReview).toHaveBeenCalledWith(expect.objectContaining({ review_id: 55 }));
  });
});

describe('GithubIntegration FactoryIntegration surface', () => {
  it('routes() returns the GitHub HTTP surface as ApiRoute[]', async () => {
    const { integrations, sourceControl, projects, intake } = await createFactoryStorageForTests();
    const github = new GithubIntegration(validConfig());
    const routes = github.routes({
      auth: fakeRouteAuth(),
      // Only presence is read here (`!!sandbox` gates route mounting); the
      // callback is never invoked by this test.
      sandbox: (() => ({})) as never,
      stateSigner: createStateSigner('secret'),
      storage: {
        generic: integrations.forIntegration(github.id),
        sourceControl: sourceControl.forIntegration(github.id),
        projects,
        intake,
      },
    });
    expect(routes.length).toBeGreaterThan(0);
    for (const route of routes) {
      expect(route.path).toMatch(/^\/(web|auth)\/github\/|^\/web\/user-sessions\//);
    }
  });

  it('registers provider installations and repositories through its version-control capability', async () => {
    const { sourceControl } = await createFactoryStorageForTests();
    const github = new GithubIntegration(validConfig());
    github.versionControl.initialize({ storage: sourceControl.forIntegration(github.id) });

    const installation = await github.versionControl.registerInstallation({
      orgId: 'org-1',
      userId: 'user-1',
      installation: { externalId: '42', accountName: 'octo', accountType: 'Organization' },
    });
    const [repository] = await github.versionControl.registerRepositories({
      orgId: 'org-1',
      installationId: installation.id,
      repositories: [{ externalId: '101', slug: 'octo/widgets', defaultBranch: 'main' }],
    });

    expect(repository).toMatchObject({
      installationId: installation.id,
      externalId: '101',
      slug: 'octo/widgets',
      defaultBranch: 'main',
    });
    await expect(github.intake.listSources({ orgId: 'org-1', userId: 'user-1' })).resolves.toEqual([
      {
        id: repository!.id,
        name: 'octo/widgets',
        type: 'repository',
        metadata: { defaultBranch: 'main' },
      },
    ]);
  });

  describe('getRepositoriesAccess', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    async function createGithubWithRepos() {
      const { sourceControl } = await createFactoryStorageForTests();
      const github = new GithubIntegration(validConfig());
      github.versionControl.initialize({ storage: sourceControl.forIntegration(github.id) });
      const register = async (externalId: string, repositories: Array<{ externalId: string; slug: string }>) => {
        const installation = await github.versionControl.registerInstallation({
          orgId: 'org-1',
          userId: 'user-1',
          installation: { externalId, accountName: 'octo', accountType: 'Organization' },
        });
        return github.versionControl.registerRepositories({
          orgId: 'org-1',
          installationId: installation.id,
          repositories: repositories.map(repository => ({ ...repository, defaultBranch: 'main' })),
        });
      };
      const [widgets, gadgets] = await register('42', [
        { externalId: '101', slug: 'octo/widgets' },
        { externalId: '102', slug: 'octo/gadgets' },
      ]);
      const [elsewhere] = await register('43', [{ externalId: '201', slug: 'other/elsewhere' }]);
      // GitHub's token endpoint, stubbed at the wire: records which repositories each token was scoped to.
      const mints: Array<{ url: string; repositories?: string[] }> = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) => {
          const body = init?.body ? JSON.parse(String(init.body)) : {};
          mints.push({ url, repositories: body.repositories });
          return new Response(
            JSON.stringify({
              token: `ghs_${mints.length}`,
              expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
              permissions: { contents: 'write' },
              repository_selection: 'selected',
            }),
            { status: 201, headers: { 'content-type': 'application/json' } },
          );
        }),
      );
      return { github, widgets: widgets!, gadgets: gadgets!, elsewhere: elsewhere!, mints };
    }

    it('mints one token scoped to every repository of a multi-repository environment', async () => {
      const { github, widgets, gadgets, mints } = await createGithubWithRepos();

      const access = await github.versionControl.getRepositoriesAccess!({
        orgId: 'org-1',
        repositoryIds: [widgets.id, gadgets.id, widgets.id],
      });

      expect(mints).toEqual([
        {
          url: expect.stringMatching(/\/app\/installations\/42\/access_tokens$/),
          repositories: ['widgets', 'gadgets'],
        },
      ]);
      const authorization = { scheme: 'bearer', token: 'ghs_1' };
      expect(access).toEqual({
        cloneUrl: 'https://github.com/octo/widgets.git',
        authorization,
        repositories: {
          [widgets.id]: { cloneUrl: 'https://github.com/octo/widgets.git', authorization },
          [gadgets.id]: { cloneUrl: 'https://github.com/octo/gadgets.git', authorization },
        },
      });
    });

    it('declines a set that spans installations so the caller falls back to per-repository tokens', async () => {
      const { github, widgets, elsewhere, mints } = await createGithubWithRepos();

      await expect(
        github.versionControl.getRepositoriesAccess!({ orgId: 'org-1', repositoryIds: [widgets.id, elsewhere.id] }),
      ).resolves.toBeUndefined();
      await expect(
        github.versionControl.getRepositoriesAccess!({ orgId: 'org-1', repositoryIds: [] }),
      ).resolves.toBeUndefined();
      expect(mints).toEqual([]);
    });
  });

  it('diagnostics() exposes only non-secret config', () => {
    const github = new GithubIntegration(validConfig());
    expect(github.diagnostics()).toEqual({ slug: 'test-app', webhookSecretConfigured: true });
  });

  describe('resolveIntakeDispatch', () => {
    async function createGithubWithRepo() {
      const { sourceControl } = await createFactoryStorageForTests();
      const github = new GithubIntegration(validConfig());
      github.versionControl.initialize({ storage: sourceControl.forIntegration(github.id) });
      const installation = await github.versionControl.registerInstallation({
        orgId: 'org-1',
        userId: 'user-1',
        installation: { externalId: '42', accountName: 'octo', accountType: 'Organization' },
      });
      await github.versionControl.registerRepositories({
        orgId: 'org-1',
        installationId: installation.id,
        repositories: [{ externalId: '101', slug: 'octo/widgets', defaultBranch: 'main' }],
      });
      return github;
    }

    it('derives the target from the stored external source locator', async () => {
      const github = await createGithubWithRepo();
      await expect(
        github.intake.resolveIntakeDispatch!({
          orgId: 'org-1',
          externalSource: { type: 'issue', externalId: '101:7' },
        }),
      ).resolves.toEqual({
        connection: { type: 'app-installation', installationId: 42 },
        sourceId: 'octo/widgets',
        issueId: '7',
      });
    });

    it('supports legacy locators that still identify the repository and issue', async () => {
      const github = await createGithubWithRepo();
      await expect(
        github.intake.resolveIntakeDispatch!({
          orgId: 'org-1',
          externalSource: { type: 'issue', externalId: 'github:101:issue:11' },
        }),
      ).resolves.toMatchObject({ sourceId: 'octo/widgets', issueId: '11' });
      await expect(
        github.intake.resolveIntakeDispatch!({
          orgId: 'org-1',
          externalSource: { type: 'issue', externalId: '101:13' },
        }),
      ).resolves.toMatchObject({ sourceId: 'octo/widgets', issueId: '13' });
    });

    it('returns null when the repository or issue number cannot be derived', async () => {
      const github = await createGithubWithRepo();
      await expect(
        github.intake.resolveIntakeDispatch!({
          orgId: 'org-1',
          externalSource: { type: 'issue', externalId: '999:7' },
        }),
      ).resolves.toBeNull();
      await expect(
        github.intake.resolveIntakeDispatch!({
          orgId: 'org-1',
          externalSource: { type: 'issue', externalId: 'not-a-known-format' },
        }),
      ).resolves.toBeNull();
    });
  });
});

describe('GithubIntegration merge reconciler', () => {
  it('maps a merged pull request to a closed reconcile state', async () => {
    const github = new GithubIntegration(validConfig());
    const get = vi.fn(async () => ({ data: { ...pullRequestData(), state: 'closed', merged: true } }));
    vi.spyOn(github, 'getInstallationOctokit').mockReturnValue({ pulls: { get } } as any);

    await expect(
      github.fetchPullRequestState({ installationId: 7, repository: 'acme/app', number: 34 }),
    ).resolves.toEqual({
      title: 'Ship intake',
      url: 'https://github.com/acme/app/pull/34',
      state: 'closed',
      draft: false,
      merged: true,
      assignees: [],
      requestedReviewers: [],
      labels: [],
      headBranch: 'feat/intake',
      baseBranch: 'main',
      author: 'ada',
      createdAt: '2026-07-01T00:00:00Z',
    });
  });

  // A fabricated merge would move a card to done and fire merge rules.
  it('returns undefined rather than a state when the pull request cannot be read', async () => {
    const github = new GithubIntegration(validConfig());
    const get = vi.fn(async () => {
      throw new Error('bad credentials');
    });
    vi.spyOn(github, 'getInstallationOctokit').mockReturnValue({ pulls: { get } } as any);

    await expect(
      github.fetchPullRequestState({ installationId: 7, repository: 'acme/app', number: 34 }),
    ).resolves.toBeUndefined();
  });
});

describe('GithubIntegration OAuth', () => {
  it('allows 30 seconds for the OAuth token exchange', async () => {
    const github = new GithubIntegration(validConfig());
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ access_token: 'user-token' }), { status: 200 }));

    await expect(github.exchangeOAuthCode('code', 'https://example.com/auth/github/callback')).resolves.toBe(
      'user-token',
    );
    expect(timeout).toHaveBeenCalledWith(10_000);

    timeout.mockRestore();
    fetch.mockRestore();
  });
});

describe('GithubIntegration open issue discovery', () => {
  const openIssue = (number: number) => ({
    number,
    title: `Issue ${number}`,
    html_url: `https://github.com/acme/api/issues/${number}`,
    state: 'open',
    assignees: [{ login: 'ada' }],
    labels: ['bug', { name: 'triage' }],
    user: { login: 'grace' },
    created_at: '2026-10-01T00:00:00Z',
    updated_at: '2026-10-02T00:00:00Z',
  });

  it('lists open issues without pull requests, following pages until a short page', async () => {
    const github = new GithubIntegration(validConfig());
    const fullPage = Array.from({ length: 100 }, (_, index) => openIssue(index + 1));
    const listForRepo = vi
      .fn()
      .mockResolvedValueOnce({ data: fullPage })
      .mockResolvedValueOnce({ data: [openIssue(101), { ...openIssue(102), pull_request: {} }] });
    vi.spyOn(github, 'getInstallationOctokit').mockReturnValue({ issues: { listForRepo } } as any);

    const issues = await github.listOpenIssueStates({ installationId: 7, repository: 'acme/api' });

    expect(listForRepo).toHaveBeenCalledTimes(2);
    expect(listForRepo).toHaveBeenLastCalledWith({ owner: 'acme', repo: 'api', state: 'open', per_page: 100, page: 2 });
    expect(issues).toHaveLength(101);
    expect(issues.at(-1)).toEqual({
      number: 101,
      title: 'Issue 101',
      url: 'https://github.com/acme/api/issues/101',
      state: 'open',
      assignees: ['ada'],
      labels: ['bug', 'triage'],
      author: 'grace',
      createdAt: '2026-10-01T00:00:00Z',
      updatedAt: '2026-10-02T00:00:00Z',
    });
  });

  it('stops after five pages', async () => {
    const github = new GithubIntegration(validConfig());
    const fullPage = Array.from({ length: 100 }, (_, index) => openIssue(index + 1));
    const listForRepo = vi.fn().mockResolvedValue({ data: fullPage });
    vi.spyOn(github, 'getInstallationOctokit').mockReturnValue({ issues: { listForRepo } } as any);

    await github.listOpenIssueStates({ installationId: 7, repository: 'acme/api' });

    expect(listForRepo).toHaveBeenCalledTimes(5);
  });
});

describe('GithubIntegration open pull request discovery', () => {
  const openPullRequest = (number: number, draft = false, createdAt = '2026-07-01T00:00:00Z') => ({
    ...pullRequestData(),
    number,
    html_url: `https://github.com/acme/app/pull/${number}`,
    draft,
    labels: [{ name: 'bug' }],
    created_at: createdAt,
  });
  const linkedAt = Date.parse('2026-06-01T00:00:00Z');
  const beforeLink = '2026-05-01T00:00:00Z';
  const page = (first: number, createdAt?: string) =>
    Array.from({ length: 30 }, (_, index) => openPullRequest(first + index, false, createdAt));

  it('lists open non-draft pull requests with their author and labels, following pages until a short page', async () => {
    const github = new GithubIntegration(validConfig());
    const fullPage = Array.from({ length: 30 }, (_, index) => openPullRequest(index + 1, index === 0));
    const list = vi
      .fn()
      .mockResolvedValueOnce({ data: fullPage })
      .mockResolvedValueOnce({ data: [openPullRequest(31)] });
    vi.spyOn(github, 'getInstallationOctokit').mockReturnValue({ pulls: { list } } as any);

    const pullRequests = await openPullRequestLister(github.versionControl)({
      installationId: 7,
      repository: 'acme/app',
      createdSince: linkedAt,
    });

    expect(list).toHaveBeenCalledTimes(2);
    expect(list).toHaveBeenLastCalledWith({ owner: 'acme', repo: 'app', state: 'open', per_page: 30, page: 2 });
    expect(pullRequests.map(({ number }) => number)).not.toContain(1);
    expect(pullRequests).toHaveLength(30);
    expect(pullRequests.at(-1)).toMatchObject({
      number: 31,
      url: 'https://github.com/acme/app/pull/31',
      state: 'open',
      draft: false,
      author: 'ada',
      labels: ['bug'],
      headBranch: 'feat/intake',
      baseBranch: 'main',
      createdAt: '2026-07-01T00:00:00Z',
      headSha: 'abc123',
      updatedAt: '2026-07-02T00:00:00Z',
    });
  });

  it('keeps paging past 150 open pull requests opened since the link, stopping at the first page opened entirely before it', async () => {
    const github = new GithubIntegration(validConfig());
    const list = vi.fn();
    for (let index = 0; index < 7; index += 1) list.mockResolvedValueOnce({ data: page(index * 30 + 1) });
    list.mockResolvedValueOnce({ data: page(211, beforeLink) });
    // Never reached: the page before it already predates the link.
    list.mockResolvedValue({ data: page(241) });
    vi.spyOn(github, 'getInstallationOctokit').mockReturnValue({ pulls: { list } } as any);

    const pullRequests = await openPullRequestLister(github.versionControl)({
      installationId: 7,
      repository: 'acme/app',
      createdSince: linkedAt,
    });

    expect(list).toHaveBeenCalledTimes(8);
    expect(pullRequests).toHaveLength(210);
    expect(pullRequests.at(-1)?.number).toBe(210);
  });

  it('reads on through a page of drafts and a page straddling the link, keeping only what opened since', async () => {
    const github = new GithubIntegration(validConfig());
    const drafts = Array.from({ length: 30 }, (_, index) => openPullRequest(index + 1, true));
    const straddling = [...page(31).slice(0, 10), ...page(41, beforeLink).slice(0, 20)];
    const list = vi
      .fn()
      .mockResolvedValueOnce({ data: drafts })
      .mockResolvedValueOnce({ data: straddling })
      .mockResolvedValueOnce({ data: page(61, beforeLink) })
      .mockResolvedValue({ data: page(91) });
    vi.spyOn(github, 'getInstallationOctokit').mockReturnValue({ pulls: { list } } as any);

    const pullRequests = await openPullRequestLister(github.versionControl)({
      installationId: 7,
      repository: 'acme/app',
      createdSince: linkedAt,
    });

    expect(list).toHaveBeenCalledTimes(3);
    expect(pullRequests.map(({ number }) => number)).toEqual(Array.from({ length: 10 }, (_, index) => 31 + index));
  });

  it('stops after twenty pages when a repository keeps listing pull requests opened since the link', async () => {
    const github = new GithubIntegration(validConfig());
    const list = vi.fn();
    for (let index = 0; index < 25; index += 1) list.mockResolvedValueOnce({ data: page(index * 30 + 1) });
    list.mockResolvedValue({ data: [] });
    // Only `pulls.list` is exercised, so the stub stands in for the full client.
    const octokit = { pulls: { list } } as unknown as ReturnType<GithubIntegration['getInstallationOctokit']>;
    vi.spyOn(github, 'getInstallationOctokit').mockReturnValue(octokit);

    const pullRequests = await openPullRequestLister(github.versionControl)({
      installationId: 7,
      repository: 'acme/app',
      createdSince: linkedAt,
    });

    expect(list).toHaveBeenCalledTimes(20);
    expect(pullRequests).toHaveLength(600);
  });
});

describe('GithubIntegration workers', () => {
  const originalEnv = { ...process.env };

  function context() {
    return {
      controller: {},
      storage: {
        generic: {},
        sourceControl: {
          projectRepositories: { listConfiguredExternalKeys: async () => [], listByExternalRepository: async () => [] },
          repositories: { findByExternalId: async () => null },
        },
        projects: { listAll: async () => [] },
        intake: {},
      },
      runtime: { configVersion: 'test-v1', workItems: {} },
    } as any;
  }

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) delete process.env[key];
    }
    Object.assign(process.env, originalEnv);
  });

  it('registers a single reconcile worker that folds PR and issue sweeps', () => {
    const github = new GithubIntegration(validConfig());
    expect(github.workers(context()).map(worker => worker.name)).toEqual(['github-pull-request-reconcile']);
  });

  it('allows issue reconciliation when legacy reconciliation is disabled', () => {
    process.env.MASTRACODE_GITHUB_RECONCILE_ENABLED = 'false';
    process.env.MASTRACODE_GITHUB_ISSUE_RECONCILE_ENABLED = 'true';
    const github = new GithubIntegration(validConfig());

    expect(github.workers(context()).map(worker => worker.name)).toEqual(['github-pull-request-reconcile']);
  });

  it('does not register a worker when both child reconcilers are disabled', () => {
    process.env.MASTRACODE_GITHUB_PR_RECONCILE_ENABLED = 'false';
    process.env.MASTRACODE_GITHUB_ISSUE_RECONCILE_ENABLED = 'false';
    const github = new GithubIntegration(validConfig());

    expect(github.workers(context())).toEqual([]);
  });
});
