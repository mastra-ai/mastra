// @vitest-environment jsdom
import type { MastraClient } from '@mastra/client-js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MastraReactProvider } from '../../../mastra-react-provider';

import { server } from '../../../test/msw-server';
import { TEST_BASE_URL } from '../../../test/render';
import { useExperimentMetrics } from '../use-experiment-metrics';

const BASE_URL = TEST_BASE_URL;

type GetMetricBreakdownArgs = Parameters<MastraClient['getMetricBreakdown']>[0];
type GetMetricBreakdownResponse = Awaited<ReturnType<MastraClient['getMetricBreakdown']>>;
const EXPERIMENT_ID = 'exp-123';

const makeWrapper = () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return ({ children }: { children: ReactNode }) => (
    <MastraReactProvider baseUrl={BASE_URL}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </MastraReactProvider>
  );
};

// The target's agent runs and its scorers' LLM judge runs (rooted at the scorer).
const tokensBreakdown: GetMetricBreakdownResponse = {
  groups: [
    { dimensions: { rootEntityType: 'agent' }, value: 12400, estimatedCost: 0.0123, costUnit: 'USD' },
    { dimensions: { rootEntityType: 'scorer' }, value: 9000, estimatedCost: 0.09, costUnit: 'USD' },
  ],
};
const durationSumBreakdown: GetMetricBreakdownResponse = {
  groups: [
    { dimensions: { rootEntityType: 'agent' }, value: 1850 * 42 },
    { dimensions: { rootEntityType: 'scorer' }, value: 30000 },
  ],
};
const countBreakdown: GetMetricBreakdownResponse = {
  groups: [
    { dimensions: { rootEntityType: 'agent' }, value: 42 },
    { dimensions: { rootEntityType: 'scorer' }, value: 3 },
  ],
};
const emptyBreakdown: GetMetricBreakdownResponse = { groups: [] };

let requests: GetMetricBreakdownArgs[] = [];

const useBreakdownHandler = (respond: (body: GetMetricBreakdownArgs) => GetMetricBreakdownResponse) => {
  server.use(
    http.post(`${BASE_URL}/api/observability/metrics/breakdown`, async ({ request }) => {
      const body = (await request.json()) as GetMetricBreakdownArgs;
      requests.push(body);
      return HttpResponse.json(respond(body));
    }),
  );
};

const respondByAggregation = (body: GetMetricBreakdownArgs): GetMetricBreakdownResponse => {
  if (body.aggregation === 'count') return countBreakdown;
  return body.name.includes('mastra_agent_duration_ms') ? durationSumBreakdown : tokensBreakdown;
};

beforeEach(() => {
  requests = [];
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('useExperimentMetrics', () => {
  describe('when the observability store supports metrics', () => {
    it('when called with an experimentId, then it requests breakdowns filtered by that experimentId and no time window', async () => {
      useBreakdownHandler(respondByAggregation);

      const { result } = renderHook(
        () =>
          useExperimentMetrics({ experimentId: EXPERIMENT_ID, experimentStatus: 'completed', supportsMetrics: true }),
        { wrapper: makeWrapper() },
      );

      await waitFor(() => expect(result.current.data).toBeDefined());

      expect(requests).toHaveLength(3);
      for (const body of requests) {
        expect(body.filters).toEqual({ experimentId: EXPERIMENT_ID });
        expect(body.groupBy).toEqual(['rootEntityType']);
      }
      expect(requests.map(r => r.aggregation).sort()).toEqual(['count', 'sum', 'sum']);
    });

    it("when breakdowns resolve, then it exposes the target's metrics without its LLM judges' calls", async () => {
      useBreakdownHandler(respondByAggregation);

      const { result } = renderHook(
        () =>
          useExperimentMetrics({ experimentId: EXPERIMENT_ID, experimentStatus: 'completed', supportsMetrics: true }),
        { wrapper: makeWrapper() },
      );

      await waitFor(() => expect(result.current.data).toBeDefined());

      expect(result.current.isEnabled).toBe(true);
      expect(result.current.data).toEqual({
        totalTokens: 12400,
        estimatedCost: 0.0123,
        costUnit: 'USD',
        avgAgentDurationMs: 1850,
        agentRuns: 42,
      });
    });

    it('when the store returns null values, then metrics fields are null (not 0)', async () => {
      useBreakdownHandler(() => emptyBreakdown);

      const { result } = renderHook(
        () =>
          useExperimentMetrics({ experimentId: EXPERIMENT_ID, experimentStatus: 'completed', supportsMetrics: true }),
        { wrapper: makeWrapper() },
      );

      await waitFor(() => expect(result.current.data).toBeDefined());

      expect(result.current.data).toEqual({
        totalTokens: null,
        estimatedCost: null,
        costUnit: null,
        avgAgentDurationMs: null,
        agentRuns: null,
      });
    });

    it('when experimentStatus is running, then it refetches on an interval', async () => {
      useBreakdownHandler(respondByAggregation);

      const { result } = renderHook(
        () => useExperimentMetrics({ experimentId: EXPERIMENT_ID, experimentStatus: 'running', supportsMetrics: true }),
        { wrapper: makeWrapper() },
      );

      await waitFor(() => expect(result.current.data).toBeDefined());
      expect(requests).toHaveLength(3);

      await waitFor(() => expect(requests.length).toBeGreaterThan(3), { timeout: 4000 });
    });

    it('when experimentStatus is completed, then it does not refetch', async () => {
      useBreakdownHandler(respondByAggregation);

      const { result } = renderHook(
        () =>
          useExperimentMetrics({ experimentId: EXPERIMENT_ID, experimentStatus: 'completed', supportsMetrics: true }),
        { wrapper: makeWrapper() },
      );

      await waitFor(() => expect(result.current.data).toBeDefined());
      expect(requests).toHaveLength(3);

      await act(() => new Promise(resolve => setTimeout(resolve, 2500)));
      expect(requests).toHaveLength(3);
    });

    it('when experimentId is undefined, then no request is made and isEnabled is false', async () => {
      useBreakdownHandler(respondByAggregation);

      const { result } = renderHook(
        () => useExperimentMetrics({ experimentId: undefined, experimentStatus: 'completed', supportsMetrics: true }),
        { wrapper: makeWrapper() },
      );

      await act(() => new Promise(resolve => setTimeout(resolve, 50)));

      expect(result.current.isEnabled).toBe(false);
      expect(result.current.data).toBeUndefined();
      expect(requests).toHaveLength(0);
    });
  });

  describe('when the observability store does not support metrics', () => {
    it('makes no metric request and reports isEnabled false', async () => {
      useBreakdownHandler(respondByAggregation);

      const { result } = renderHook(
        () =>
          useExperimentMetrics({
            experimentId: EXPERIMENT_ID,
            experimentStatus: 'completed',
            supportsMetrics: false,
            queryOptions: { enabled: false },
          }),
        { wrapper: makeWrapper() },
      );

      await act(() => new Promise(resolve => setTimeout(resolve, 100)));

      expect(result.current.isEnabled).toBe(false);
      expect(result.current.data).toBeUndefined();
      expect(requests).toHaveLength(0);
    });
  });
});
