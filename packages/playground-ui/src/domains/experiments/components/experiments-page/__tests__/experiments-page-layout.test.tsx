// @vitest-environment jsdom
import { MastraClientError } from '@mastra/client-js';
import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { ExperimentsPageError, ExperimentsPageLayout } from '../index';
import { SessionExpired } from '@/domains/auth/components/session-expired';
import { recordRequests } from '@/test/record-requests';
import { renderWithProviders } from '@/test/render';

const httpError = (status: number, message = `HTTP ${status}`) =>
  new MastraClientError(status, `Status ${status}`, message);

describe('ExperimentsPageLayout', () => {
  describe('when the host fills its slots', () => {
    it('places the breadcrumbs, the header actions, the toolbar and the body', () => {
      renderWithProviders(
        <ExperimentsPageLayout
          breadcrumbs={<nav aria-label="Breadcrumb">Experiments</nav>}
          headerActions={<button type="button">New experiment</button>}
          toolbar={<div role="toolbar" aria-label="Filters" />}
        >
          <p>Body</p>
        </ExperimentsPageLayout>,
      );

      expect(screen.getByRole('heading', { level: 1, name: 'Experiments' })).toBeTruthy();
      expect(screen.getByRole('navigation', { name: 'Breadcrumb' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'New experiment' })).toBeTruthy();
      expect(screen.getByRole('toolbar', { name: 'Filters' })).toBeTruthy();
      expect(screen.getByText('Body')).toBeTruthy();
    });
  });
});

describe('ExperimentsPageError', () => {
  describe('when the session expired', () => {
    it('asks to log in again without sending a request', () => {
      const requests = recordRequests();

      renderWithProviders(
        <ExperimentsPageError error={httpError(401)} sessionExpired={<SessionExpired variant="fill" />} />,
      );

      expect(screen.getByText('Session Expired')).toBeTruthy();
      expect(requests).toEqual([]);
    });
  });

  describe('when the user may not read experiments', () => {
    it('says so', () => {
      renderWithProviders(<ExperimentsPageError error={httpError(403)} />);

      expect(screen.getByText(/access experiments/)).toBeTruthy();
    });
  });

  describe('when the user may not read the datasets the page names', () => {
    it('names the datasets as the missing permission', () => {
      renderWithProviders(<ExperimentsPageError error={httpError(403)} resource="datasets" />);

      expect(screen.getByText(/access datasets/)).toBeTruthy();
    });
  });

  describe('when the experiments failed for another reason', () => {
    it('says the experiments failed to load and why', () => {
      renderWithProviders(<ExperimentsPageError error={new Error('Server down')} />);

      expect(screen.getByText('Failed to load experiments')).toBeTruthy();
      expect(screen.getByText('Server down')).toBeTruthy();
    });
  });
});
