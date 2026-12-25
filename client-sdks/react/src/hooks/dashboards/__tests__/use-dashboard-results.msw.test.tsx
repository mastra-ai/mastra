// @vitest-environment jsdom
import type { AggregateAnnotationsResponse, MastraClient } from '@mastra/client-js';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { server } from '../../../test/msw-server';
import { makeWrapper, TEST_BASE_URL } from '../../../test/render';
import { AggregateLimiterProvider } from '../../metrics/aggregate-limiter';
import type { DashboardRequest } from '../dashboard-requests';
import { useDashboardResults } from '../use-dashboard-requests';

type GetMetricAggregateResponse = Awaited<ReturnType<MastraClient['getMetricAggregate']>>;

const METRIC_AGGREGATE_API = `${TEST_BASE_URL}/api/observability/metrics/aggregate`;
const day = { start: new Date('2026-10-27T12:00:00Z'), end: new Date('2026-10-28T12:00:00Z') };
const runs: GetMetricAggregateResponse = { value: 42 };

const aggregateOf = (name: string): DashboardRequest => ({
  method: 'getMetricAggregate',
  args: { name: [name], aggregation: 'sum', filters: { timestamp: day } },
});

/** Answers each metric aggregate by its metric name: "fail" fails, any other name answers `runs`. */
function serveMetricAggregates() {
  const sent = vi.fn<(name: string) => void>();
  server.use(
    http.post<never, { name: string[] }>(METRIC_AGGREGATE_API, async ({ request }) => {
      const [name = ''] = (await request.json()).name;
      sent(name);
      if (name === 'fail') return HttpResponse.json({ error: 'Aggregation failed' }, { status: 500 });
      return HttpResponse.json(runs);
    }),
  );
  return sent;
}

function renderResults(requests: (DashboardRequest | undefined)[]) {
  const { wrapper: Providers } = makeWrapper();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <Providers>
      <AggregateLimiterProvider>{children}</AggregateLimiterProvider>
    </Providers>
  );
  return renderHook(() => ({ first: useDashboardResults(requests), second: useDashboardResults(requests) }), {
    wrapper,
  });
}

afterEach(() => cleanup());

describe('useDashboardResults', () => {
  describe('when two widgets send the same request', () => {
    it('sends it once and hands both the answer, tagged with its method', async () => {
      const sent = serveMetricAggregates();
      const { result } = renderResults([aggregateOf('mastra_agent_runs')]);

      expect(result.current.first.results[0]).toMatchObject({ isLoading: true, isRefetching: false, isError: false });
      await waitFor(() => expect(result.current.first.results[0]?.isLoading).toBe(false));
      expect(result.current.first.results[0]?.data).toEqual({ method: 'getMetricAggregate', data: runs });
      expect(result.current.second.results[0]?.data).toEqual({ method: 'getMetricAggregate', data: runs });
      expect(sent).toHaveBeenCalledOnce();
    });
  });

  describe('when a request is left out of a view', () => {
    it('keeps its slot empty, so the results line up with the requests', async () => {
      serveMetricAggregates();
      const { result } = renderResults([undefined, aggregateOf('mastra_agent_runs')]);

      await waitFor(() => expect(result.current.first.results[1]?.isLoading).toBe(false));
      expect(result.current.first.results[0]).toBeUndefined();
      expect(result.current.first.results[1]?.data?.method).toBe('getMetricAggregate');
    });
  });

  describe("when a request's filters contradict the page's", () => {
    it('answers empty without a call', async () => {
      const sent = serveMetricAggregates();
      const { result } = renderResults([{ ...aggregateOf('mastra_agent_runs'), unsatisfiable: true }]);

      await waitFor(() => expect(result.current.first.results[0]?.isLoading).toBe(false));
      expect(result.current.first.results[0]?.data).toEqual({ method: 'getMetricAggregate', data: { value: null } });
      expect(sent).not.toHaveBeenCalled();
    });
  });

  describe('when a widget reads annotations', () => {
    it('posts the aggregate through the page limiter and tags the answer', async () => {
      const answer: AggregateAnnotationsResponse = {
        rows: [{ dimensions: { key: 'quality' }, measures: { count: 7 } }],
        truncated: false,
      };
      const bodies: unknown[] = [];
      server.use(
        http.post(`${TEST_BASE_URL}/api/observability/annotations/aggregate`, async ({ request }) => {
          bodies.push(await request.json());
          return HttpResponse.json(answer);
        }),
      );
      const args = {
        timeRange: { from: day.start.toISOString(), to: day.end.toISOString() },
        groupBy: ['key' as const],
        measures: ['count' as const],
      };
      const { result } = renderResults([{ method: 'aggregateAnnotations', args }]);

      await waitFor(() => expect(result.current.first.results[0]?.isLoading).toBe(false));
      expect(result.current.first.results[0]?.data).toEqual({ method: 'aggregateAnnotations', data: answer });
      expect(bodies).toEqual([args]);
    });
  });

  describe('when a request fails', () => {
    it('reports the error, and retry sends only the failed request again', async () => {
      const sent = serveMetricAggregates();
      const { result } = renderResults([aggregateOf('fail'), aggregateOf('mastra_agent_runs')]);

      await waitFor(() => expect(result.current.first.results[0]?.isError).toBe(true));
      await waitFor(() => expect(result.current.first.results[1]?.isLoading).toBe(false));
      expect(result.current.first.results[0]?.error).toBeInstanceOf(Error);
      expect(sent.mock.calls.map(([name]) => name).toSorted()).toEqual(['fail', 'mastra_agent_runs']);

      sent.mockClear();
      act(() => result.current.first.retry());

      await waitFor(() => expect(sent).toHaveBeenCalledOnce());
      expect(sent).toHaveBeenCalledWith('fail');
    });
  });
});
