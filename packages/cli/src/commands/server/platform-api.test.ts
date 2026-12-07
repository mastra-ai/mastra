import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_TOKEN_REJECTED_MESSAGE } from '../auth/client.js';

const mockGET = vi.fn();
const mockPOST = vi.fn();
const mockPUT = vi.fn();

vi.mock('../auth/client.js', async importOriginal => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    MASTRA_PLATFORM_API_URL: 'http://localhost:9999',
    createApiClient: vi.fn(() => ({
      GET: mockGET,
      POST: mockPOST,
      PUT: mockPUT,
    })),
  };
});

vi.mock('../auth/credentials.js', () => ({
  getToken: vi.fn().mockResolvedValue('refreshed-token'),
}));

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('fetch', vi.fn());
});

afterEach(() => {
  vi.useRealTimers();
});

describe('fetchServerProjects', () => {
  it('returns projects on success', async () => {
    const projects = [{ id: 'p1', name: 'S1', slug: 's1', organizationId: 'org-1' } as const];
    mockGET.mockResolvedValue({ data: { projects }, error: undefined, response: { status: 200 } });

    const { fetchServerProjects } = await import('./platform-api.js');
    await expect(fetchServerProjects('tok', 'org-1')).resolves.toEqual(projects);
    expect(mockGET).toHaveBeenCalledWith('/v1/server/projects');
  });

  it('throws session expired on 401', async () => {
    mockGET.mockResolvedValue({ data: undefined, error: { detail: 'nope' }, response: { status: 401 } });

    const { fetchServerProjects } = await import('./platform-api.js');
    await expect(fetchServerProjects('tok', 'org-1')).rejects.toThrow('Session expired. Run: mastra auth login');
  });
});

describe('createServerProject', () => {
  it('returns project on success', async () => {
    const project = { id: 'p1', name: 'New', slug: 'new', organizationId: 'org-1' };
    mockPOST.mockResolvedValue({ data: { project }, error: undefined, response: { status: 200 } });

    const { createServerProject } = await import('./platform-api.js');
    await expect(createServerProject('tok', 'org-1', 'New')).resolves.toEqual(project);
    expect(mockPOST).toHaveBeenCalledWith('/v1/server/projects', { body: { name: 'New' } });
  });

  it('sends the factory flag and region when provided', async () => {
    const project = { id: 'p1', name: 'Factory', slug: 'factory', organizationId: 'org-1' };
    mockPOST.mockResolvedValue({ data: { project }, error: undefined, response: { status: 200 } });

    const { createServerProject } = await import('./platform-api.js');
    await expect(
      createServerProject('tok', 'org-1', 'Factory', { factoryEnabled: true, region: 'eu' }),
    ).resolves.toEqual(project);
    expect(mockPOST).toHaveBeenCalledWith('/v1/server/projects', {
      body: { name: 'Factory', factoryEnabled: true, region: 'eu' },
    });
  });
});

describe('fetchServerDeployStatus', () => {
  it('returns deploy data', async () => {
    const data = { id: 'd1', status: 'running', instanceUrl: 'https://x', error: null };
    mockGET.mockResolvedValue({ data, error: undefined, response: { status: 200 } });

    const { fetchServerDeployStatus } = await import('./platform-api.js');
    await expect(fetchServerDeployStatus('d1', 'tok', 'org-1')).resolves.toEqual(data);
    expect(mockGET).toHaveBeenCalledWith('/v1/server/deploys/{id}', { params: { path: { id: 'd1' } } });
  });
});

describe('getServerProjectEnv / updateServerProjectEnv', () => {
  it('getServerProjectEnv returns envVars', async () => {
    mockGET.mockResolvedValue({
      data: { envVars: { A: '1' } },
      error: undefined,
      response: { status: 200 },
    });

    const { getServerProjectEnv } = await import('./platform-api.js');
    await expect(getServerProjectEnv('tok', 'org-1', 'proj-1')).resolves.toEqual({ A: '1' });
    expect(mockGET).toHaveBeenCalledWith('/v1/server/projects/{id}/env', {
      params: { path: { id: 'proj-1' } },
    });
  });

  it('updateServerProjectEnv PUTs body', async () => {
    mockPUT.mockResolvedValue({ error: undefined, response: { status: 200 } });

    const { updateServerProjectEnv } = await import('./platform-api.js');
    await updateServerProjectEnv('tok', 'org-1', 'proj-1', { X: 'y' });
    expect(mockPUT).toHaveBeenCalledWith('/v1/server/projects/{id}/env', {
      params: { path: { id: 'proj-1' } },
      body: { envVars: { X: 'y' } },
    });
  });
});

