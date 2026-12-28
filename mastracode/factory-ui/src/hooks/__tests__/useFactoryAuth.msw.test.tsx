/**
 * BDD coverage for the web-auth query hook.
 *
 * Drives the real `fetchAuthState` service + React Query cache; only the
 * network is mocked (MSW, `onUnhandledRequest: 'error'`).
 */
import { waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';

import { server } from '../../../e2e/ui/msw-server';
import { renderHookWithProviders, TEST_BASE_URL } from '../../../e2e/ui/render';
import { useFactoryAuth } from '../useFactoryAuth';

const AUTH_ME_URL = `${TEST_BASE_URL}/auth/me`;

describe('useFactoryAuth', () => {
  describe('given the server has web auth configured', () => {
    it('fetches /auth/me and exposes the signed-in identity', async () => {
      server.use(
        http.get(AUTH_ME_URL, () =>
          HttpResponse.json({ authenticated: true, user: { email: 'dev@mastra.ai', name: 'Dev' } }),
        ),
      );

      const { result } = renderHookWithProviders(() => useFactoryAuth());

      await waitFor(() => expect(result.current.data).toBeDefined());
      expect(result.current.data).toEqual({
        authEnabled: true,
        authenticated: true,
        user: { email: 'dev@mastra.ai', name: 'Dev' },
      });
    });

    it('reports unauthenticated when /auth/me returns 401', async () => {
      server.use(http.get(AUTH_ME_URL, () => HttpResponse.json({ error: 'unauthenticated' }, { status: 401 })));

      const { result } = renderHookWithProviders(() => useFactoryAuth());

      await waitFor(() => expect(result.current.data).toBeDefined());
      expect(result.current.data).toEqual({ authEnabled: true, authenticated: false });
    });

    it('surfaces a server outage instead of reporting the session as unauthenticated', async () => {
      server.use(http.get(AUTH_ME_URL, () => new Response(null, { status: 500 })));

      const { result } = renderHookWithProviders(() => useFactoryAuth());

      await waitFor(() => expect(result.current.isError).toBe(true));
      expect(result.current.data).toBeUndefined();
      expect(result.current.error).toEqual(new Error('Auth check failed (500)'));
    });
  });

  describe('given the server has no auth route', () => {
    it('degrades to auth disabled when /auth/me returns 404', async () => {
      const hit = vi.fn();
      server.use(
        http.get(AUTH_ME_URL, () => {
          hit();
          return HttpResponse.json({ error: 'not_found' }, { status: 404 });
        }),
      );

      const { result } = renderHookWithProviders(() => useFactoryAuth());

      await waitFor(() => expect(result.current.data).toBeDefined());
      expect(result.current.data).toEqual({ authEnabled: false, authenticated: false });
      expect(hit).toHaveBeenCalledTimes(1);
    });
  });
});
