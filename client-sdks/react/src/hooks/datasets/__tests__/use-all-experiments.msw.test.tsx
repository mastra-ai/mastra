// @vitest-environment jsdom
import type { MastraClient } from '@mastra/client-js';
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it } from 'vitest';

import { server } from '../../../test/msw-server';
import { makeWrapper } from '../../../test/render';
import { useAllExperiments } from '../use-experiments';

type ExperimentsPage = Awaited<ReturnType<MastraClient['listExperiments']>>;

const NOW = '2026-09-01T00:00:00.000Z';

const page = (ids: string[], hasMore: boolean): ExperimentsPage => ({
  experiments: ids.map(id => ({
    id,
    datasetId: 'ds-1',
    datasetVersion: 1,
    targetType: 'agent',
    targetId: 'agent-1',
    status: 'completed',
    totalItems: 1,
    succeededCount: 1,
    failedCount: 0,
    skippedCount: 0,
    startedAt: NOW,
    completedAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
  })),
  pagination: { total: 3, page: 0, perPage: 100, hasMore },
});

afterEach(() => cleanup());

describe('useAllExperiments', () => {
  describe('when the experiments span several pages', () => {
    it('loads them one after another', async () => {
      server.use(
        http.get('*/api/experiments', ({ request }) =>
          new URL(request.url).searchParams.get('page') === '0'
            ? HttpResponse.json(page(['exp-1', 'exp-2'], true))
            : HttpResponse.json(page(['exp-3'], false)),
        ),
      );

      const { wrapper } = makeWrapper();
      const { result } = renderHook(() => useAllExperiments(), { wrapper });

      await waitFor(() =>
        expect(result.current.data?.map(experiment => experiment.id)).toEqual(['exp-1', 'exp-2', 'exp-3']),
      );
      expect(result.current.hasNextPage).toBe(false);
    });
  });

  describe('when a later page fails', () => {
    it('keeps the experiments already loaded and stops asking for the failing page', async () => {
      let laterPageRequests = 0;
      server.use(
        http.get('*/api/experiments', ({ request }) => {
          if (new URL(request.url).searchParams.get('page') === '0') {
            return HttpResponse.json(page(['exp-1', 'exp-2'], true));
          }
          laterPageRequests += 1;
          return HttpResponse.json({ error: 'Storage offline' }, { status: 500 });
        }),
      );

      const { wrapper } = makeWrapper();
      const { result } = renderHook(() => useAllExperiments(), { wrapper });

      // The client retries a failed read itself (three times, within a second); the hook asks once.
      await waitFor(() => expect(result.current.error).not.toBeNull(), { timeout: 3000 });
      await new Promise(resolve => setTimeout(resolve, 1500));

      expect(laterPageRequests).toBe(4);
      expect(result.current.data?.map(experiment => experiment.id)).toEqual(['exp-1', 'exp-2']);
    });
  });
});
