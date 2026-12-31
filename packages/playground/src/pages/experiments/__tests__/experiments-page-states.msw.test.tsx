import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import { screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import ExperimentsPage from '../index';
import {
  renamedPostgresWithMetrics,
  storageWithoutMetrics,
} from '@/domains/configuration/hooks/__tests__/fixtures/observability-storage-capabilities';
import { buildDataset, buildListDatasetsResponse } from '@/domains/datasets/components/__tests__/fixtures/datasets';
import {
  buildListExperimentsResponse,
  emptyReviewSummary,
  experiments,
  noAgents,
  noProcessors,
  noScorers,
  noWorkflows,
} from '@/domains/experiments/components/__tests__/fixtures/experiments';
import {
  experimentsDurationBreakdown,
  experimentsTokenBreakdown,
} from '@/domains/experiments/components/__tests__/fixtures/experiments-list-metrics';
import { TestLinkProvider } from '@/test/link-provider';
import { server } from '@/test/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

const measured = experiments[0];
const dataset = buildDataset({ id: 'dataset-1', name: 'Dataset One' });

/** Whether a metrics breakdown request groups by metric name (tokens) rather than by experiment only (durations). */
function groupsByName(body: unknown): boolean {
  if (typeof body !== 'object' || body === null || !('groupBy' in body)) return false;
  return Array.isArray(body.groupBy) && body.groupBy.includes('name');
}

/** A response the test releases when it wants: the request stays pending until then. */
function gate() {
  let release = () => {};
  const released = new Promise<void>(resolve => {
    release = resolve;
  });
  return { released, release };
}

function setupHandlers({
  capabilities = storageWithoutMetrics,
  experimentsGate,
  metricsGate,
  reviewResponse = () => HttpResponse.json(emptyReviewSummary),
}: {
  capabilities?: GetObservabilityCapabilitiesResponse;
  experimentsGate?: Promise<void>;
  metricsGate?: Promise<void>;
  reviewResponse?: () => Response | Promise<Response>;
} = {}) {
  server.use(
    http.get(`${TEST_BASE_URL}/api/observability/capabilities`, () => HttpResponse.json(capabilities)),
    http.get(`${TEST_BASE_URL}/api/agents`, () => HttpResponse.json(noAgents)),
    http.get(`${TEST_BASE_URL}/api/workflows`, () => HttpResponse.json(noWorkflows)),
    http.get(`${TEST_BASE_URL}/api/processors`, () => HttpResponse.json(noProcessors)),
    http.get(`${TEST_BASE_URL}/api/scores/scorers`, () => HttpResponse.json(noScorers)),
    http.get(`${TEST_BASE_URL}/api/datasets`, () => HttpResponse.json(buildListDatasetsResponse([dataset]))),
    http.get(`${TEST_BASE_URL}/api/experiments`, async () => {
      await experimentsGate;
      return HttpResponse.json(buildListExperimentsResponse([measured]));
    }),
    http.get(`${TEST_BASE_URL}/api/experiments/review-summary`, reviewResponse),
    http.post(`${TEST_BASE_URL}/api/observability/metrics/breakdown`, async ({ request }) => {
      await metricsGate;
      const body: unknown = await request.json();
      return HttpResponse.json(groupsByName(body) ? experimentsTokenBreakdown : experimentsDurationBreakdown);
    }),
  );
}

const renderPage = () =>
  renderWithProviders(
    <TestLinkProvider>
      <ExperimentsPage />
    </TestLinkProvider>,
    { router: { initialEntries: ['/experiments'] } },
  );

const findRow = () => screen.findByRole('link', { name: /entity-extraction \/ model-a/ });

describe('Experiments page states', () => {
  describe('when the experiments are loading', () => {
    it('shows the list skeleton under the filters', async () => {
      const experimentsResponse = gate();
      setupHandlers({ experimentsGate: experimentsResponse.released });
      renderPage();

      expect(await screen.findByRole('status', { name: 'Loading experiments' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'New experiment' })).toBeTruthy();

      experimentsResponse.release();
      expect(await findRow()).toBeTruthy();
      expect(screen.queryByRole('status', { name: 'Loading experiments' })).toBeNull();
    });
  });

  describe('when the experiments have loaded but their usage is still loading', () => {
    it('marks the usage of each row as loading, then shows it', async () => {
      const metricsResponse = gate();
      setupHandlers({ capabilities: renamedPostgresWithMetrics, metricsGate: metricsResponse.released });
      renderPage();

      const row = await findRow();
      expect(within(row).getByLabelText('Loading usage for entity-extraction / model-a')).toBeTruthy();

      metricsResponse.release();
      expect(await within(await findRow()).findByText('12.4K')).toBeTruthy();
    });
  });

  describe('when the review summary is still loading', () => {
    it('marks the review of each row as loading', async () => {
      const reviewResponse = gate();
      setupHandlers({
        reviewResponse: async () => {
          await reviewResponse.released;
          return HttpResponse.json(emptyReviewSummary);
        },
      });
      renderPage();

      const row = await findRow();
      expect(within(row).getByLabelText('Loading review for entity-extraction / model-a')).toBeTruthy();
      reviewResponse.release();
    });
  });

  describe('when the review summary failed to load', () => {
    it('says the review is unavailable instead of showing no review', async () => {
      setupHandlers({ reviewResponse: () => HttpResponse.json({ error: 'boom' }, { status: 500 }) });
      renderPage();

      const row = await findRow();
      expect(await within(row).findByLabelText('Review unavailable for entity-extraction / model-a')).toBeTruthy();
    });
  });

  describe('when the experiments failed to load', () => {
    it('says why instead of the list', async () => {
      setupHandlers();
      server.use(
        http.get(`${TEST_BASE_URL}/api/experiments`, () =>
          HttpResponse.json({ error: 'Storage offline' }, { status: 500 }),
        ),
      );
      renderPage();

      expect(await screen.findByText('Failed to load experiments')).toBeTruthy();
      expect(screen.queryByRole('status', { name: 'Loading experiments' })).toBeNull();
    });
  });
});
