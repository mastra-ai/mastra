// @vitest-environment jsdom
import type { DatasetExperiment } from '@mastra/client-js';
import type { ExperimentListMetrics } from '@mastra/react/hooks/experiments';
import { screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { completedExperiment, experiments } from '../../__tests__/fixtures/experiments';

import { ExperimentsList, filterExperiments } from '../index';
import type { ExperimentsListProps, ExperimentsListRowsProps } from '../index';
import { LoadingMore } from '@/ds/components/LoadingMore';
import { TestLinkProvider } from '@/test/link-provider';
import { recordRequests } from '@/test/record-requests';
import { renderWithProviders } from '@/test/render';

const renderList = ({
  shown = experiments,
  root,
  rows,
  footer,
}: {
  shown?: DatasetExperiment[];
  root?: Partial<Omit<ExperimentsListProps, 'experiments' | 'children'>>;
  rows?: ExperimentsListRowsProps;
  footer?: ReactNode;
} = {}) =>
  renderWithProviders(
    <TestLinkProvider>
      <ExperimentsList experiments={shown} {...root}>
        <ExperimentsList.Header />
        <ExperimentsList.Rows {...rows} />
        {footer}
      </ExperimentsList>
    </TestLinkProvider>,
  );

const modelA = completedExperiment;
const rowOf = (name: string | RegExp) => screen.getByRole('link', { name });

describe('ExperimentsList', () => {
  describe('when it renders the experiments the host loaded', () => {
    it('sends no request of its own', () => {
      const requests = recordRequests();

      renderList();

      expect(rowOf(/entity-extraction \/ model-a/)).toBeTruthy();
      expect(requests).toEqual([]);
    });

    it('shows each experiment name as the primary label', () => {
      renderList();

      expect(screen.getByText('entity-extraction / model-a')).toBeTruthy();
      expect(screen.getByText('entity-extraction / model-b')).toBeTruthy();
    });

    it('shows the description in its own column', () => {
      renderList();

      expect(screen.getByText('Description')).toBeTruthy();
      expect(screen.getByText('Entity extraction evaluation using Model B')).toBeTruthy();
    });

    it('links each row to the experiment by its full id', () => {
      renderList();

      const link = rowOf(/entity-extraction \/ model-a/);
      expect(link.getAttribute('href')).toBe('/experiments/a1b2c3d4-0000-0000-0000-000000000001');
      expect(within(link).getByText('Entity extraction evaluation using Model A')).toBeTruthy();
    });

    it('qualifies a finished status as the run finishing, not the scores being good', () => {
      renderList({ shown: [modelA] });

      expect(screen.getByText('Run completed')).toBeTruthy();
      expect(screen.queryByText('completed')).toBeNull();
    });
  });

  describe('when an experiment has no name', () => {
    it('falls back to a readable id as the label', () => {
      renderList();

      expect(screen.getByText('Experiment #c0ffee00')).toBeTruthy();
    });
  });

  describe('when an experiment name is an empty string', () => {
    it('falls back to a readable id and still links by the full id', () => {
      renderList();

      expect(screen.getByText('Experiment #b1a11c00')).toBeTruthy();
      expect(rowOf(/b1a11c00/).getAttribute('href')).toBe('/experiments/b1a11c00-0000-0000-0000-000000000004');
    });
  });

  describe('when the host knows the dataset names', () => {
    it('names the dataset of each experiment', () => {
      renderList({ shown: [modelA], rows: { datasetNames: new Map([['dataset-1', 'Support tickets']]) } });

      expect(within(rowOf(/model-a/)).getByText('Support tickets')).toBeTruthy();
    });
  });

  describe('when the dataset of an experiment is not among the names', () => {
    it('shows its short id instead', () => {
      renderList({ shown: [{ ...modelA, datasetId: 'd47a5e70-0000-0000-0000-000000000009' }] });

      expect(within(rowOf(/model-a/)).getByText('d47a5e70')).toBeTruthy();
    });
  });

  describe('when the host narrows the experiments with filterExperiments', () => {
    it('lists only the experiments matching the search', () => {
      const filters = { search: 'model-b', statusFilter: 'all', datasetFilter: 'all' };

      renderList({ shown: filterExperiments(experiments, filters) });

      expect(screen.getByText('entity-extraction / model-b')).toBeTruthy();
      expect(screen.queryByText('entity-extraction / model-a')).toBeNull();
    });
  });

  describe('when an experiment is selected but the host lists none', () => {
    it('leaves the select-all checkbox unchecked', () => {
      renderList({
        shown: [],
        root: {
          selection: { selectedExperimentIds: [modelA.id], onToggleSelection: vi.fn(), onToggleAll: vi.fn() },
        },
      });

      expect(screen.getByRole('checkbox', { name: 'Select all experiments' }).getAttribute('aria-checked')).toBe(
        'false',
      );
    });
  });

  describe('when experiments are selected for comparison', () => {
    it('marks the first pick as the baseline', () => {
      renderList({
        root: {
          selection: { selectedExperimentIds: [modelA.id], onToggleSelection: vi.fn(), onToggleAll: vi.fn() },
        },
      });

      expect(within(rowOf(/model-a/)).getByText('Baseline')).toBeTruthy();
    });

    it('toggles every listed experiment from the select-all checkbox', () => {
      const onToggleAll = vi.fn();
      renderList({ root: { selection: { selectedExperimentIds: [], onToggleSelection: vi.fn(), onToggleAll } } });

      screen.getByRole('checkbox', { name: 'Select all experiments' }).click();

      expect(onToggleAll).toHaveBeenCalledWith(experiments.map(experiment => experiment.id));
    });
  });

  describe('when the host renders the no-match footer', () => {
    it('says that no experiment matches the filters', () => {
      renderList({ shown: [], footer: <ExperimentsList.NoMatch /> });

      expect(screen.getByText('No experiments match your filters')).toBeTruthy();
    });
  });

  describe('when the host loads the next page', () => {
    it('announces that more experiments are loading', () => {
      renderList({ footer: <LoadingMore loading label="Loading more experiments" /> });

      expect(screen.getByRole('status', { name: 'Loading more experiments' })).toBeTruthy();
    });
  });

  describe('when the host loads the first page', () => {
    it('announces the list as loading', () => {
      renderWithProviders(<ExperimentsList.Skeleton />);

      expect(screen.getByRole('status', { name: 'Loading experiments' })).toBeTruthy();
    });
  });

  describe('when the store serves metrics', () => {
    const metrics: ExperimentListMetrics = { avgDurationMs: 1500, inputTokens: 1200, outputTokens: 300 };
    const usageRoot = { showUsage: true };

    it('shows the usage headers', () => {
      renderList({ root: usageRoot, rows: { usage: () => <ExperimentsList.Usage /> } });

      expect(screen.getByText('Avg duration')).toBeTruthy();
      expect(screen.getByText('Tokens')).toBeTruthy();
      expect(screen.getByText('Cost')).toBeTruthy();
    });

    it('shows the usage of each experiment once the host has it', () => {
      renderList({
        shown: [modelA],
        root: usageRoot,
        rows: { usage: () => <ExperimentsList.Usage metrics={metrics} /> },
      });

      const row = rowOf(/model-a/);
      expect(within(row).getByText('1.5K')).toBeTruthy();
      expect(within(row).getByText('1.5s')).toBeTruthy();
    });

    it('marks the usage as loading while the host loads it', () => {
      renderList({
        shown: [modelA],
        root: usageRoot,
        rows: { usage: experiment => <ExperimentsList.UsageSkeleton experiment={experiment} /> },
      });

      expect(screen.getByLabelText('Loading usage for entity-extraction / model-a')).toBeTruthy();
    });

    it('says the usage is unavailable when the host failed to load it', () => {
      renderList({
        shown: [modelA],
        root: usageRoot,
        rows: { usage: experiment => <ExperimentsList.UsageError experiment={experiment} /> },
      });

      expect(screen.getByLabelText('Usage unavailable for entity-extraction / model-a')).toBeTruthy();
    });
  });

  describe('when the store cannot serve metrics', () => {
    it('shows no usage columns', () => {
      renderList();

      expect(screen.queryByText('Avg duration')).toBeNull();
    });
  });

  describe('when the host has the review summary', () => {
    it('shows how many results of the experiment wait for review', () => {
      renderList({
        shown: [modelA],
        rows: { review: () => <ExperimentsList.Review review={{ needsReview: 2, complete: 1, total: 3 }} /> },
      });

      expect(within(rowOf(/model-a/)).getByText('2 pending')).toBeTruthy();
    });

    it('marks the review as loading while the host loads it', () => {
      renderList({
        shown: [modelA],
        rows: { review: experiment => <ExperimentsList.ReviewSkeleton experiment={experiment} /> },
      });

      expect(screen.getByLabelText('Loading review for entity-extraction / model-a')).toBeTruthy();
    });

    it('says the review is unavailable when the host failed to load it', () => {
      renderList({
        shown: [modelA],
        rows: { review: experiment => <ExperimentsList.ReviewError experiment={experiment} /> },
      });

      expect(screen.getByLabelText('Review unavailable for entity-extraction / model-a')).toBeTruthy();
    });
  });
});
