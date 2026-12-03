// @vitest-environment jsdom
import '@/test/english-locale';
import type { MastraClient } from '@mastra/client-js';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { datasetVersionsResponse } from '../../__tests__/fixtures/dataset-versions';
import {
  DatasetCompareVersionToolbar,
  DatasetCompareVersionToolbarError,
  DatasetCompareVersionToolbarSkeleton,
} from '../dataset-compare-version-toolbar';
import { useAllDatasetVersions } from '@/domains/datasets/hooks/use-all-dataset-versions';
import { server } from '@/test/msw-server';
import { recordRequests } from '@/test/record-requests';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

type DatasetVersionsResponse = Awaited<ReturnType<MastraClient['listDatasetVersions']>>;
const versions: DatasetVersionsResponse = datasetVersionsResponse;

beforeEach(() => {
  server.use(http.get(`${TEST_BASE_URL}/api/datasets/dataset-1/versions`, () => HttpResponse.json(versions)));
});

/** The toolbar as a host renders it: the host loads the versions, then hands them over. */
function StudioToolbar({ onVersionChange }: { onVersionChange: (versionA: string, versionB: string) => void }) {
  const { data, error, refetch } = useAllDatasetVersions({ datasetId: 'dataset-1' });
  if (data) {
    return (
      <DatasetCompareVersionToolbar versions={data} versionA="12" versionB="11" onVersionChange={onVersionChange} />
    );
  }
  if (error) return <DatasetCompareVersionToolbarError onRetry={() => void refetch()} />;
  return <DatasetCompareVersionToolbarSkeleton />;
}

/** The version picker once the versions loaded (the skeleton's picker has the same name). */
async function findLoadedPicker(name: string) {
  await waitFor(() => expect(screen.getByRole('combobox', { name }).textContent).toContain('2026'));
  return screen.getByRole('combobox', { name });
}

function renderToolbar() {
  const onVersionChange = vi.fn<(versionA: string, versionB: string) => void>();
  renderWithProviders(<StudioToolbar onVersionChange={onVersionChange} />);
  return onVersionChange;
}

describe('DatasetCompareVersionToolbar', () => {
  describe('when the host has the versions', () => {
    it('sends no request of its own', () => {
      const requests = recordRequests();

      renderWithProviders(
        <DatasetCompareVersionToolbar
          versions={[
            { version: 2, isCurrent: true },
            { version: 1, isCurrent: false },
          ]}
          versionA="2"
          versionB="1"
          onVersionChange={vi.fn()}
        />,
      );

      expect(screen.getByRole('combobox', { name: 'Version A' })).toBeTruthy();
      expect(requests).toEqual([]);
    });
  });

  describe('when the versions fail to load', () => {
    it('says so and loads them again from "Try again"', async () => {
      let fail = true;
      server.use(
        http.get(`${TEST_BASE_URL}/api/datasets/dataset-1/versions`, () =>
          fail ? HttpResponse.json({ error: 'Storage offline' }, { status: 500 }) : HttpResponse.json(versions),
        ),
      );
      renderToolbar();

      const alert = await screen.findByRole('alert');
      expect(within(alert).getByText('Could not load the versions.')).toBeTruthy();

      fail = false;
      fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));

      expect((await findLoadedPicker('Version A')).textContent).toMatch(/^v12 /);
      expect(screen.queryByRole('alert')).toBeNull();
    });
  });

  describe('when a later page of versions fails to load', () => {
    it('keeps the versions already loaded and stops asking for the failing page', async () => {
      const firstPage: DatasetVersionsResponse = { ...versions, pagination: { ...versions.pagination, hasMore: true } };
      let laterPageRequests = 0;
      server.use(
        http.get(`${TEST_BASE_URL}/api/datasets/dataset-1/versions`, ({ request }) => {
          if (new URL(request.url).searchParams.get('page') === '0') return HttpResponse.json(firstPage);
          laterPageRequests += 1;
          return HttpResponse.json({ error: 'Storage offline' }, { status: 500 });
        }),
      );
      renderToolbar();

      const versionA = await findLoadedPicker('Version A');
      // The client retries a failed read itself (three times, within a second); the picker asks once.
      await waitFor(() => expect(laterPageRequests).toBe(4));
      await new Promise(resolve => setTimeout(resolve, 1500));

      expect(laterPageRequests).toBe(4);
      expect(screen.getByRole('combobox', { name: 'Version A' })).toBe(versionA);
    });
  });

  describe('when both versions are selected before either menu opens', () => {
    it('shows readable plain-text labels with the current marker on the latest version', async () => {
      renderToolbar();

      const versionA = await findLoadedPicker('Version A');
      const versionB = screen.getByRole('combobox', { name: 'Version B' });
      expect(versionA.textContent).toMatch(/^v12 .+2026.+ \(current\)$/);
      expect(versionB.textContent).toMatch(/^v11 .+2026/);
      expect(versionB.textContent).not.toContain('(current)');
      expect(screen.queryByRole('listbox')).toBeNull();
    });
  });

  describe('when a version menu opens', () => {
    it.each([
      { name: 'Version A', selected: 'v11', expected: ['11', '11'] },
      { name: 'Version B', selected: 'v12', expected: ['12', '12'] },
    ])('keeps separate menu fields and changes only $name', async ({ name, selected, expected }) => {
      const onVersionChange = renderToolbar();
      const trigger = await findLoadedPicker(name);
      fireEvent.click(trigger);

      const menu = await screen.findByRole('listbox');
      const latest = within(menu).getByRole('option', { name: /^v12/ });
      const earlier = within(menu).getByRole('option', { name: /^v11/ });
      expect(within(latest).getByText('v12')).toBeDefined();
      expect(within(latest).getByText('(current)')).toBeDefined();
      expect(within(latest).getByText(/2026/)).toBeDefined();
      expect(within(earlier).getByText('v11')).toBeDefined();
      expect(within(earlier).getByText(/2026/)).toBeDefined();

      const option = selected === 'v12' ? latest : earlier;
      fireEvent.pointerDown(option, { pointerType: 'mouse' });
      fireEvent.click(option, { detail: 1 });

      await waitFor(() => expect(onVersionChange).toHaveBeenCalledExactlyOnceWith(...expected));
    });
  });
});
