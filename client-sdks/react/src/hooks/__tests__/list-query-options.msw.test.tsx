// @vitest-environment jsdom
import { MastraClient } from '@mastra/client-js';
import { cleanup, renderHook } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it } from 'vitest';

import { server } from '../../test/msw-server';
import { makeWrapper, TEST_BASE_URL } from '../../test/render';
import { infiniteDatasetsQueryOptions, useInfiniteDatasets } from '../datasets/use-datasets';
import { allExperimentsQueryOptions, useAllExperiments } from '../datasets/use-experiments';
import { storedPromptBlocksQueryOptions, useStoredPromptBlocks } from '../prompt-blocks/use-stored-prompt-blocks';

const client = new MastraClient({ baseUrl: TEST_BASE_URL });

/** A cache whose reads stay fresh, as in an app that loads a page's data ahead of it. */
function setup(path: string, body: Record<string, unknown>) {
  const requests: string[] = [];
  server.use(
    http.get(`*/api${path}`, ({ request }) => {
      requests.push(new URL(request.url).search);
      return HttpResponse.json(body);
    }),
  );
  const { wrapper, queryClient } = makeWrapper();
  queryClient.setDefaultOptions({ queries: { retry: false, staleTime: Infinity } });
  return { wrapper, queryClient, requests };
}

const lastPage = { total: 1, page: 0, perPage: 20, hasMore: false };

afterEach(() => cleanup());

describe('useStoredPromptBlocks', () => {
  describe('when the list was loaded ahead of the page', () => {
    it('gives the blocks without a second read', async () => {
      const { wrapper, queryClient, requests } = setup('/stored/prompt-blocks', {
        ...lastPage,
        promptBlocks: [{ id: 'block-1', name: 'Tone' }],
      });

      await queryClient.prefetchQuery(storedPromptBlocksQueryOptions(client, { page: 0, perPage: 10 }));
      const { result } = renderHook(() => useStoredPromptBlocks({ page: 0, perPage: 10 }), { wrapper });

      expect(result.current.data?.promptBlocks.map(block => block.id)).toEqual(['block-1']);
      expect(result.current.isFetching).toBe(false);
      expect(requests).toEqual(['?page=0&perPage=10']);
    });
  });
});

describe('useInfiniteDatasets', () => {
  describe('when the list was loaded ahead of the page', () => {
    it('gives its first page without a second read', async () => {
      const { wrapper, queryClient, requests } = setup('/datasets', {
        datasets: [{ id: 'dataset-1', name: 'Tickets' }],
        pagination: lastPage,
      });

      await queryClient.prefetchInfiniteQuery(infiniteDatasetsQueryOptions(client));
      // The filters a list page starts with, before anything is picked.
      const filter = { targetType: '', targetId: '' } as const;
      const { result } = renderHook(() => useInfiniteDatasets({ filter }), { wrapper });

      expect(result.current.data?.map(dataset => dataset.id)).toEqual(['dataset-1']);
      expect(result.current.isFetching).toBe(false);
      expect(requests).toEqual(['?page=0&perPage=20']);
    });
  });
});

describe('useAllExperiments', () => {
  describe('when the list was loaded ahead of the page', () => {
    it('gives its first page without a second read', async () => {
      const { wrapper, queryClient, requests } = setup('/experiments', {
        experiments: [{ id: 'experiment-1', datasetId: 'dataset-1' }],
        pagination: lastPage,
      });

      await queryClient.prefetchInfiniteQuery(allExperimentsQueryOptions(client));
      const { result } = renderHook(() => useAllExperiments(), { wrapper });

      expect(result.current.data?.map(experiment => experiment.id)).toEqual(['experiment-1']);
      expect(result.current.isFetching).toBe(false);
      expect(requests).toEqual(['?page=0&perPage=100']);
    });
  });
});
