// @vitest-environment jsdom
import { MastraClientError } from '@mastra/client-js';
import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { DatasetsPageError } from '../datasets-page-error';
import { DatasetsPageLayout } from '../datasets-page-layout';
import { SessionExpired } from '@/domains/auth/components/session-expired';
import { recordRequests } from '@/test/record-requests';
import { renderWithProviders } from '@/test/render';

/** The host's login: it leaves the page, so it never settles here. */
const startLogin = () => new Promise<void>(() => {});

const httpError = (status: number, message = `HTTP ${status}`) =>
  new MastraClientError(status, `Status ${status}`, message);

describe('DatasetsPageLayout', () => {
  describe('when the host fills its slots', () => {
    it('places the breadcrumbs, the header actions, the toolbar and the body', () => {
      renderWithProviders(
        <DatasetsPageLayout
          breadcrumbs={<nav aria-label="Breadcrumb">Datasets</nav>}
          headerActions={<button type="button">New dataset</button>}
          toolbar={<div role="toolbar" aria-label="Filters" />}
        >
          <p>Body</p>
        </DatasetsPageLayout>,
      );

      expect(screen.getByRole('heading', { level: 1, name: 'Datasets' })).toBeTruthy();
      expect(screen.getByRole('navigation', { name: 'Breadcrumb' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'New dataset' })).toBeTruthy();
      expect(screen.getByRole('toolbar', { name: 'Filters' })).toBeTruthy();
      expect(screen.getByText('Body')).toBeTruthy();
    });
  });
});

describe('DatasetsPageError', () => {
  describe('when the session expired', () => {
    it("shows the host's way to log in again, without sending a request", () => {
      const requests = recordRequests();

      renderWithProviders(
        <DatasetsPageError
          error={httpError(401)}
          sessionExpired={<SessionExpired variant="fill" onLogIn={startLogin} />}
        />,
      );

      expect(screen.getByText('Session Expired')).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Log in' })).toBeTruthy();
      expect(requests).toEqual([]);
    });

    it('says why the datasets failed when the host offers no way to log in', () => {
      renderWithProviders(<DatasetsPageError error={httpError(401, 'Token expired')} />);

      expect(screen.getByText('Failed to load datasets')).toBeTruthy();
      expect(screen.getByText('Token expired')).toBeTruthy();
    });
  });

  describe('when the user may not read datasets', () => {
    it('says so', () => {
      renderWithProviders(<DatasetsPageError error={httpError(403)} />);

      expect(screen.getByText('Permission Denied')).toBeTruthy();
      expect(screen.getByText(/access datasets/)).toBeTruthy();
    });
  });

  describe('when the datasets failed for another reason', () => {
    it('says the datasets failed to load and why', () => {
      renderWithProviders(<DatasetsPageError error={new Error('Server down')} />);

      expect(screen.getByText('Failed to load datasets')).toBeTruthy();
      expect(screen.getByText('Server down')).toBeTruthy();
    });
  });
});
