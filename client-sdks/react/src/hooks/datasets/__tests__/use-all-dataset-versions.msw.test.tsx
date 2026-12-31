// @vitest-environment jsdom
import type { MastraClient } from '@mastra/client-js';
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it } from 'vitest';

import { server } from '../../../test/msw-server';
import { makeWrapper } from '../../../test/render';
import { useAllDatasetVersions } from '../use-all-dataset-versions';

type VersionsPage = Awaited<ReturnType<MastraClient['listDatasetVersions']>>;

const page = (versions: number[], hasMore: boolean): VersionsPage => ({
  versions: versions.map(version => ({
    id: `v${version}`,
    datasetId: 'ds-1',
    version,
    createdAt: '2026-09-01T00:00:00.000Z',
  })),
  pagination: { total: 3, page: 0, perPage: 10, hasMore },
});

afterEach(() => cleanup());

describe('useAllDatasetVersions', () => {
  describe('when the dataset has several pages of versions', () => {
    it('loads them one after another, newest first, the first one current', async () => {
      server.use(
        http.get('*/api/datasets/ds-1/versions', ({ request }) =>
          new URL(request.url).searchParams.get('page') === '0'
            ? HttpResponse.json(page([3, 2], true))
            : HttpResponse.json(page([1], false)),
        ),
      );

      const { wrapper } = makeWrapper();
      const { result } = renderHook(() => useAllDatasetVersions({ datasetId: 'ds-1' }), { wrapper });

      await waitFor(() => expect(result.current.data?.map(version => version.version)).toEqual([3, 2, 1]));
      expect(result.current.data?.map(version => version.isCurrent)).toEqual([true, false, false]);
      expect(result.current.hasNextPage).toBe(false);
    });
  });

  describe('when a later page fails', () => {
    it('keeps the versions already loaded and stops asking for the failing page', async () => {
      let laterPageRequests = 0;
      server.use(
        http.get('*/api/datasets/ds-1/versions', ({ request }) => {
          if (new URL(request.url).searchParams.get('page') === '0') return HttpResponse.json(page([3, 2], true));
          laterPageRequests += 1;
          return HttpResponse.json({ error: 'Storage offline' }, { status: 500 });
        }),
      );

      const { wrapper } = makeWrapper();
      const { result } = renderHook(() => useAllDatasetVersions({ datasetId: 'ds-1' }), { wrapper });

      // The client retries a failed read itself (three times, within a second); the hook asks once.
      await waitFor(() => expect(result.current.error).not.toBeNull(), { timeout: 3000 });
      await new Promise(resolve => setTimeout(resolve, 1500));

      expect(laterPageRequests).toBe(4);
      expect(result.current.data?.map(version => version.version)).toEqual([3, 2]);
    });
  });
});
