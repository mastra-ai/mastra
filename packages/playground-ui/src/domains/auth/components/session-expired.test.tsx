// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionExpired } from './session-expired';
import type { SessionExpiredProps } from './session-expired';
import { Toaster, toast } from '@/lib/toast';

const renderSessionExpired = (props: SessionExpiredProps = {}) =>
  render(
    <>
      <SessionExpired {...props} />
      <Toaster />
    </>,
  );

const logInButton = () => screen.getByRole('button', { name: 'Log in' });

describe('SessionExpired', () => {
  afterEach(() => {
    toast.dismiss();
    cleanup();
  });

  describe('when the host can start a login', () => {
    it('starts it once, however often the button is pressed', () => {
      // The host sends the browser to the sign-in page, so the login never settles here.
      const onLogIn = vi.fn(() => new Promise<void>(() => {}));
      renderSessionExpired({ onLogIn });

      fireEvent.click(logInButton());
      fireEvent.click(logInButton());

      expect(onLogIn).toHaveBeenCalledOnce();
      expect(logInButton().getAttribute('aria-busy')).toBe('true');
    });

    it('stays busy while the browser leaves for the sign-in page', async () => {
      const onLogIn = vi.fn(async () => {});
      renderSessionExpired({ onLogIn });

      fireEvent.click(logInButton());

      await waitFor(() => expect(onLogIn).toHaveBeenCalledOnce());
      expect(logInButton().getAttribute('aria-busy')).toBe('true');
    });
  });

  describe('when the login cannot start', () => {
    it('says so and lets the person try again', async () => {
      const onLogIn = vi.fn(() => Promise.reject(new Error('Failed to initiate SSO login: 503')));
      renderSessionExpired({ onLogIn });

      fireEvent.click(logInButton());

      expect(await screen.findByText('Could not start the login. Try again.')).toBeTruthy();
      expect(logInButton().getAttribute('aria-busy')).toBeNull();
    });
  });

  describe('when the host has no way to log in', () => {
    it('explains the session expired without a log in button', () => {
      renderSessionExpired();

      expect(screen.getByRole('heading', { name: 'Session Expired' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Log in' })).toBeNull();
    });
  });

  describe('when it fills its container', () => {
    it('places the message in the full-height container', () => {
      renderSessionExpired({ variant: 'fill' });

      const fill = document.querySelector('[data-slot="empty-state-fill"]');
      expect(fill?.contains(screen.getByRole('heading', { name: 'Session Expired' }))).toBe(true);
    });
  });
});
