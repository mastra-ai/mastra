// @vitest-environment jsdom
import type { MastraClient } from '@mastra/client-js';
import type { InfiniteData } from '@tanstack/react-query';
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it } from 'vitest';

import { server } from '../../../test/msw-server';
import { makeWrapper } from '../../../test/render';
import { useAllDatasets } from '../use-datasets';

type DatasetsPage = Awaited<ReturnType<MastraClient['listDatasets']>>;

const page = (ids: string[], hasMore: boolean): DatasetsPage => ({
  datasets: ids.map(id => ({
    id,
    name: `Dataset ${id}`,
    version: 1,
    createdAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-09-01T00:00:00.000Z',
  })),
  pagination: { total: 3, page: 0, perPage: 100, hasMore },
});

afterEach(() => cleanup());

describe('useAllDatasets', () => {
  describe('when the datasets span several pages', () => {
    it('loads them one after another', async () => {
      server.use(
        http.get('*/api/datasets', ({ request }) =>
          new URL(request.url).searchParams.get('page') === '0'
            ? HttpResponse.json(page(['ds-1', 'ds-2'], true))
            : HttpResponse.json(page(['ds-3'], false)),
        ),
      );

      const { wrapper } = makeWrapper();
      const { result } = renderHook(() => useAllDatasets(), { wrapper });

      await waitFor(() => expect(result.current.data?.map(dataset => dataset.id)).toEqual(['ds-1', 'ds-2', 'ds-3']));
      expect(result.current.hasNextPage).toBe(false);
    });
  });

  describe('when it is disabled and the cache holds only the first page', () => {
    it('asks for no other page', async () => {
      let requests = 0;
      server.use(
        http.get('*/api/datasets', () => {
          requests += 1;
          return HttpResponse.json(page(['ds-3'], false));
        }),
      );
      const { wrapper, queryClient } = makeWrapper();
      const firstPage: InfiniteData<DatasetsPage, number> = { pages: [page(['ds-1', 'ds-2'], true)], pageParams: [0] };
      queryClient.setQueryData(['datasets', 'all'], firstPage);

      const { result } = renderHook(() => useAllDatasets({ enabled: false }), { wrapper });
      await new Promise(resolve => setTimeout(resolve, 200));

      expect(requests).toBe(0);
      expect(result.current.data?.map(dataset => dataset.id)).toEqual(['ds-1', 'ds-2']);
    });
  });

  describe('when a later page fails', () => {
    it('keeps the datasets already loaded and stops asking for the failing page', async () => {
      let laterPageRequests = 0;
      server.use(
        http.get('*/api/datasets', ({ request }) => {
          if (new URL(request.url).searchParams.get('page') === '0') {
            return HttpResponse.json(page(['ds-1', 'ds-2'], true));
          }
          laterPageRequests += 1;
          return HttpResponse.json({ error: 'Storage offline' }, { status: 500 });
        }),
      );

      const { wrapper } = makeWrapper();
      const { result } = renderHook(() => useAllDatasets(), { wrapper });

      // The client retries a failed read itself (three times, within a second); the hook asks once.
      await waitFor(() => expect(result.current.error).not.toBeNull(), { timeout: 3000 });
      await new Promise(resolve => setTimeout(resolve, 1500));

      expect(laterPageRequests).toBe(4);
      expect(result.current.data?.map(dataset => dataset.id)).toEqual(['ds-1', 'ds-2']);
    });
  });
});
