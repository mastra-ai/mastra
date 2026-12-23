// @vitest-environment jsdom
import { useAllDatasetVersions } from '@mastra/react/hooks/datasets';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import type { ComponentProps } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { DatasetVersions } from '../dataset-versions';
import { DatasetVersionsSkeleton } from '../dataset-versions-skeleton';
import { datasetVersionsResponse } from './fixtures/dataset-versions';
import { server } from '@/test/msw-server';
import { recordRequests } from '@/test/record-requests';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

type Props = Omit<ComponentProps<typeof DatasetVersions>, 'versions'>;

/** The picker as a host renders it: the host loads the versions, then hands them over. */
function StudioDatasetVersions(props: Props) {
  const { data, isPending } = useAllDatasetVersions({ datasetId: 'dataset-1' });
  if (isPending) return <DatasetVersionsSkeleton aria-label="Version" />;
  if (!data) return null;
  return <DatasetVersions {...props} versions={data} aria-label="Version" />;
}

const renderVersions = (props: Partial<Props> = {}) => {
  const onValueChange = vi.fn<Props['onValueChange']>();
  renderWithProviders(<StudioDatasetVersions onValueChange={onValueChange} currentVersion={12} {...props} />);
  return { onValueChange };
};

const picker = () => screen.getByRole<HTMLButtonElement>('combobox', { name: 'Version' });

/** Opens the picker once the host has the versions, and lists them. */
const openPicker = async () => {
  const user = userEvent.setup();
  await waitFor(() => expect(picker().disabled).toBe(false));
  await user.click(picker());
  return user;
};

describe('DatasetVersions', () => {
  describe('when the host has the versions', () => {
    it('sends no request of its own', async () => {
      const requests = recordRequests();
      renderWithProviders(
        <DatasetVersions
          versions={[{ version: 3, isCurrent: true }]}
          onValueChange={vi.fn()}
          currentVersion={3}
          aria-label="Version"
        />,
      );

      await openPicker();

      expect(await screen.findByRole('option', { name: 'Latest (v3)' })).toBeTruthy();
      expect(requests).toEqual([]);
    });
  });

  describe('when the versions load', () => {
    it('labels the current version as Latest and selects an older dataset version', async () => {
      server.use(
        http.get(`${TEST_BASE_URL}/api/datasets/dataset-1/versions`, () => HttpResponse.json(datasetVersionsResponse)),
      );
      const { onValueChange } = renderVersions();

      const user = await openPicker();
      // Each option names its version, then when it was created.
      expect(await screen.findByRole('option', { name: /^Latest \(v12\)/ })).toBeTruthy();
      await user.click(screen.getByRole('option', { name: /^v11/ }));

      expect(onValueChange).toHaveBeenCalledWith(11);
    });

    it('reports the latest version as no pinned version', async () => {
      server.use(
        http.get(`${TEST_BASE_URL}/api/datasets/dataset-1/versions`, () => HttpResponse.json(datasetVersionsResponse)),
      );
      const { onValueChange } = renderVersions({ value: 11 });

      const user = await openPicker();
      await user.click(await screen.findByRole('option', { name: /^Latest \(v12\)/ }));

      await waitFor(() => expect(onValueChange).toHaveBeenCalledWith(undefined));
    });
  });

  describe('when the dataset has no version record yet', () => {
    it('offers its current version as Latest', async () => {
      renderWithProviders(
        <DatasetVersions versions={[]} onValueChange={vi.fn()} currentVersion={0} aria-label="Version" />,
      );

      await openPicker();

      expect(await screen.findByRole('option', { name: 'Latest (v0)' })).toBeTruthy();
    });
  });

  describe('when the host is still loading the versions', () => {
    it('shows a disabled picker that says so', () => {
      renderWithProviders(<DatasetVersionsSkeleton aria-label="Version" />);

      expect(picker().disabled).toBe(true);
      expect(picker().textContent).toContain('Loading versions...');
    });
  });
});
