import * as p from '@clack/prompts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@clack/prompts', () => ({
  spinner: vi.fn(() => ({ start: vi.fn(), stop: vi.fn() })),
  log: { warn: vi.fn(), info: vi.fn(), step: vi.fn(), success: vi.fn(), error: vi.fn() },
  S_BAR: '│',
}));

vi.mock('../auth/credentials.js', () => ({
  getToken: vi.fn(async () => 'tok'),
}));

vi.mock('../auth/orgs.js', () => ({
  resolveCurrentOrg: vi.fn(async () => ({ orgId: 'org-1', orgName: 'Org' })),
}));

vi.mock('./resolve-project.js', () => ({
  resolveProject: vi.fn(async () => ({ id: 'proj-1', name: 'Project' })),
}));

vi.mock('./platform-api.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./platform-api.js')>()),
  fetchEnvironments: vi.fn(async () => [{ id: 'env-1', name: 'Production', slug: 'production' }]),
}));

import { restartEnvironmentAction } from './env.js';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('mastra env restart', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let statuses: Array<{ status: string; error?: string }>;
  let restartResponse: () => Response;
  const order: string[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv('MASTRA_PLATFORM_API_URL', 'http://localhost:9999');
    vi.clearAllMocks();
    order.length = 0;
    statuses = [];
    restartResponse = () => json({ id: 'dep-r', status: 'deploying' });
    fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/logs/stream')) return new Response(null, { status: 404 });
      if (url.endsWith('/environments/env-1/restart')) return restartResponse();
      if (url.endsWith('/environments/env-1/deploys/dep-r')) {
        const next = statuses.shift();
        if (!next) throw new Error('unexpected extra poll');
        order.push(`poll:${next.status}`);
        return json({ deploy: { id: 'dep-r', instanceUrl: null, error: null, ...next } });
      }
      throw new Error(`unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.mocked(p.log.success).mockImplementation(message => {
      order.push(`success:${message}`);
    });
    vi.spyOn(process, 'exit').mockImplementation(code => {
      throw new Error(`process.exit(${code})`);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  const statusPolls = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/deploys/dep-r')).length;

  it('says env vars are live only after the restart deploy is running', async () => {
    statuses.push({ status: 'deploying' }, { status: 'running' });

    const promise = restartEnvironmentAction('production');
    await vi.advanceTimersByTimeAsync(60_000);
    await promise;

    expect(statusPolls()).toBe(2);
    expect(order).toEqual([
      'poll:deploying',
      'poll:running',
      'success:Restarted production. Saved env vars are now live.',
    ]);
    expect(process.exit).not.toHaveBeenCalled();
  });

  it('treats a restart deploy that has already scaled to zero as live', async () => {
    statuses.push({ status: 'deploying' }, { status: 'sleeping' });

    const promise = restartEnvironmentAction('production');
    await vi.advanceTimersByTimeAsync(60_000);
    await promise;

    expect(statusPolls()).toBe(2);
    expect(p.log.success).toHaveBeenCalledExactlyOnceWith('Restarted production. Saved env vars are now live.');
    expect(process.exit).not.toHaveBeenCalled();
  });

  it('reports a failed restart and exits 1 without claiming the vars are live', async () => {
    statuses.push({ status: 'deploying' }, { status: 'failed', error: 'boom' });

    const assertion = expect(restartEnvironmentAction('production')).rejects.toThrow('process.exit(1)');
    await vi.advanceTimersByTimeAsync(60_000);
    await assertion;

    expect(p.log.success).not.toHaveBeenCalled();
    expect(p.log.error).toHaveBeenCalledWith('Restart of production ended with status: failed (boom)');
    expect(p.log.info).toHaveBeenCalledWith(expect.stringContaining('/deploys/dep-r'));
  });

  it('surfaces a rejected restart without polling', async () => {
    restartResponse = () => json({ detail: 'Environment has no active deployment to restart' }, 409);

    await expect(restartEnvironmentAction('production')).rejects.toThrow(
      'Environment has no active deployment to restart',
    );

    expect(statusPolls()).toBe(0);
    expect(p.log.success).not.toHaveBeenCalled();
  });
});
