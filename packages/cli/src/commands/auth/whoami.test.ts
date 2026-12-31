import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ENV_TOKEN = 'sk_env_token';

describe('whoamiAction with MASTRA_API_TOKEN', () => {
  const mockFetch = vi.fn();
  let info: ReturnType<typeof vi.spyOn>;
  let error: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal('fetch', mockFetch);
    vi.stubEnv('MASTRA_PLATFORM_API_URL', 'http://localhost:9999');
    vi.stubEnv('MASTRA_API_TOKEN', ENV_TOKEN);
    vi.stubEnv('MASTRA_ORG_ID', 'org-1');
    mockFetch.mockReset();
    info = vi.spyOn(console, 'info').mockImplementation(() => {});
    error = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  const output = () => [...info.mock.calls, ...error.mock.calls].map(c => String(c[0])).join('\n');

  async function runWrapped() {
    const exited = new Promise<number>(resolve => {
      vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
        resolve(code ?? 0);
      }) as typeof process.exit);
    });
    const { wrapAction } = await import('../utils.js');
    const { whoamiAction } = await import('./whoami.js');
    wrapAction(whoamiAction)();
    return exited;
  }

  it('reports authentication after the platform accepts the token', async () => {
    mockFetch.mockResolvedValue(new Response('{}', { status: 200 }));
    const { whoamiAction } = await import('./whoami.js');

    await whoamiAction();

    const [url, init] = mockFetch.mock.calls[0]!;
    expect(url).toBe('http://localhost:9999/v1/auth/verify');
    expect(init.headers).toEqual({ Authorization: `Bearer ${ENV_TOKEN}` });
    expect(output()).toContain('Authenticated via MASTRA_API_TOKEN');
    expect(output()).toContain('Org: org-1');
  });

  it.each([
    ['the platform rejects the token', () => mockFetch.mockResolvedValue(new Response('{}', { status: 401 }))],
    ['the platform is unreachable', () => mockFetch.mockRejectedValue(new TypeError('fetch failed'))],
  ])('exits 1 without claiming authentication when %s', async (_case, arrange) => {
    arrange();

    await expect(runWrapped()).resolves.toBe(1);

    expect(output()).toContain('MASTRA_API_TOKEN is set but could not be verified');
    expect(output()).not.toContain('Authenticated via MASTRA_API_TOKEN');
    expect(output()).not.toContain(ENV_TOKEN);
  });
});
