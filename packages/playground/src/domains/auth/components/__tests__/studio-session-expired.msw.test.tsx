import { Toaster } from '@mastra/playground-ui/components/Toaster';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StudioSessionExpired } from '../studio-session-expired';
import { ssoLogin } from './fixtures/sso-login';
import { server } from '@/test/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

const originalLocation = window.location;
const navigateTo = vi.fn<(url: string) => void>();

beforeEach(() => {
  // Leaving the page isn't something jsdom does: record where the login sends the browser instead.
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: new Proxy(originalLocation, {
      set(_target, prop, value) {
        if (prop === 'href') navigateTo(String(value));
        return true;
      },
      get(target, prop) {
        return Reflect.get(target, prop);
      },
    }),
  });
});

afterEach(() => {
  Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
  navigateTo.mockReset();
});

const renderSessionExpired = () =>
  renderWithProviders(
    <>
      <StudioSessionExpired />
      <Toaster />
    </>,
  );

describe('StudioSessionExpired', () => {
  describe('when the server starts an SSO login', () => {
    it('sends the browser to the sign-in page, set to come back to this page', async () => {
      const redirectUris: (string | null)[] = [];
      server.use(
        http.get(`${TEST_BASE_URL}/api/auth/sso/login`, ({ request }) => {
          redirectUris.push(new URL(request.url).searchParams.get('redirect_uri'));
          return HttpResponse.json(ssoLogin);
        }),
      );
      renderSessionExpired();

      fireEvent.click(screen.getByRole('button', { name: 'Log in' }));

      await waitFor(() => expect(navigateTo).toHaveBeenCalledWith(ssoLogin.url));
      expect(redirectUris).toEqual([originalLocation.href]);
    });
  });

  describe('when the server cannot start a login', () => {
    it('says the login could not start and stays on the page', async () => {
      server.use(
        http.get(`${TEST_BASE_URL}/api/auth/sso/login`, () =>
          HttpResponse.json({ error: 'SSO is not configured' }, { status: 503 }),
        ),
      );
      renderSessionExpired();

      fireEvent.click(screen.getByRole('button', { name: 'Log in' }));

      expect(await screen.findByText('Could not start the login. Try again.')).toBeTruthy();
      expect(navigateTo).not.toHaveBeenCalled();
    });
  });
});
