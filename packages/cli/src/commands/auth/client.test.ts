import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockLoadCredentials = vi.fn();
const mockTryRefreshToken = vi.fn();

vi.mock('./credentials.js', () => ({
  loadCredentials: mockLoadCredentials,
  tryRefreshToken: mockTryRefreshToken,
}));

const ENV_TOKEN = 'sk_env_token';
const unauthorized = () => new Response(JSON.stringify({ detail: 'Unauthorized' }), { status: 401 });
const ok = () => new Response(JSON.stringify({ organizations: [] }), { status: 200 });

describe('platform 401 handling', () => {
  const mockFetch = vi.fn();

  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal('fetch', mockFetch);
    vi.stubEnv('MASTRA_API_TOKEN', ENV_TOKEN);
    mockFetch.mockReset();
    mockLoadCredentials.mockReset().mockResolvedValue({ token: 'saved-token', refreshToken: 'refresh' });
    mockTryRefreshToken.mockReset().mockResolvedValue('refreshed-token');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  const sentAuthorization = (call: unknown[]) => {
    const [input, init] = call as [string | Request, RequestInit | undefined];
    return init?.headers
      ? new Headers(init.headers).get('Authorization')
      : (input as Request).headers.get('Authorization');
  };

  it('does not refresh a saved session after MASTRA_API_TOKEN is rejected (Request)', async () => {
    mockFetch.mockResolvedValue(unauthorized());
    const { fetchOrgs } = await import('./api.js');

    await expect(fetchOrgs(ENV_TOKEN)).rejects.toThrow(
      'MASTRA_API_TOKEN was rejected (401). Check that the token is valid and not revoked.',
    );
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(sentAuthorization(mockFetch.mock.calls[0]!)).toBe(`Bearer ${ENV_TOKEN}`);
    expect(mockLoadCredentials).not.toHaveBeenCalled();
    expect(mockTryRefreshToken).not.toHaveBeenCalled();
  });

  it('does not refresh a saved session after MASTRA_API_TOKEN is rejected (RequestInit)', async () => {
    mockFetch.mockResolvedValue(unauthorized());
    const { authHeaders, platformFetch } = await import('./client.js');

    const resp = await platformFetch('http://localhost:9999/v1/auth/tokens', { headers: authHeaders(ENV_TOKEN) });

    expect(resp.status).toBe(401);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockLoadCredentials).not.toHaveBeenCalled();
    expect(mockTryRefreshToken).not.toHaveBeenCalled();
  });

  it('still refreshes and retries a stored login session', async () => {
    mockFetch.mockResolvedValueOnce(unauthorized()).mockResolvedValueOnce(ok());
    const { fetchOrgs } = await import('./api.js');

    await expect(fetchOrgs('saved-token')).resolves.toEqual([]);
    expect(mockTryRefreshToken).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(sentAuthorization(mockFetch.mock.calls[1]!)).toBe('Bearer refreshed-token');
  });

  it('keeps the session message when a stored session cannot be refreshed', async () => {
    mockTryRefreshToken.mockResolvedValue(null);
    mockFetch.mockResolvedValue(unauthorized());
    const { fetchOrgs } = await import('./api.js');

    await expect(fetchOrgs('saved-token')).rejects.toThrow('Session expired. Run: mastra auth login');
  });
});
