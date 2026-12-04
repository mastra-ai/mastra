// @vitest-environment jsdom
import type { AggregateSpansArgs, AggregateTracesArgs } from '@mastra/client-js';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { delay, http, HttpResponse } from 'msw';
import { StrictMode } from 'react';
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';

import { server } from '../../../test/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '../../../test/render';
import { AggregateLimiterProvider } from '../aggregate-limiter';
import { AGGREGATE_PRIORITY, MAX_AGGREGATES_IN_FLIGHT } from '../request-limiter';
import type { AggregatePriority } from '../request-limiter';
import { useMetricsSpanAggregate } from '../use-metrics-span-aggregate';
import { useMetricsTraceAggregate } from '../use-metrics-trace-aggregate';
import { emptySpanAggregate, emptyTraceAggregate } from './fixtures/aggregates';

const TRACE_AGGREGATE_API = `${TEST_BASE_URL}/api/observability/traces/aggregate`;
const SPAN_AGGREGATE_API = `${TEST_BASE_URL}/api/observability/spans/aggregate`;
const timeRange = { from: '2026-10-19T12:00:00.000Z', to: '2026-10-20T12:00:00.000Z' };

type Measure = AggregateTracesArgs['measures'][number];

function Probe({ measure, priority }: { measure: Measure; priority?: AggregatePriority }) {
  const { isSuccess } = useMetricsTraceAggregate({ timeRange, measures: [measure] }, { priority });
  return isSuccess ? <span>{`${measure} loaded`}</span> : null;
}

function SpanProbe({ measure }: { measure: AggregateSpansArgs['measures'][number] }) {
  const { isSuccess } = useMetricsSpanAggregate({ timeRange, measures: [measure] });
  return isSuccess ? <span>{`span ${measure} loaded`}</span> : null;
}

const MEASURES: Measure[] = ['count', 'errorCount', 'errorRate', 'duration.p50', 'duration.p95', 'tokens.total.sum'];

afterEach(() => cleanup());

const renderLimited = (ui: ReactElement) =>
  renderWithProviders(<AggregateLimiterProvider>{ui}</AggregateLimiterProvider>);

/** Answers every aggregate after a short delay, recording the most requests open at once. */
function trackInFlight() {
  const seen = { inFlight: 0, peak: 0 };
  const track = async () => {
    seen.inFlight++;
    seen.peak = Math.max(seen.peak, seen.inFlight);
    await delay(30);
    seen.inFlight--;
  };
  server.use(
    http.post(TRACE_AGGREGATE_API, async () => {
      await track();
      return HttpResponse.json(emptyTraceAggregate);
    }),
    http.post(SPAN_AGGREGATE_API, async () => {
      await track();
      return HttpResponse.json(emptySpanAggregate);
    }),
  );
  return seen;
}

/** Holds every request until `release()`, recording each measure in the order it was sent. */
function holdTraceAggregates() {
  const sent: Request[] = [];
  const order: string[] = [];
  let release = () => {};
  const released = new Promise<void>(resolve => (release = resolve));
  server.use(
    http.post<never, { measures: string[] }>(TRACE_AGGREGATE_API, async ({ request }) => {
      sent.push(request);
      const body = await request.clone().json();
      order.push(body.measures.join(','));
      await released;
      return HttpResponse.json(emptyTraceAggregate);
    }),
  );
  return { sent, order, release: () => release() };
}

describe('aggregate request limiter', () => {
  describe('when more cards ask than the server budget allows', () => {
    it(`keeps trace and span aggregates together under ${MAX_AGGREGATES_IN_FLIGHT} in flight, and answers every card`, async () => {
      const seen = trackInFlight();

      renderLimited(
        <>
          {MEASURES.map(measure => (
            <Probe key={measure} measure={measure} />
          ))}
          <SpanProbe measure="count" />
          <SpanProbe measure="errorRate" />
        </>,
      );

      await waitFor(() => expect(screen.getAllByText(/ loaded$/)).toHaveLength(MEASURES.length + 2), {
        timeout: 2000,
      });
      expect(seen.peak).toBe(MAX_AGGREGATES_IN_FLIGHT);
    });
  });

  describe('when a page renders several providers inside one AggregateLimiterProvider', () => {
    it(`shares one cap of ${MAX_AGGREGATES_IN_FLIGHT} across all of them`, async () => {
      const seen = trackInFlight();
      const section = (measures: Measure[]) => (
        <AggregateLimiterProvider>
          {measures.map(measure => (
            <Probe key={measure} measure={measure} />
          ))}
        </AggregateLimiterProvider>
      );

      renderLimited(
        <>
          {section(MEASURES.slice(0, 3))}
          {section(MEASURES.slice(3))}
        </>,
      );

      await waitFor(() => expect(screen.getAllByText(/ loaded$/)).toHaveLength(MEASURES.length), { timeout: 2000 });
      expect(seen.peak).toBe(MAX_AGGREGATES_IN_FLIGHT);
    });
  });

  describe('when the cards unmount while their requests are open', () => {
    it('lets the sent requests finish and never sends the queued ones', async () => {
      const { sent, release } = holdTraceAggregates();

      const { unmount } = renderLimited(
        <>
          {MEASURES.map(measure => (
            <Probe key={measure} measure={measure} />
          ))}
        </>,
      );
      await waitFor(() => expect(sent).toHaveLength(MAX_AGGREGATES_IN_FLIGHT));
      unmount();
      release();

      await delay(50);
      expect(sent).toHaveLength(MAX_AGGREGATES_IN_FLIGHT);
      expect(sent.some(request => request.signal.aborted)).toBe(false);
    });
  });

  describe('when StrictMode mounts every card twice', () => {
    it('sends each request once', async () => {
      const { order, release } = holdTraceAggregates();

      renderLimited(
        <StrictMode>
          {MEASURES.map(measure => (
            <Probe key={measure} measure={measure} />
          ))}
        </StrictMode>,
      );
      release();

      await waitFor(() => expect(screen.getAllByText(/ loaded$/)).toHaveLength(MEASURES.length), { timeout: 2000 });
      expect(order.toSorted()).toEqual(MEASURES.toSorted());
    });
  });

  describe('when queued requests have different priorities', () => {
    it('sends the first-priority request before an earlier-queued last-priority one', async () => {
      const { order, release } = holdTraceAggregates();

      renderLimited(
        <>
          <Probe measure="count" />
          <Probe measure="errorCount" />
          <Probe measure="errorRate" />
          <Probe measure="duration.p50" priority={AGGREGATE_PRIORITY.last} />
          <Probe measure="duration.p95" priority={AGGREGATE_PRIORITY.first} />
        </>,
      );
      await waitFor(() => expect(order).toHaveLength(MAX_AGGREGATES_IN_FLIGHT));
      release();

      await waitFor(() => expect(order).toHaveLength(5));
      expect(order.slice(MAX_AGGREGATES_IN_FLIGHT)).toEqual(['duration.p95', 'duration.p50']);
    });
  });

  describe('when no AggregateLimiterProvider is above it', () => {
    it('says where the hook must be used', () => {
      expect(() => renderWithProviders(<Probe measure="count" />)).toThrow(
        'useAggregateLimiter must be used inside MetricsProvider or AggregateLimiterProvider',
      );
    });
  });
});