describe('fetchServerProjectDetail', () => {
  it('returns project payload', async () => {
    const payload = {
      project: { latestDeployId: 'd1', id: 'proj-1', name: 'N', slug: 'n', organizationId: 'org-1' },
      deploys: [],
    };
    mockGET.mockResolvedValue({ data: payload, error: undefined, response: { status: 200 } });

    const { fetchServerProjectDetail } = await import('./platform-api.js');
    await expect(fetchServerProjectDetail('tok', 'org-1', 'proj-1')).resolves.toEqual(payload);
  });
});

describe('pauseServerProject', () => {
  it('resolves on success', async () => {
    mockPOST.mockResolvedValue({ error: undefined, response: { status: 200 } });

    const { pauseServerProject } = await import('./platform-api.js');
    await expect(pauseServerProject('tok', 'org-1', 'proj-1')).resolves.toBeUndefined();
    expect(mockPOST).toHaveBeenCalledWith('/v1/server/projects/{id}/pause', {
      params: { path: { id: 'proj-1' } },
    });
  });

  it('prefers API detail on 409 when present', async () => {
    mockPOST.mockResolvedValue({
      data: undefined,
      error: { detail: 'Instance is busy' },
      response: { status: 409 },
    });

    const { pauseServerProject } = await import('./platform-api.js');
    await expect(pauseServerProject('tok', 'org-1', 'proj-1')).rejects.toThrow('Instance is busy');
  });

  it('uses default pause message on 409 when API omits detail', async () => {
    mockPOST.mockResolvedValue({
      data: undefined,
      error: {},
      response: { status: 409 },
    });

    const { pauseServerProject } = await import('./platform-api.js');
    await expect(pauseServerProject('tok', 'org-1', 'proj-1')).rejects.toThrow(
      'Pause failed: the server is not running.',
    );
  });
});

