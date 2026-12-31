import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockLoadCredentials, mockTryRefreshToken } = vi.hoisted(() => ({
  mockLoadCredentials: vi.fn(),
  mockTryRefreshToken: vi.fn(),
}));

vi.mock('./credentials.js', () => ({
  loadCredentials: mockLoadCredentials,
  tryRefreshToken: mockTryRefreshToken,
}));

import { API_TOKEN_REJECTED_MESSAGE, SESSION_EXPIRED_MESSAGE, throwApiError } from './client.js';

const ENV_TOKEN = 'sk_env_token';
const unauthorized = () => new Response(JSON.stringify({ detail: 'Unauthorized' }), { status: 401 });
const ok = () => new Response(JSON.stringify({ organizations: [] }), { status: 200 });

describe('throwApiError', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('reports an expired session on 401 when no MASTRA_API_TOKEN is set', () => {
    vi.stubEnv('MASTRA_API_TOKEN', '');
    expect(() => throwApiError('Failed', 401, 'saved-token')).toThrow(SESSION_EXPIRED_MESSAGE);
  });

  it('reports a rejected token on 401 when the request sent MASTRA_API_TOKEN', () => {
    vi.stubEnv('MASTRA_API_TOKEN', ENV_TOKEN);
    expect(() => throwApiError('Failed', 401, ENV_TOKEN)).toThrow(API_TOKEN_REJECTED_MESSAGE);
    expect(() => throwApiError('Failed', 401, ENV_TOKEN)).not.toThrow(SESSION_EXPIRED_MESSAGE);
  });

  it('reports an expired session on 401 for a login session even when MASTRA_API_TOKEN is set', () => {
    vi.stubEnv('MASTRA_API_TOKEN', ENV_TOKEN);
    expect(() => throwApiError('Failed', 401, 'saved-token')).toThrow(SESSION_EXPIRED_MESSAGE);
  });

  it('uses the server detail or status for other errors', () => {
    vi.stubEnv('MASTRA_API_TOKEN', ENV_TOKEN);
    expect(() => throwApiError('Failed', 500, ENV_TOKEN, 'boom')).toThrow('boom');
    expect(() => throwApiError('Failed', 500, ENV_TOKEN)).toThrow('Failed: 500');
  });
});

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

    await expect(fetchOrgs(ENV_TOKEN)).rejects.toThrow(API_TOKEN_REJECTED_MESSAGE);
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

    await expect(fetchOrgs('saved-token')).rejects.toThrow(SESSION_EXPIRED_MESSAGE);
  });
});
