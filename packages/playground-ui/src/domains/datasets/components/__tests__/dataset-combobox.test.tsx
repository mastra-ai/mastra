// @vitest-environment jsdom
import { useDatasets } from '@mastra/react/hooks/datasets';
import { fireEvent, screen } from '@testing-library/react';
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

vi.mock('@/ds/components/Combobox', () => ({
  Combobox: ({
    options,
    value,
    onValueChange,
    placeholder,
    disabled,
    'aria-label': ariaLabel,
  }: {
    options: Array<{ label: string; value: string }>;
    value?: string;
    onValueChange?: (value: string) => void;
    placeholder?: string;
    disabled?: boolean;
    'aria-label'?: string;
  }) => (
    <select
      aria-label={ariaLabel}
      value={value}
      disabled={disabled}
      onChange={event => onValueChange?.(event.target.value)}
    >
      <option value="">{placeholder}</option>
      {options.map(option => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  ),
}));

const alpha = buildDataset({ id: 'ds-alpha', name: 'Alpha' });
const beta = buildDataset({ id: 'ds-beta', name: 'Beta' });

/** The switcher as a host renders it: the host lists the datasets and picks the part for each state. */
function StudioDatasetSwitcher() {
  const { data, isLoading, error } = useDatasets();
  if (isLoading) return <DatasetComboboxSkeleton aria-label="Switch dataset" />;
  if (error || !data) return <DatasetComboboxError aria-label="Switch dataset" />;
  return <DatasetCombobox datasets={data.datasets} value="ds-alpha" aria-label="Switch dataset" />;
}

describe('DatasetCombobox', () => {
  describe('when the host has the datasets', () => {
    it('offers them without sending a request of its own', () => {
      const requests = recordRequests();

      renderWithProviders(
        <TestLinkProvider>
          <DatasetCombobox datasets={[alpha, beta]} value="ds-alpha" aria-label="Switch dataset" />
        </TestLinkProvider>,
      );

      expect(screen.getByRole('option', { name: 'Beta' })).toBeTruthy();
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

      await screen.findByRole('option', { name: 'Beta' });
      fireEvent.change(screen.getByRole('combobox', { name: 'Switch dataset' }), { target: { value: 'ds-beta' } });

      expect(navigate).toHaveBeenCalledWith('/datasets/ds-beta');
    });
  });

  describe('when a dataset is picked with a change handler', () => {
    it('reports it instead of navigating', () => {
      const navigate = vi.fn<(path: string) => void>();
      const onValueChange = vi.fn<(datasetId: string) => void>();
      renderWithProviders(
        <TestLinkProvider navigate={navigate}>
          <DatasetCombobox datasets={[alpha, beta]} onValueChange={onValueChange} aria-label="Dataset" />
        </TestLinkProvider>,
      );

      fireEvent.change(screen.getByRole('combobox', { name: 'Dataset' }), { target: { value: 'ds-beta' } });

      expect(onValueChange).toHaveBeenCalledWith('ds-beta');
      expect(navigate).not.toHaveBeenCalled();
    });
  });

  describe('when the host is still loading the datasets', () => {
    it('shows a disabled picker that says so', () => {
      renderWithProviders(<DatasetComboboxSkeleton aria-label="Switch dataset" />);

      expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Switch dataset' }).disabled).toBe(true);
      expect(screen.getByRole('option', { name: 'Loading datasets...' })).toBeTruthy();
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

      expect(await screen.findByRole('option', { name: 'Datasets unavailable' })).toBeTruthy();
      expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Switch dataset' }).disabled).toBe(true);
    });
  });
});
