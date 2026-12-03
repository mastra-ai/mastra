// @vitest-environment jsdom
import { useAllDatasetVersions } from '@mastra/react/hooks/datasets';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { ComponentProps } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { DatasetVersions } from '../dataset-versions';
import { DatasetVersionsSkeleton } from '../dataset-versions-skeleton';
import { datasetVersionsResponse } from './fixtures/dataset-versions';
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
  }: {
    options: Array<{ label: string; value: string }>;
    value?: string;
    onValueChange?: (value: string) => void;
    placeholder?: string;
    disabled?: boolean;
  }) => (
    <select
      aria-label="Version"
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

type Props = Omit<ComponentProps<typeof DatasetVersions>, 'versions'>;

/** The picker as a host renders it: the host loads the versions, then hands them over. */
function StudioDatasetVersions(props: Props) {
  const { data, isPending } = useAllDatasetVersions({ datasetId: 'dataset-1' });
  if (isPending) return <DatasetVersionsSkeleton />;
  if (!data) return null;
  return <DatasetVersions {...props} versions={data} />;
}

const renderVersions = (props: Partial<Props> = {}) => {
  const onValueChange = vi.fn<Props['onValueChange']>();
  renderWithProviders(<StudioDatasetVersions onValueChange={onValueChange} currentVersion={12} {...props} />);
  return { onValueChange };
};

describe('DatasetVersions', () => {
  describe('when the host has the versions', () => {
    it('sends no request of its own', () => {
      const requests = recordRequests();

      renderWithProviders(
        <DatasetVersions versions={[{ version: 3, isCurrent: true }]} onValueChange={vi.fn()} currentVersion={3} />,
      );

      expect(screen.getByRole('option', { name: 'Latest (v3)' })).toBeTruthy();
      expect(requests).toEqual([]);
    });
  });

  describe('when the versions load', () => {
    it('labels the current version as Latest and selects an older dataset version', async () => {
      server.use(
        http.get(`${TEST_BASE_URL}/api/datasets/dataset-1/versions`, () => HttpResponse.json(datasetVersionsResponse)),
      );
      const { onValueChange } = renderVersions();

      expect(await screen.findByRole('option', { name: 'Latest (v12)' })).toBeTruthy();
      fireEvent.change(screen.getByRole('combobox', { name: 'Version' }), { target: { value: '11' } });

      expect(onValueChange).toHaveBeenCalledWith(11);
    });

    it('reports the latest version as no pinned version', async () => {
      server.use(
        http.get(`${TEST_BASE_URL}/api/datasets/dataset-1/versions`, () => HttpResponse.json(datasetVersionsResponse)),
      );
      const { onValueChange } = renderVersions({ value: 11 });

      await screen.findByRole('option', { name: 'Latest (v12)' });
      fireEvent.change(screen.getByRole('combobox', { name: 'Version' }), { target: { value: '12' } });

      await waitFor(() => expect(onValueChange).toHaveBeenCalledWith(undefined));
    });
  });

  describe('when the dataset has no version record yet', () => {
    it('offers its current version as Latest', () => {
      renderWithProviders(<DatasetVersions versions={[]} onValueChange={vi.fn()} currentVersion={0} />);

      expect(screen.getByRole('option', { name: 'Latest (v0)' })).toBeTruthy();
    });
  });

  describe('when the host is still loading the versions', () => {
    it('shows a disabled picker that says so', () => {
      renderWithProviders(<DatasetVersionsSkeleton />);

      const picker = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Version' });
      expect(picker.disabled).toBe(true);
      expect(screen.getByRole('option', { name: 'Loading versions...' })).toBeTruthy();
    });
  });
});