describe('restartServerProject', () => {
  it('returns id from restart response body', async () => {
    mockGET.mockImplementation(async () => {
      return {
        data: {
          project: { latestDeployId: 'old', id: 'proj-1', name: 'N', slug: 'n', organizationId: 'org-1' },
          deploys: [],
        },
        error: undefined,
        response: { status: 200 },
      };
    });
    mockPOST.mockResolvedValue({
      data: { id: 'dep-from-body' },
      error: undefined,
      response: { status: 200 },
    });

    const { restartServerProject } = await import('./platform-api.js');
    await expect(restartServerProject('tok', 'org-1', 'proj-1')).resolves.toBe('dep-from-body');
  });

  it('polls project until latestDeployId changes when body has no id', async () => {
    let n = 0;
    mockGET.mockImplementation(async () => {
      n++;
      const latest = n >= 3 ? 'dep-new' : 'dep-old';
      return {
        data: {
          project: {
            latestDeployId: latest,
            id: 'proj-1',
            name: 'N',
            slug: 'n',
            organizationId: 'org-1',
          },
          deploys: [],
        },
        error: undefined,
        response: { status: 200 },
      };
    });
    mockPOST.mockResolvedValue({ data: {}, error: undefined, response: { status: 200 } });

    vi.useFakeTimers();
    const { restartServerProject } = await import('./platform-api.js');
    const p = restartServerProject('tok', 'org-1', 'proj-1');
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(2000);
    await expect(p).resolves.toBe('dep-new');
    vi.useRealTimers();
  });

  it('prefers API detail on restart 409 when present', async () => {
    mockGET.mockResolvedValue({
      data: {
        project: { latestDeployId: null, id: 'p1', name: 'N', slug: 'n', organizationId: 'org-1' },
        deploys: [],
      },
      error: undefined,
      response: { status: 200 },
    });
    mockPOST.mockResolvedValue({
      data: undefined,
      error: { detail: 'Deploy already in progress' },
      response: { status: 409 },
    });

    const { restartServerProject } = await import('./platform-api.js');
    await expect(restartServerProject('tok', 'org-1', 'proj-1')).rejects.toThrow('Deploy already in progress');
  });

  it('uses default restart message on 409 when API omits detail', async () => {
    mockGET.mockResolvedValue({
      data: {
        project: { latestDeployId: null, id: 'p1', name: 'N', slug: 'n', organizationId: 'org-1' },
        deploys: [],
      },
      error: undefined,
      response: { status: 200 },
    });
    mockPOST.mockResolvedValue({
      data: undefined,
      error: {},
      response: { status: 409 },
    });

    const { restartServerProject } = await import('./platform-api.js');
    await expect(restartServerProject('tok', 'org-1', 'proj-1')).rejects.toThrow(
      'Restart failed: a deployment for this project is currently active. Run `mastra server pause` to pause the server before restarting.',
    );
  });

  it.each([
    ['returns existing latestDeployId when restart omits id but deploy status is active', 'queued'],
    ['returns same deploy id when API reports unknown status (in-progress family)', 'unknown'],
  ] as const)('%s', async (_title, status) => {
    mockGET.mockImplementation(async (path: string) => {
      const p = String(path);
      if (p.includes('/deploys/') && !p.includes('/logs')) {
        return {
          data: { id: 'dep-same', status, instanceUrl: null, error: null },
          error: undefined,
          response: { status: 200 },
        };
      }
      return {
        data: {
          project: {
            latestDeployId: 'dep-same',
            id: 'proj-1',
            name: 'N',
            slug: 'n',
            organizationId: 'org-1',
          },
          deploys: [],
        },
        error: undefined,
        response: { status: 200 },
      };
    });
    mockPOST.mockResolvedValue({ data: {}, error: undefined, response: { status: 200 } });

    const { restartServerProject } = await import('./platform-api.js');
    await expect(restartServerProject('tok', 'org-1', 'proj-1')).resolves.toBe('dep-same');
  });

  it('tolerates 404 on deploy status until the record exists', async () => {
    let deployPolls = 0;
    mockGET.mockImplementation(async (path: string) => {
      const p = String(path);
      if (p.includes('/deploys/') && !p.includes('/logs')) {
        deployPolls++;
        if (deployPolls < 3) {
          return {
            data: undefined,
            error: { detail: 'Not found' },
            response: { status: 404 },
          };
        }
        return {
          data: { id: 'dep-same', status: 'queued', instanceUrl: null, error: null },
          error: undefined,
          response: { status: 200 },
        };
      }
      return {
        data: {
          project: {
            latestDeployId: 'dep-same',
            id: 'proj-1',
            name: 'N',
            slug: 'n',
            organizationId: 'org-1',
          },
          deploys: [],
        },
        error: undefined,
        response: { status: 200 },
      };
    });
    mockPOST.mockResolvedValue({ data: {}, error: undefined, response: { status: 200 } });

    vi.useFakeTimers();
    try {
      const { restartServerProject } = await import('./platform-api.js');
      const pr = restartServerProject('tok', 'org-1', 'proj-1');
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(pr).resolves.toBe('dep-same');
    } finally {
      vi.useRealTimers();
    }
  });

  it('propagates non-404 errors from deploy status polling', async () => {
    mockGET.mockImplementation(async (path: string) => {
      const p = String(path);
      if (p.includes('/deploys/') && !p.includes('/logs')) {
        return {
          data: undefined,
          error: { detail: 'Bad gateway' },
          response: { status: 502 },
        };
      }
      return {
        data: {
          project: {
            latestDeployId: 'dep-same',
            id: 'proj-1',
            name: 'N',
            slug: 'n',
            organizationId: 'org-1',
          },
          deploys: [],
        },
        error: undefined,
        response: { status: 200 },
      };
    });
    mockPOST.mockResolvedValue({ data: {}, error: undefined, response: { status: 200 } });

    const { restartServerProject } = await import('./platform-api.js');
    await expect(restartServerProject('tok', 'org-1', 'proj-1')).rejects.toThrow('Bad gateway');
  });

  it('keeps polling when same deploy id stays stopped until deadline', async () => {
    mockGET.mockImplementation(async (path: string) => {
      const p = String(path);
      if (p.includes('/deploys/') && !p.includes('/logs')) {
        return {
          data: { id: 'dep-same', status: 'stopped', instanceUrl: null, error: null },
          error: undefined,
          response: { status: 200 },
        };
      }
      return {
        data: {
          project: {
            latestDeployId: 'dep-same',
            id: 'proj-1',
            name: 'N',
            slug: 'n',
            organizationId: 'org-1',
          },
          deploys: [],
        },
        error: undefined,
        response: { status: 200 },
      };
    });
    mockPOST.mockResolvedValue({ data: {}, error: undefined, response: { status: 200 } });

    vi.useFakeTimers();
    try {
      const { restartServerProject } = await import('./platform-api.js');
      const p = restartServerProject('tok', 'org-1', 'proj-1');
      const rejection = expect(p).rejects.toThrow('no deploy ID could be resolved');
      await vi.advanceTimersByTimeAsync(50_000);
      await rejection;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('pollServerDeploy', () => {
  it('returns when status is running', async () => {
    let deployStatusCalls = 0;
    mockGET.mockImplementation(async (path: string) => {
      if (String(path).includes('/logs')) {
        return {
          data: { buildLogs: [], deployLogs: [] },
          error: undefined,
          response: { status: 200 },
        };
      }
      deployStatusCalls++;
      return {
        data: {
          id: 'd1',
          status: deployStatusCalls >= 2 ? 'running' : 'building',
          instanceUrl: 'https://app.example',
          error: null,
        },
        error: undefined,
        response: { status: 200 },
      };
    });

    vi.useFakeTimers();
    const { pollServerDeploy } = await import('./platform-api.js');
    const pollPromise = pollServerDeploy('d1', 'tok', 'org-1', 60_000);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(5000);
    const result = await pollPromise;
    vi.useRealTimers();

    expect(result.status).toBe('running');
    expect(result.instanceUrl).toBe('https://app.example');
  });

  it('stops polling with token guidance when MASTRA_API_TOKEN is rejected', async () => {
    vi.stubEnv('MASTRA_API_TOKEN', 'sk_env_token');
    const { getToken } = await import('../auth/credentials.js');
    const statusCalls: string[] = [];
    mockGET.mockImplementation(async (path: string) => {
      if (String(path).includes('/logs')) {
        return { data: { buildLogs: [], deployLogs: [] }, error: undefined, response: { status: 200 } };
      }
      statusCalls.push(path);
      return { data: undefined, error: { detail: 'Unauthorized' }, response: { status: 401 } };
    });

    const { pollServerDeploy } = await import('./platform-api.js');
    await expect(pollServerDeploy('d1', 'sk_env_token', 'org-1', 60_000)).rejects.toThrow(API_TOKEN_REJECTED_MESSAGE);
    expect(statusCalls).toHaveLength(1);
    expect(getToken).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });

  it('reacquires a login session token after a status 401 and keeps polling', async () => {
    vi.stubEnv('MASTRA_API_TOKEN', 'sk_env_token');
    const { getToken } = await import('../auth/credentials.js');
    vi.mocked(getToken).mockResolvedValue('refreshed-token');
    let statusCalls = 0;
    mockGET.mockImplementation(async (path: string) => {
      if (String(path).includes('/logs')) {
        return { data: { buildLogs: [], deployLogs: [] }, error: undefined, response: { status: 200 } };
      }
      statusCalls++;
      return statusCalls === 1
        ? { data: undefined, error: { detail: 'Unauthorized' }, response: { status: 401 } }
        : {
            data: { id: 'd1', status: 'running', instanceUrl: null, error: null },
            error: undefined,
            response: { status: 200 },
          };
    });

    const { pollServerDeploy } = await import('./platform-api.js');
    await expect(pollServerDeploy('d1', 'session-token', 'org-1', 60_000)).resolves.toMatchObject({
      status: 'running',
    });
    expect(getToken).toHaveBeenCalledTimes(1);
    vi.unstubAllEnvs();
  });

  it('waits the poll interval after a 401 on the logs endpoint and gives up after three', async () => {
    let logsCalls = 0;
    let deployStatusCalls = 0;
    mockGET.mockImplementation(async (path: string) => {
      if (String(path).includes('/logs')) {
        logsCalls++;
        return { data: undefined, error: { detail: 'expired' }, response: { status: 401 } };
      }
      deployStatusCalls++;
      return {
        data: { id: 'd1', status: deployStatusCalls >= 6 ? 'running' : 'building', instanceUrl: null, error: null },
        error: undefined,
        response: { status: 200 },
      };
    });
    vi.spyOn(process.stdout, 'write').mockImplementation((() => true) as typeof process.stdout.write);

    vi.useFakeTimers();
    const { pollServerDeploy } = await import('./platform-api.js');
    const pollPromise = pollServerDeploy('d1', 'tok', 'org-1', 60_000);
    // 3s initial delay, then one logs call per 2s interval.
    await vi.advanceTimersByTimeAsync(3000);
    expect(logsCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(logsCalls).toBe(2);
    await vi.advanceTimersByTimeAsync(20_000);
    await vi.advanceTimersByTimeAsync(5000);
    await pollPromise;
    vi.useRealTimers();

    expect(logsCalls).toBe(3);
  });

  it('stops log polling on the first 401 when MASTRA_API_TOKEN is rejected', async () => {
    vi.stubEnv('MASTRA_API_TOKEN', 'sk_env_token');
    const { getToken } = await import('../auth/credentials.js');
    let logsCalls = 0;
    let deployStatusCalls = 0;
    mockGET.mockImplementation(async (path: string) => {
      if (String(path).includes('/logs')) {
        logsCalls++;
        return { data: undefined, error: { detail: 'Unauthorized' }, response: { status: 401 } };
      }
      deployStatusCalls++;
      return {
        data: { id: 'd1', status: deployStatusCalls >= 6 ? 'running' : 'building', instanceUrl: null, error: null },
        error: undefined,
        response: { status: 200 },
      };
    });
    vi.spyOn(process.stdout, 'write').mockImplementation((() => true) as typeof process.stdout.write);

    vi.useFakeTimers();
    const { pollServerDeploy } = await import('./platform-api.js');
    const pollPromise = pollServerDeploy('d1', 'sk_env_token', 'org-1', 60_000);
    await vi.advanceTimersByTimeAsync(30_000);
    await pollPromise;
    vi.useRealTimers();

    expect(logsCalls).toBe(1);
    expect(getToken).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });

  it('holds back a partial trailing line in the combined logs until a later snapshot completes it', async () => {
    let logsCalls = 0;
    let deployStatusCalls = 0;
    const snapshots = [
      '[build] first\n[build] second is cut he',
      '[build] first\n[build] second is cut here and now complete\n[build] third\n',
      '[build] first\n[build] second is cut here and now complete\n[build] third\n[build] final without newline',
    ];
    mockGET.mockImplementation(async (path: string) => {
      if (String(path).includes('/logs')) {
        logsCalls++;
        return {
          data: { logs: snapshots[Math.min(logsCalls, snapshots.length) - 1], buildLogs: [], deployLogs: [] },
          error: undefined,
          response: { status: 200 },
        };
      }
      deployStatusCalls++;
      return {
        data: { id: 'd1', status: deployStatusCalls >= 3 ? 'running' : 'building', instanceUrl: null, error: null },
        error: undefined,
        response: { status: 200 },
      };
    });

    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    vi.useFakeTimers();
    const { pollServerDeploy } = await import('./platform-api.js');
    const pollPromise = pollServerDeploy('d1', 'tok', 'org-1', 60_000);
    await vi.advanceTimersByTimeAsync(3000);
    const afterFirst = writes.join('');
    await vi.advanceTimersByTimeAsync(10_000);
    const result = await pollPromise;
    vi.useRealTimers();
    writeSpy.mockRestore();

    expect(result.status).toBe('running');
    // eslint-disable-next-line no-control-regex
    const strip = (text: string) => text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
    expect(strip(afterFirst)).toContain('first');
    expect(strip(afterFirst)).not.toContain('second is cut');
    const output = strip(writes.join(''));
    expect(output).toContain('second is cut here and now complete');
    expect(output).not.toContain('second is cut he\n');
    expect(output.match(/second is cut/g)).toHaveLength(1);
    expect(output).toContain('third');
    // The closing fetch prints the last partial line rather than dropping it.
    expect(output).toContain('final without newline');
  });

  it('prints the combined logs string when the build and deploy arrays are empty', async () => {
    let logsCalls = 0;
    let deployStatusCalls = 0;
    mockGET.mockImplementation(async (path: string) => {
      if (String(path).includes('/logs')) {
        logsCalls++;
        return {
          data: {
            logs:
              logsCalls === 1
                ? '[build] Starting Docker image build\n[2026-09-10T05:06:22.906072526Z] [info] load metadata\n'
                : '[build] Starting Docker image build\n[2026-09-10T05:06:22.906072526Z] [info] load metadata\n[2026-09-10T05:09:09.504760317Z] [info] Healthcheck succeeded!\n',
            buildLogs: [],
            deployLogs: [],
          },
          error: undefined,
          response: { status: 200 },
        };
      }
      deployStatusCalls++;
      return {
        data: { id: 'd1', status: deployStatusCalls >= 3 ? 'running' : 'building', instanceUrl: null, error: null },
        error: undefined,
        response: { status: 200 },
      };
    });

    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    vi.useFakeTimers();
    const { pollServerDeploy } = await import('./platform-api.js');
    const pollPromise = pollServerDeploy('d1', 'tok', 'org-1', 60_000);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(5000);
    await vi.advanceTimersByTimeAsync(5000);
    const result = await pollPromise;
    vi.useRealTimers();
    writeSpy.mockRestore();

    expect(result.status).toBe('running');
    // eslint-disable-next-line no-control-regex
    const output = writes.join('').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
    expect(output).toContain('build Starting Docker image build');
    expect(output).toContain('info  load metadata');
    expect(output).toContain('info  Healthcheck succeeded!');
    // Each line is printed once across polls.
    expect(output.match(/Starting Docker image build/g)).toHaveLength(1);
  });

  it('retries transient polling failures up to 3 times', async () => {
    vi.useFakeTimers();

    const deploy = { id: 'd1', status: 'running' };
    let deployFailuresRemaining = 3;
    const networkError = new TypeError('network request failed');
    Object.assign(networkError, { cause: { code: 'ECONNRESET' } });

    mockGET.mockImplementation((path: string) => {
      if (path === '/v1/server/deploys/{id}/logs') {
        return Promise.resolve({
          data: { buildLogs: [], deployLogs: [] },
          response: { status: 200 },
        });
      }

      if (path === '/v1/server/deploys/{id}') {
        if (deployFailuresRemaining > 0) {
          deployFailuresRemaining -= 1;
          return Promise.reject(networkError);
        }

        return Promise.resolve({
          data: deploy,
          response: { status: 200 },
        });
      }

      throw new Error(`Unexpected path: ${path}`);
    });

    const { pollServerDeploy } = await import('./platform-api.js');
    const resultPromise = pollServerDeploy('d1', 'tok', 'org-1', 10000);

    await vi.advanceTimersByTimeAsync(3500);

    await expect(resultPromise).resolves.toEqual(deploy);

    const statusCalls = mockGET.mock.calls.filter(([path]) => path === '/v1/server/deploys/{id}');
    expect(statusCalls).toHaveLength(4);
  });

  it('throws after exhausting transient polling retries', async () => {
    vi.useFakeTimers();

    const networkError = new TypeError('network request failed');
    Object.assign(networkError, { cause: { code: 'ECONNRESET' } });

    mockGET.mockImplementation((path: string) => {
      if (path === '/v1/server/deploys/{id}/logs') {
        return Promise.resolve({
          data: { buildLogs: [], deployLogs: [] },
          response: { status: 200 },
        });
      }

      if (path === '/v1/server/deploys/{id}') {
        return Promise.reject(networkError);
      }

      throw new Error(`Unexpected path: ${path}`);
    });

    const { pollServerDeploy } = await import('./platform-api.js');
    const resultPromise = pollServerDeploy('d1', 'tok', 'org-1', 10000);
    const rejection = expect(resultPromise).rejects.toThrow('network request failed');

    await vi.advanceTimersByTimeAsync(3500);

    await rejection;

    const statusCalls = mockGET.mock.calls.filter(([path]) => path === '/v1/server/deploys/{id}');
    expect(statusCalls).toHaveLength(4);
  });

  it('does not retry non-transient polling failures', async () => {
    vi.useFakeTimers();

    mockGET.mockImplementation((path: string) => {
      if (path === '/v1/server/deploys/{id}/logs') {
        return Promise.resolve({
          data: { buildLogs: [], deployLogs: [] },
          response: { status: 200 },
        });
      }

      if (path === '/v1/server/deploys/{id}') {
        return Promise.reject(new Error('Invalid deploy payload'));
      }

      throw new Error(`Unexpected path: ${path}`);
    });

    const { pollServerDeploy } = await import('./platform-api.js');
    const resultPromise = pollServerDeploy('d1', 'tok', 'org-1', 10000);
    const rejection = expect(resultPromise).rejects.toThrow('Invalid deploy payload');

    await vi.advanceTimersByTimeAsync(100);

    await rejection;

    const statusCalls = mockGET.mock.calls.filter(([path]) => path === '/v1/server/deploys/{id}');
    expect(statusCalls).toHaveLength(1);
  });
});

describe('uploadServerDeploy', () => {
  it('sends the factory flag on the deploy request for Factory builds', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));
    mockPOST
      .mockResolvedValueOnce({
        data: { id: 'dep-1', uploadUrl: 'https://signed.example/put', status: 'queued' },
        error: undefined,
        response: { status: 202 },
      })
      .mockResolvedValueOnce({ data: { id: 'dep-1', status: 'queued' }, error: undefined, response: { status: 200 } });

    const { uploadServerDeploy } = await import('./platform-api.js');
    await uploadServerDeploy('tok', 'org-1', 'proj-1', Buffer.from('zip'), {
      projectName: 'goo',
      factoryEnabled: true,
    });

    expect(mockPOST).toHaveBeenCalledWith('/v1/server/deploys', {
      body: expect.objectContaining({ projectId: 'proj-1', projectName: 'goo', factoryEnabled: true }),
    });
  });

  it('throws platform detail on 402 from deploy create', async () => {
    mockPOST.mockResolvedValue({
      data: undefined,
      error: { detail: 'Billing required to deploy servers', type: 'problem', title: 'Payment', status: 402 },
      response: { status: 402 },
    });

    const { uploadServerDeploy } = await import('./platform-api.js');
    await expect(uploadServerDeploy('tok', 'org-1', 'proj-1', Buffer.from('zip'))).rejects.toThrow(
      'Billing required to deploy servers',
    );
  });

  it('uploads zip and confirms', async () => {
    const mockFetch = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', mockFetch);

    mockPOST
      .mockResolvedValueOnce({
        data: { id: 'dep-1', uploadUrl: 'https://signed.example/put', status: 'queued' },
        error: undefined,
        response: { status: 202 },
      })
      .mockResolvedValueOnce({ error: undefined, response: { status: 200 } });

    const { uploadServerDeploy } = await import('./platform-api.js');
    const result = await uploadServerDeploy('tok', 'org-1', 'proj-1', Buffer.from('zip'), {
      projectName: 'my-app',
      envVars: { FOO: 'bar' },
      disablePlatformObservability: true,
    });

    expect(result).toEqual({ id: 'dep-1', status: 'queued' });
    expect(mockPOST).toHaveBeenCalledWith('/v1/server/deploys', {
      body: {
        projectId: 'proj-1',
        projectName: 'my-app',
        envVars: { FOO: 'bar' },
        artifactBytes: 3,
        disablePlatformObservability: true,
      },
    });
    expect(mockFetch).toHaveBeenCalledWith('https://signed.example/put', expect.objectContaining({ method: 'PUT' }));
  });

  it('omits disablePlatformObservability from deploy body when not provided', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));
    mockPOST
      .mockResolvedValueOnce({
        data: { id: 'dep-1', uploadUrl: 'https://signed.example/put', status: 'queued' },
        error: undefined,
        response: { status: 202 },
      })
      .mockResolvedValueOnce({ error: undefined, response: { status: 200 } });

    const { uploadServerDeploy } = await import('./platform-api.js');
    await uploadServerDeploy('tok', 'org-1', 'proj-1', Buffer.from('zip'));

    expect(mockPOST).toHaveBeenCalledWith('/v1/server/deploys', {
      body: {
        projectId: 'proj-1',
        projectName: undefined,
        envVars: undefined,
        artifactBytes: 3,
      },
    });
    expect(mockPOST.mock.calls[0]![1].body).not.toHaveProperty('disablePlatformObservability');
  });

  it('surfaces a 413 detail verbatim and does not upload', async () => {
    const detail = 'Deploy bundle is 662 MB, over the 500 MB limit. Check .mastra/output for stray files.';
    const mockFetch = vi.fn();
    vi.stubGlobal('fetch', mockFetch);
    mockPOST.mockResolvedValueOnce({ data: undefined, error: { detail }, response: { status: 413 } });

    const { uploadServerDeploy } = await import('./platform-api.js');
    await expect(uploadServerDeploy('tok', 'org-1', 'proj-1', Buffer.from('zip'))).rejects.toThrow(new Error(detail));
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
