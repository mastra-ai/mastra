// @vitest-environment jsdom
import { useAllDatasets } from '@mastra/react/hooks/datasets';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { DatasetCombobox } from '../dataset-combobox';
import { DatasetComboboxError } from '../dataset-combobox-error';
import { DatasetComboboxSkeleton } from '../dataset-combobox-skeleton';
import { buildDataset, buildListDatasetsResponse } from './fixtures/datasets';
import { TestLinkProvider } from '@/test/link-provider';
import { server } from '@/test/msw-server';
import { recordRequests } from '@/test/record-requests';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

const alpha = buildDataset({ id: 'ds-alpha', name: 'Alpha' });
const beta = buildDataset({ id: 'ds-beta', name: 'Beta' });

/** The switcher as a host renders it: the host lists the datasets and picks the part for each state. */
function StudioDatasetSwitcher() {
  const { data, isPending, error } = useAllDatasets();
  if (isPending) return <DatasetComboboxSkeleton aria-label="Switch dataset" />;
  if (error && !data) return <DatasetComboboxError aria-label="Switch dataset" />;
  if (!data) return null;
  return <DatasetCombobox datasets={data} value="ds-alpha" aria-label="Switch dataset" />;
}

const picker = (name: string) => screen.getByRole<HTMLButtonElement>('combobox', { name });

/** Opens the picker and picks the dataset, as a user does. */
const pick = async (pickerName: string, datasetName: string) => {
  const user = userEvent.setup();
  await user.click(picker(pickerName));
  await user.click(await screen.findByRole('option', { name: datasetName }));
};

describe('DatasetCombobox', () => {
  describe('when the host has the datasets', () => {
    it('offers them without sending a request of its own', async () => {
      const requests = recordRequests();
      renderWithProviders(
        <TestLinkProvider>
          <DatasetCombobox datasets={[alpha, beta]} value="ds-alpha" aria-label="Switch dataset" />
        </TestLinkProvider>,
      );

      await userEvent.click(picker('Switch dataset'));

      expect(await screen.findByRole('option', { name: 'Beta' })).toBeTruthy();
      expect(requests).toEqual([]);
    });
  });

  describe('when a dataset is picked without a change handler', () => {
    it('navigates to that dataset', async () => {
      server.use(
        http.get(`${TEST_BASE_URL}/api/datasets`, () => HttpResponse.json(buildListDatasetsResponse([alpha, beta]))),
      );
      const navigate = vi.fn<(path: string) => void>();
      renderWithProviders(
        <TestLinkProvider navigate={navigate}>
          <StudioDatasetSwitcher />
        </TestLinkProvider>,
      );

      await screen.findByText('Alpha');
      await pick('Switch dataset', 'Beta');

      expect(navigate).toHaveBeenCalledWith('/datasets/ds-beta');
    });
  });

  describe('when a dataset is picked with a change handler', () => {
    it('reports it instead of navigating', async () => {
      const navigate = vi.fn<(path: string) => void>();
      const onValueChange = vi.fn<(datasetId: string) => void>();
      renderWithProviders(
        <TestLinkProvider navigate={navigate}>
          <DatasetCombobox datasets={[alpha, beta]} onValueChange={onValueChange} aria-label="Dataset" />
        </TestLinkProvider>,
      );

      await pick('Dataset', 'Beta');

      expect(onValueChange).toHaveBeenCalledWith('ds-beta');
      expect(navigate).not.toHaveBeenCalled();
    });
  });

  describe('when the host is still loading the datasets', () => {
    it('shows a disabled picker that says so', () => {
      renderWithProviders(<DatasetComboboxSkeleton aria-label="Switch dataset" />);

      expect(picker('Switch dataset').disabled).toBe(true);
      expect(picker('Switch dataset').textContent).toContain('Loading datasets...');
    });
  });

  describe('when the datasets failed to load', () => {
    it('shows a disabled picker that says they are unavailable', async () => {
      server.use(http.get(`${TEST_BASE_URL}/api/datasets`, () => HttpResponse.json({}, { status: 500 })));
      renderWithProviders(
        <TestLinkProvider>
          <StudioDatasetSwitcher />
        </TestLinkProvider>,
      );

      expect(await screen.findByText('Datasets unavailable')).toBeTruthy();
      expect(picker('Switch dataset').disabled).toBe(true);
    });
  });
});
