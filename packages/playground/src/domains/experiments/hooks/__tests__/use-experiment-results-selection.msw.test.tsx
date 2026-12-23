// @vitest-environment jsdom
import type { DatasetExperimentResult, DatasetRecord } from '@mastra/client-js';
import { MastraReactProvider } from '@mastra/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useExperimentResultsSelection } from '../use-experiment-results-selection';
import { server } from '@/test/msw-server';

const BASE_URL = 'http://localhost:4111';
const DATASET_ID = 'ds-1';
const EXPERIMENT_ID = 'exp-1';

const toast = vi.hoisted(() => Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }));
vi.mock('@mastra/playground-ui/utils/toast', () => ({ toast }));

const makeWrapper = () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return ({ children }: { children: ReactNode }) => (
    <MastraReactProvider baseUrl={BASE_URL}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </MastraReactProvider>
  );
};

const makeResult = (id: string): DatasetExperimentResult => ({
  id,
  experimentId: EXPERIMENT_ID,
  itemId: `item-${id}`,
  input: {},
  output: {},
  groundTruth: null,
  scores: {},
  error: null,
  status: null,
  tags: null,
  comment: null,
  traceId: null,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
});

const dataset: DatasetRecord = {
  id: DATASET_ID,
  name: 'Support',
  version: 1,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};

const results = [makeResult('res-1'), makeResult('res-2')];

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('useExperimentResultsSelection', () => {
  describe('when flagging the selection for review partly fails', () => {
    it('says how many results it could not flag and keeps them selected', async () => {
      server.use(
        http.get(`${BASE_URL}/api/datasets/${DATASET_ID}`, () => HttpResponse.json(dataset)),
        http.patch(
          `${BASE_URL}/api/datasets/${DATASET_ID}/experiments/${EXPERIMENT_ID}/results/:resultId`,
          ({ params }) =>
            params.resultId === 'res-1'
              ? HttpResponse.json({ error: 'boom' }, { status: 500 })
              : HttpResponse.json({ ...makeResult(String(params.resultId)), status: 'needs-review' }),
        ),
      );
      const { result } = renderHook(
        () => useExperimentResultsSelection({ datasetId: DATASET_ID, experimentId: EXPERIMENT_ID, results }),
        { wrapper: makeWrapper() },
      );
      act(() => result.current.toggleSelect('res-1'));
      act(() => result.current.toggleSelect('res-2'));

      await act(async () => {
        await result.current.flagSelectedForReview();
      });

      expect(toast).toHaveBeenCalledWith('1 result flagged for review');
      expect(toast.error).toHaveBeenCalledWith('Could not flag 1 result for review');
      expect([...result.current.selectedIds]).toEqual(['res-1']);
    });
  });
});
