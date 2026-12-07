import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockLoadCredentials, mockTryRefreshToken } = vi.hoisted(() => ({
  mockLoadCredentials: vi.fn(),
  mockTryRefreshToken: vi.fn(),
}));

vi.mock('./credentials.js', () => ({
  loadCredentials: mockLoadCredentials,
  tryRefreshToken: mockTryRefreshToken,
}));

import {
  API_TOKEN_REJECTED_MESSAGE,
  SESSION_EXPIRED_MESSAGE,
  platformFetch,
  setCurrentAuth,
  throwApiError,
} from './client.js';

describe('client', () => {
  const originalEnvToken = process.env.MASTRA_API_TOKEN;

  beforeEach(() => {
    delete process.env.MASTRA_API_TOKEN;
    vi.clearAllMocks();
  });

  afterEach(() => {
    if (originalEnvToken === undefined) {
      delete process.env.MASTRA_API_TOKEN;
    } else {
      process.env.MASTRA_API_TOKEN = originalEnvToken;
    }
    vi.unstubAllGlobals();
  });

  describe('throwApiError', () => {
    it('reports an expired session on 401 when no MASTRA_API_TOKEN is set', () => {
      expect(() => throwApiError('Failed', 401)).toThrow(SESSION_EXPIRED_MESSAGE);
    });

    it('reports a rejected token on 401 when MASTRA_API_TOKEN is set', () => {
      process.env.MASTRA_API_TOKEN = 'env-token';
      expect(() => throwApiError('Failed', 401)).toThrow(API_TOKEN_REJECTED_MESSAGE);
      expect(() => throwApiError('Failed', 401)).not.toThrow(SESSION_EXPIRED_MESSAGE);
    });

    it('uses the server detail or status for other errors', () => {
      process.env.MASTRA_API_TOKEN = 'env-token';
      expect(() => throwApiError('Failed', 500, 'boom')).toThrow('boom');
      expect(() => throwApiError('Failed', 500)).toThrow('Failed: 500');
    });
  });

  describe('platformFetch 401 handling', () => {
    beforeEach(() => {
      mockLoadCredentials.mockResolvedValue({ token: 'stored-token', refreshToken: 'refresh' });
      mockTryRefreshToken.mockResolvedValue('session-token');
    });

    it('does not fall back to a stored session when MASTRA_API_TOKEN is set', async () => {
      process.env.MASTRA_API_TOKEN = 'env-token';
      setCurrentAuth('env-token');
      const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 401 }));
      vi.stubGlobal('fetch', fetchMock);

      const res = await platformFetch('https://platform.test/v1/thing', {
        headers: { Authorization: 'Bearer env-token' },
      });

      expect(res.status).toBe(401);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(mockTryRefreshToken).not.toHaveBeenCalled();
    });

    it('refreshes a stored session and retries when MASTRA_API_TOKEN is not set', async () => {
      setCurrentAuth('stored-token');
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(new Response(null, { status: 401 }))
        .mockResolvedValueOnce(new Response(null, { status: 200 }));
      vi.stubGlobal('fetch', fetchMock);

      const res = await platformFetch('https://platform.test/v1/thing', {
        headers: { Authorization: 'Bearer stored-token' },
      });

      expect(res.status).toBe(200);
      expect(mockTryRefreshToken).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const retryHeaders = new Headers(fetchMock.mock.calls[1]![1].headers);
      expect(retryHeaders.get('Authorization')).toBe('Bearer session-token');
    });
  });
});
