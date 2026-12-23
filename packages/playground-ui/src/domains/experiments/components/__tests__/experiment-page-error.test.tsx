// @vitest-environment jsdom
import { MastraClientError } from '@mastra/client-js';
import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ExperimentNotFound } from '../experiment-not-found';
import { ExperimentPageError } from '../experiment-page-error';
import { SessionExpired } from '@/domains/auth/components/session-expired';
import { TestLinkProvider } from '@/test/link-provider';
import { recordRequests } from '@/test/record-requests';
import { renderWithProviders } from '@/test/render';

const httpError = (status: number, message = `HTTP ${status}`) =>
  new MastraClientError(status, `Status ${status}`, message);

const renderError = (error: unknown) =>
  renderWithProviders(
    <TestLinkProvider>
      <ExperimentPageError
        error={error}
        experimentId="exp-1"
        experimentsHref="/experiments"
        sessionExpired={<SessionExpired />}
      />
    </TestLinkProvider>,
  );

describe('ExperimentPageError', () => {
  describe('when no experiment has the id', () => {
    it('says so and links back to the experiments without sending a request', () => {
      const requests = recordRequests();

      renderError(httpError(404));

      expect(screen.getByText('Experiment not found')).toBeTruthy();
      expect(screen.getByRole('link', { name: 'Back to experiments' }).getAttribute('href')).toBe('/experiments');
      expect(requests).toEqual([]);
    });
  });

  describe('when the session expired', () => {
    it('asks to log in again', () => {
      renderError(httpError(401));

      expect(screen.getByText('Session Expired')).toBeTruthy();
    });
  });

  describe('when the user may not read datasets', () => {
    it('says so', () => {
      renderError(httpError(403));

      expect(screen.getByText(/access datasets/)).toBeTruthy();
    });
  });

  describe('when the experiment failed for another reason', () => {
    it('says the experiment failed to load and why', () => {
      renderError(new Error('Server down'));

      expect(screen.getByText('Failed to load experiment')).toBeTruthy();
      expect(screen.getByText('Server down')).toBeTruthy();
    });
  });
});

describe('ExperimentNotFound', () => {
  it('names the id the host asked for', () => {
    renderWithProviders(
      <TestLinkProvider>
        <ExperimentNotFound experimentId="exp-1" experimentsHref="/experiments" />
      </TestLinkProvider>,
    );

    expect(screen.getByText('No experiment with id "exp-1".')).toBeTruthy();
  });
});
