import type {
  DatasetExperiment,
  DatasetExperimentResult,
  DatasetRecord,
  UpdateExperimentResultParams,
} from '@mastra/client-js';
import { useDatasetMutations } from '@mastra/react/hooks/datasets';
import { useExperimentsForDatasetFilter } from '@mastra/react/hooks/experiments';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse, delay } from 'msw';
import { describe, expect, it, vi } from 'vitest';

import { DatasetReview, DatasetReviewSkeleton } from '../dataset-review';
import { emptyScoresResponse } from '@/domains/experiments/__tests__/fixtures/experiment-item-route';
import { noScorers } from '@/domains/experiments/components/__tests__/fixtures/target-registries';
import { metricsUnavailableCapabilities } from '@/pages/traces/__tests__/fixtures/traces';
import { server } from '@/test/msw-server';
import { makeWrapper, renderWithProviders } from '@/test/render';

const dataset: DatasetRecord = {
  id: 'ds-1',
  name: 'Dataset One',
  version: 1,
  createdAt: '2026-08-25T10:00:00.000Z',
  updatedAt: '2026-08-25T10:00:00.000Z',
};

const makeExperiment = (id: string): DatasetExperiment => ({
  id,
  datasetId: 'ds-1',
  datasetVersion: 1,
  agentVersion: null,
  targetType: 'agent',
  targetId: 'chef-agent',
  provenance: null,
  runnerAttestation: null,
  experimentSetId: null,
  comparisonId: null,
  variantId: null,
  trialIndex: 0,
  status: 'completed',
  totalItems: 1,
  succeededCount: 1,
  failedCount: 0,
  skippedCount: 0,
  startedAt: '2026-08-25T10:00:00.000Z',
  completedAt: '2026-08-25T10:05:00.000Z',
  createdAt: '2026-08-25T10:00:00.000Z',
  updatedAt: '2026-08-25T10:05:00.000Z',
});

const makeResult = (id: string, experimentId: string, input: string): DatasetExperimentResult => ({
  id,
  targetType: 'workflow',
  experimentId,
  itemId: `item-${id}`,
  itemDatasetVersion: 1,
  input,
  output: `output for ${input}`,
  groundTruth: null,
  error: null,
  startedAt: '2026-08-25T10:00:00.000Z',
  completedAt: '2026-08-25T10:01:00.000Z',
  retryCount: 0,
  traceId: null,
  status: 'needs-review',
  tags: [],
  scores: [],
  createdAt: '2026-08-25T10:00:00.000Z',
});

const resultsByExperiment: Record<string, DatasetExperimentResult[]> = {
  'exp-1': [makeResult('r-1', 'exp-1', 'exp one input')],
  'exp-2': [makeResult('r-2', 'exp-2', 'exp two input')],
};

// Experiments and results resolve slowly so the component mounts before the review
// queue is known — the deep-link case (`/experiments/review-queue?experiment=<id>&review=<resultId>`)
// on a cold cache.
const setupHandlers = () => {
  server.use(
    http.get('*/api/datasets/ds-1', () => HttpResponse.json(dataset)),
    http.get('*/api/experiments', async () => {
      await delay(50);
      return HttpResponse.json({
        experiments: [makeExperiment('exp-1'), makeExperiment('exp-2')],
        pagination: { total: 2, page: 0, perPage: 100, hasMore: false },
      });
    }),
    http.get('*/api/datasets/:datasetId/experiments/:experimentId/results', async ({ params }) => {
      await delay(50);
      const results = resultsByExperiment[String(params.experimentId)] ?? [];
      return HttpResponse.json({
        results,
        pagination: { total: results.length, page: 0, perPage: 100, hasMore: false },
      });
    }),
  );
};

/** A host that loads the experiments itself: the review skeleton until they arrive, then the queue of one of them. */
function HostOfExperiment({ experimentId }: { experimentId: string }) {
  const { data, isLoading } = useExperimentsForDatasetFilter({ datasetId: undefined, target: {} });
  if (isLoading || !data) return <DatasetReviewSkeleton />;
  return (
    <DatasetReview
      withFeedback
      scope={{ experiments: data.experiments.filter(experiment => experiment.id === experimentId) }}
    />
  );
}

function SendToReview() {
  const { updateExperimentResult } = useDatasetMutations();
  return (
    <button
      onClick={() =>
        updateExperimentResult.mutate({
          datasetId: 'ds-1',
          experimentId: 'exp-1',
          resultId: 'r-1',
          status: 'needs-review',
        })
      }
    >
      Send to Review
    </button>
  );
}

