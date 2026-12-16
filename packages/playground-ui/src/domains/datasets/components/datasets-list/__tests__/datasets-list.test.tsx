// @vitest-environment jsdom
import type { DatasetRecord } from '@mastra/client-js';
import { fireEvent, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { DatasetsList } from '../index';

import type { DatasetsListRowsProps } from '../index';
import { datasets, experiments, mixedExperiments } from './fixtures/datasets';
import { LoadingMore } from '@/ds/components/LoadingMore';
import { expectComputedTag } from '@/test/computed-tag';
import { TestLinkProvider } from '@/test/link-provider';
import { recordRequests } from '@/test/record-requests';
import { renderWithProviders } from '@/test/render';

type ExperimentRefs = Parameters<typeof DatasetsList.ExperimentsSummary>[0]['experiments'];

const summaryOf =
  (list: ExperimentRefs): DatasetsListRowsProps['summary'] =>
  dataset => <DatasetsList.ExperimentsSummary dataset={dataset} experiments={list} />;

const renderList = ({
  shown = datasets,
  rows = { summary: summaryOf(experiments) },
  footer,
}: {
  shown?: DatasetRecord[];
  rows?: DatasetsListRowsProps;
  footer?: ReactNode;
} = {}) =>
  renderWithProviders(
    <TestLinkProvider>
      <DatasetsList datasets={shown}>
        <DatasetsList.Header />
        <DatasetsList.Rows {...rows} />
        {footer}
      </DatasetsList>
    </TestLinkProvider>,
  );

describe('DatasetsList', () => {
  describe('when it renders the datasets the host loaded', () => {
    it('sends no request of its own', () => {
      const requests = recordRequests();

      renderList();

      expect(screen.getByRole('link', { name: /Dataset A/ })).toBeTruthy();
      expect(requests).toEqual([]);
    });

    it('links each row to its dataset page', () => {
      renderList();

      const row = screen.getByRole('link', { name: /Dataset A/ });
      expect(row.getAttribute('href')).toBe('/datasets/ds-a');
      expect(within(row).getByText('v3')).toBeTruthy();
    });

    it('shows the first two tags with an overflow count', () => {
      renderList();

      const row = screen.getByRole('link', { name: /Dataset A/ });
      expect(within(row).getByText('support')).toBeTruthy();
      expect(within(row).getByText('english')).toBeTruthy();
      expect(within(row).queryByText('reviewed')).toBeNull();
      expect(within(row).getByText('+1')).toBeTruthy();
      expect(within(row).getByTitle('support, english, reviewed')).toBeTruthy();
    });

    it('renders each visible tag with colors computed from its value', () => {
      renderList();

      const row = screen.getByRole('link', { name: /Dataset A/ });
      expectComputedTag(within(row).getByText('support'), 'support');
      expectComputedTag(within(row).getByText('english'), 'english');
    });
  });

  describe('when the experiments summary has loaded', () => {
    it('links a dataset with experiments to the experiments page filtered by it', () => {
      renderList();

      expect(screen.getByRole('link', { name: '2 (100%)' }).getAttribute('href')).toBe('/experiments?dataset=ds-a');
    });

    it('offers no experiments link for a dataset without experiments', () => {
      renderList();

      expect(screen.queryByRole('link', { name: /0 \(/ })).toBeNull();
    });

    it('counts only the dataset own experiments and rounds the completion percentage', () => {
      renderList({ rows: { summary: summaryOf(mixedExperiments) } });

      expect(screen.getByRole('link', { name: '3 (67%)' }).getAttribute('href')).toBe('/experiments?dataset=ds-a');
    });
  });

  describe('when the host is still loading the experiments summary', () => {
    it('shows a loading summary on each row and keeps the dataset link', () => {
      renderList({ rows: { summary: dataset => <DatasetsList.ExperimentsSummarySkeleton dataset={dataset} /> } });

      expect(screen.getByLabelText('Loading experiment summary for Dataset A')).toBeTruthy();
      expect(screen.queryByRole('link', { name: '2 (100%)' })).toBeNull();
      expect(screen.getByRole('link', { name: /Dataset A/ }).getAttribute('href')).toBe('/datasets/ds-a');
    });
  });

  describe('when the experiments summary failed to load', () => {
    it('says the summary is unavailable on each row', () => {
      renderList({ rows: { summary: dataset => <DatasetsList.ExperimentsSummaryError dataset={dataset} /> } });

      expect(screen.getByLabelText('Experiment summary unavailable for Dataset B')).toBeTruthy();
    });
  });

  describe('when the host found no dataset matching its filters', () => {
    it('says that no dataset matches', () => {
      renderList({ shown: [], footer: <DatasetsList.NoMatch /> });

      expect(screen.getByText('No datasets match your filters')).toBeTruthy();
    });
  });

  describe('when the host loads the next page', () => {
    it('announces it under the rows', () => {
      renderList({ footer: <LoadingMore loading label="Loading more datasets" /> });

      expect(screen.getByRole('status', { name: 'Loading more datasets' })).toBeTruthy();
    });
  });

  describe('when the host has another page to load', () => {
    it('hands the end of the list to the host so it can ask for that page', () => {
      const setEndOfListElement = vi.fn<(element: HTMLDivElement | null) => void>();

      renderList({ footer: <DatasetsList.NextPage setEndOfListElement={setEndOfListElement} /> });

      expect(setEndOfListElement).toHaveBeenCalledWith(expect.any(HTMLDivElement));
    });
  });

  describe('when the host sorts the list', () => {
    it('reports the header the user sorts by', () => {
      const onSortChange = vi.fn<(direction: 'asc' | 'desc', key: 'name' | 'updatedAt') => void>();
      renderWithProviders(
        <TestLinkProvider>
          <DatasetsList datasets={datasets} sort={{ key: 'name', direction: 'asc' }} onSortChange={onSortChange}>
            <DatasetsList.Header />
          </DatasetsList>
        </TestLinkProvider>,
      );

      fireEvent.click(screen.getByRole('button', { name: 'Last Updated, not sorted, sort ascending' }));

      expect(onSortChange).toHaveBeenCalledWith('asc', 'updatedAt');
    });
  });

  describe('when rows select a dataset instead of navigating', () => {
    const selectableRows = (onSelectDataset: (dataset: DatasetRecord) => void, selectedDatasetId?: string) => ({
      summary: summaryOf(experiments),
      onSelectDataset,
      selectedDatasetId,
    });

    it('renders rows as buttons and reports the clicked dataset', () => {
      const onSelectDataset = vi.fn<(dataset: DatasetRecord) => void>();
      renderList({ rows: selectableRows(onSelectDataset) });

      expect(screen.queryAllByRole('link')).toHaveLength(0);
      fireEvent.click(screen.getByRole('button', { name: /Dataset A/ }));
      expect(onSelectDataset).toHaveBeenCalledWith(expect.objectContaining({ id: 'ds-a' }));
    });

    it('keeps the experiments summary as plain text inside the row', () => {
      renderList({ rows: selectableRows(vi.fn()) });

      expect(within(screen.getByRole('button', { name: /Dataset A/ })).getByText('2 (100%)')).toBeTruthy();
    });

    it('marks the selected dataset row as featured', () => {
      renderList({ rows: selectableRows(vi.fn(), 'ds-a') });

      expect(screen.getByRole('button', { name: /Dataset A/ }).dataset.featured).toBe('true');
      expect(screen.getByRole('button', { name: /Dataset B/ }).dataset.featured).toBeUndefined();
    });
  });
});
