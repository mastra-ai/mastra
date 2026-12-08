import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_TOKEN_REJECTED_MESSAGE } from '../auth/client.js';
import { isActiveDeployStatus, latestDeployByEnvironment } from './env.js';
import type { EnvironmentDeploy } from './platform-api.js';
import {
  deleteEnvironment,
  fetchEnvironmentList,
  restartEnvironment,
  restoreEnvironment,
} from './platform-api.js';

function deploy(overrides: Partial<EnvironmentDeploy>): EnvironmentDeploy {
  return {
    id: 'd-1',
    projectId: 'proj-1',
    organizationId: 'org-1',
    environmentId: 'env-1',
    projectName: 'My App',
    environmentName: 'Production',
    environmentSlug: 'my-app',
    region: null,
    status: 'running',
    instanceUrl: null,
    error: null,
    errorCode: null,
    createdAt: '2026-07-09T00:00:00.000Z',
    githubBranch: null,
    githubCommitSha: null,
    ...overrides,
  };
}

describe('latestDeployByEnvironment', () => {
  it('keeps the newest deploy per environment', () => {
    const deploys = [
      deploy({ id: 'old', environmentId: 'env-1', createdAt: '2026-07-01T00:00:00.000Z', status: 'failed' }),
      deploy({ id: 'new', environmentId: 'env-1', createdAt: '2026-07-08T00:00:00.000Z', status: 'running' }),
      deploy({ id: 'other-env', environmentId: 'env-2', createdAt: '2026-07-05T00:00:00.000Z', status: 'stopped' }),
    ];

    const latest = latestDeployByEnvironment(deploys);
    expect(latest.get('env-1')?.id).toBe('new');
    expect(latest.get('env-2')?.id).toBe('other-env');
  });

  it('handles null createdAt without dropping deploys', () => {
    const deploys = [deploy({ id: 'no-date', createdAt: null })];
    expect(latestDeployByEnvironment(deploys).get('env-1')?.id).toBe('no-date');
  });
});

describe('isActiveDeployStatus', () => {
  it('treats running and sleeping deploys as active', () => {
    expect(isActiveDeployStatus('running')).toBe(true);
    expect(isActiveDeployStatus('sleeping')).toBe(true);
  });

  it('treats terminal and in-flight statuses as inactive', () => {
    expect(isActiveDeployStatus('failed')).toBe(false);
    expect(isActiveDeployStatus('building')).toBe(false);
    expect(isActiveDeployStatus('stopped')).toBe(false);
  });
});

describe('restartEnvironment', () => {
  const mockFetch = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('fetch', mockFetch);
    vi.stubEnv('MASTRA_PLATFORM_API_URL', 'http://localhost:9999');
    mockFetch.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('posts to the restart endpoint and returns the restart deploy', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ id: 'dep-restart', status: 'deploying' }),
    });

    await expect(restartEnvironment('tok', 'org-1', 'proj-1', 'env-1')).resolves.toEqual({
      id: 'dep-restart',
      status: 'deploying',
    });

    const [url, init] = mockFetch.mock.calls[0]!;
    expect(url).toBe('http://localhost:9999/v1/projects/proj-1/environments/env-1/restart');
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({ Authorization: 'Bearer tok', 'x-organization-id': 'org-1' });
  });

  it('rejects a success response without a deploy ID', async () => {
    mockFetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ status: 'ok' }) });

    await expect(restartEnvironment('tok', 'org-1', 'proj-1', 'env-1')).rejects.toThrow(
      'Restart started, but the API returned no deploy ID to track',
    );
  });

  it.each([
    [
      'surfaces the 409 never-deployed detail',
      409,
      'Environment has no active deployment to restart',
      'Environment has no active deployment to restart',
    ],
    [
      'surfaces the 402 billing detail',
      402,
      'Billing grace period has elapsed. Add credits or upgrade your plan.',
      'Billing grace period has elapsed',
    ],
  ] as const)('%s', async (_title, status, detail, expected) => {
    mockFetch.mockResolvedValue({
      ok: false,
      status,
      json: async () => ({ detail }),
    });

    await expect(restartEnvironment('tok', 'org-1', 'proj-1', 'env-1')).rejects.toThrow(expected);
  });

  it('throws session expired on 401', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 401, json: async () => ({}) });

    await expect(restartEnvironment('tok', 'org-1', 'proj-1', 'env-1')).rejects.toThrow(
      'Session expired. Run: mastra auth login',
    );
  });
});

describe('fetchEnvironmentList 401', () => {
  const mockFetch = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('fetch', mockFetch);
    vi.stubEnv('MASTRA_PLATFORM_API_URL', 'http://localhost:9999');
    vi.stubEnv('MASTRA_API_TOKEN', 'sk_env_token');
    mockFetch.mockReset();
    mockFetch.mockResolvedValue({ ok: false, status: 401, json: async () => ({}) });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('reports a rejected MASTRA_API_TOKEN when that token was sent', async () => {
    const error = await fetchEnvironmentList('sk_env_token', 'org-1', 'proj-1').catch(e => e as Error);

    expect(mockFetch.mock.calls[0]![1].headers.Authorization).toBe('Bearer sk_env_token');
    expect(error.message).toBe(API_TOKEN_REJECTED_MESSAGE);
    expect(error.message).not.toContain('sk_env_token');
    expect(error.message).not.toContain('mastra auth login');
  });

  it('keeps the session message when a different token was sent', async () => {
    await expect(fetchEnvironmentList('session-token', 'org-1', 'proj-1')).rejects.toThrow(
      'Session expired. Run: mastra auth login',
    );
    expect(mockFetch.mock.calls[0]![1].headers.Authorization).toBe('Bearer session-token');
  });
});

describe('deleteEnvironment and restoreEnvironment', () => {
  const mockFetch = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('fetch', mockFetch);
    vi.stubEnv('MASTRA_PLATFORM_API_URL', 'http://localhost:9999');
    mockFetch.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('reports until when a deleted environment can be restored', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        deletedAt: '2026-11-30T00:00:00.000Z',
        undoUntil: '2026-12-02T00:00:00.000Z',
      }),
    });

    await expect(deleteEnvironment('tok', 'org-1', 'proj-1', 'env-1')).resolves.toMatchObject({
      undoUntil: '2026-12-02T00:00:00.000Z',
    });
    expect(mockFetch.mock.calls[0]![1].method).toBe('DELETE');
  });

  it('reports no undo window when the platform returns none', async () => {
    mockFetch.mockResolvedValue({ ok: true, status: 204, json: async () => Promise.reject(new Error('no body')) });

    await expect(deleteEnvironment('tok', 'org-1', 'proj-1', 'env-1')).resolves.toEqual({ undoUntil: null });
  });

  it('restores through the undelete endpoint', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ environment: { id: 'env-1', name: 'Staging', slug: 'staging' } }),
    });

    await expect(restoreEnvironment('tok', 'org-1', 'proj-1', 'env-1')).resolves.toMatchObject({ slug: 'staging' });

    const [url, init] = mockFetch.mock.calls[0]!;
    expect(url).toBe('http://localhost:9999/v1/projects/proj-1/environments/env-1/undelete');
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({ Authorization: 'Bearer tok', 'x-organization-id': 'org-1' });
  });

  it('surfaces why a restore was refused', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({ detail: 'The undo window has passed' }),
    });

    await expect(restoreEnvironment('tok', 'org-1', 'proj-1', 'env-1')).rejects.toThrow('The undo window has passed');
  });
});