describe('DatasetReview with a parent experiment source', () => {
  describe('when a result is sent to review and completed', () => {
    it('persists the transition through invalidation and a fresh mount', async () => {
      let persisted: DatasetExperimentResult = { ...makeResult('r-1', 'exp-1', 'persisted input'), status: null };
      server.use(
        http.get('*/api/datasets/:datasetId/experiments/:experimentId/results', () =>
          HttpResponse.json({ results: [persisted], pagination: { total: 1, page: 0, perPage: 100, hasMore: false } }),
        ),
        http.patch<never, UpdateExperimentResultParams>(
          '*/api/datasets/ds-1/experiments/exp-1/results/r-1',
          async ({ request }) => {
            const body = await request.json();
            persisted = { ...persisted, status: body.status ?? null };
            return HttpResponse.json(persisted);
          },
        ),
      );
      const first = renderWithProviders(
        <>
          <SendToReview />
          <DatasetReview withFeedback scope={{ experiments: [makeExperiment('exp-1')] }} />
        </>,
      );
      expect(await screen.findByText('No items to review')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Send to Review' }));
      expect(await screen.findByText(/persisted input/)).toBeTruthy();
      fireEvent.click(screen.getAllByRole('checkbox')[0]);
      fireEvent.click(screen.getByRole('button', { name: 'Mark as reviewed' }));
      expect(await screen.findByText('No items to review')).toBeTruthy();
      await waitFor(() => expect(persisted.status).toBe('complete'));
      fireEvent.click(screen.getByRole('combobox'));
      fireEvent.pointerDown(screen.getByRole('option', { name: 'Completed' }), { pointerType: 'mouse' });
      fireEvent.click(screen.getByRole('option', { name: 'Completed' }), { detail: 1 });
      expect(await screen.findByText(/persisted input/)).toBeTruthy();
      first.unmount();
      renderWithProviders(<DatasetReview withFeedback scope={{ experiments: [makeExperiment('exp-1')] }} />);
      expect(await screen.findByText('No items to review')).toBeTruthy();
      fireEvent.click(screen.getByRole('combobox'));
      fireEvent.pointerDown(screen.getByRole('option', { name: 'Completed' }), { pointerType: 'mouse' });
      fireEvent.click(screen.getByRole('option', { name: 'Completed' }), { detail: 1 });
      expect(await screen.findByText(/persisted input/)).toBeTruthy();
    });
  });

  describe('when the parent is still loading its experiments', () => {
    it('shows the queue skeleton, then the queue of the experiments it loaded', async () => {
      setupHandlers();
      renderWithProviders(<HostOfExperiment experimentId="exp-2" />);

      expect(screen.getByRole('status', { name: 'Loading review items' })).toBeTruthy();
      expect(screen.queryByText('No items to review')).toBeNull();

      expect(await screen.findByText(/exp two input/)).toBeTruthy();
      expect(screen.queryByText(/exp one input/)).toBeNull();
    });
  });

  describe('when the parent supplies an empty list', () => {
    it('shows an empty queue without discovering experiments', async () => {
      setupHandlers();
      const discover = vi.fn(() =>
        HttpResponse.json({ experiments: [], pagination: { total: 0, page: 0, perPage: 100, hasMore: false } }),
      );
      server.use(http.get('*/api/experiments', discover));
      renderWithProviders(<DatasetReview withFeedback scope={{ experiments: [] }} />);

      expect(await screen.findByText('No items to review')).toBeTruthy();
      expect(discover).not.toHaveBeenCalled();
    });
  });

  describe('when the parent supplies a restricted list', () => {
    it('shows only results from that list without discovering experiments', async () => {
      setupHandlers();
      const discover = vi.fn(() =>
        HttpResponse.json({ experiments: [], pagination: { total: 0, page: 0, perPage: 100, hasMore: false } }),
      );
      server.use(http.get('*/api/experiments', discover));
      renderWithProviders(<DatasetReview withFeedback scope={{ experiments: [makeExperiment('exp-2')] }} />);
      expect(await screen.findByText(/exp two input/)).toBeTruthy();
      expect(screen.queryByText(/exp one input/)).toBeNull();
      expect(discover).not.toHaveBeenCalled();
    });
  });
});

describe('DatasetReview scoped to an experiment', () => {
  describe('when mounted before the review queue has loaded', () => {
    it('shows that experiment’s review items once they arrive', async () => {
      setupHandlers();
      renderWithProviders(<DatasetReview withFeedback datasetId="ds-1" scope={{ experimentId: 'exp-2' }} />);

      expect(await screen.findByText(/exp two input/)).toBeTruthy();
      expect(screen.queryByText(/exp one input/)).toBeNull();
    });

    it('never flashes the empty state while the dataset experiments are still loading', async () => {
      setupHandlers();
      renderWithProviders(<DatasetReview withFeedback datasetId="ds-1" scope={{ experimentId: 'exp-2' }} />);

      // Before any request resolves the queue is unknown: a spinner, not "No items to review".
      expect(screen.queryByText('No items to review')).toBeNull();
      await screen.findByText(/exp two input/);
    });
  });
});

describe('DatasetReview without a scope', () => {
  it('lists review items from every experiment in the project', async () => {
    setupHandlers();
    renderWithProviders(<DatasetReview withFeedback />);

    expect(await screen.findByText(/exp one input/)).toBeTruthy();
    expect(await screen.findByText(/exp two input/)).toBeTruthy();
  });

  // Flagging a result elsewhere (experiment page) invalidates the cached queue; when the
  // user comes back, the stale snapshot must not stick — the refetched one has to win.
  it('shows a result flagged elsewhere when returning with a stale cached queue', async () => {
    const results: DatasetExperimentResult[] = [];
    server.use(
      http.get('*/api/experiments', () =>
        HttpResponse.json({
          experiments: [makeExperiment('exp-1')],
          pagination: { total: 1, page: 0, perPage: 100, hasMore: false },
        }),
      ),
      http.get('*/api/datasets/:datasetId/experiments/:experimentId/results', () =>
        HttpResponse.json({ results, pagination: { total: results.length, page: 0, perPage: 100, hasMore: false } }),
      ),
    );

    const { wrapper, queryClient } = makeWrapper();
    const first = render(<DatasetReview withFeedback />, { wrapper });
    expect(await screen.findByText('No items to review')).toBeTruthy();
    first.unmount();

    results.push(makeResult('r-1', 'exp-1', 'freshly flagged input'));
    await queryClient.invalidateQueries({ queryKey: ['review-items'] });

    render(<DatasetReview withFeedback />, { wrapper });
    expect(await screen.findByText(/freshly flagged input/)).toBeTruthy();
  });
});

describe('DatasetReview with an open agent result', () => {
  describe('when the result was produced by an agent', () => {
    const agentResult: DatasetExperimentResult = {
      ...makeResult('r-1', 'exp-1', 'pancake input'),
      targetType: 'agent',
      output: { text: 'Whisk the egg whites separately.' },
    };

    const renderOpenResult = () => {
      server.use(
        http.get('*/api/datasets/:datasetId/experiments/:experimentId/results', () =>
          HttpResponse.json({
            results: [agentResult],
            pagination: { total: 1, page: 0, perPage: 100, hasMore: false },
          }),
        ),
        http.get('*/api/scores/run/:experimentId', () => HttpResponse.json(emptyScoresResponse)),
        http.get('*/api/scores/scorers', () => HttpResponse.json(noScorers)),
        http.get('*/api/observability/capabilities', () => HttpResponse.json(metricsUnavailableCapabilities)),
      );
      renderWithProviders(
        <DatasetReview withFeedback scope={{ experiments: [makeExperiment('exp-1')] }} featuredItemId="r-1" />,
      );
    };

    it('shows the agent answer as text rather than raw JSON', async () => {
      renderOpenResult();

      const panel = await screen.findByRole('dialog', { name: 'Review item r-1' });
      expect(await within(panel).findByText('Whisk the egg whites separately.')).toBeTruthy();
      expect(within(panel).queryByText(/"text":/)).toBeNull();
    });

    it('shows how long the run took', async () => {
      renderOpenResult();

      const panel = await screen.findByRole('dialog', { name: 'Review item r-1' });
      expect(await within(panel).findByText('Duration')).toBeTruthy();
    });
  });
});

describe('DatasetReview scoped to an agent', () => {
  describe('when onCreateScorer is provided and review items are loaded', () => {
    it('calls onCreateScorer with the visible items input/output', async () => {
      setupHandlers();
      const onCreateScorer = vi.fn();
      renderWithProviders(
        <DatasetReview
          withFeedback
          scope={{ targetType: 'agent', targetId: 'chef-agent' }}
          onCreateScorer={onCreateScorer}
        />,
      );

      await screen.findByText(/exp one input/);
      await screen.findByText(/exp two input/);
      fireEvent.click(screen.getByRole('button', { name: 'Create scorer' }));

      expect(onCreateScorer).toHaveBeenCalledTimes(1);
      expect(onCreateScorer.mock.calls[0]?.[0]).toEqual(
        expect.arrayContaining([
          { input: 'exp one input', output: 'output for exp one input' },
          { input: 'exp two input', output: 'output for exp two input' },
        ]),
      );
    });
  });

  describe('when onCreateScorer is not provided', () => {
    it('does not render the Create scorer action', async () => {
      setupHandlers();
      renderWithProviders(<DatasetReview withFeedback scope={{ targetType: 'agent', targetId: 'chef-agent' }} />);

      await screen.findByText(/exp one input/);
      expect(screen.queryByRole('button', { name: 'Create scorer' })).toBeNull();
    });
  });
});
