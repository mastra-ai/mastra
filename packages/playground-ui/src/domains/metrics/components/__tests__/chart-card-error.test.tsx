// @vitest-environment jsdom
import { useMetricsTraceAggregate } from '@mastra/react/hooks/metrics';
import { fireEvent, screen } from '@testing-library/react';
import { HttpResponse } from 'msw';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { ChartCardError } from '../chart-card-error';
import {
  emptyTraceAggregateFixture,
  traceAggregateErrorFixture,
  traceAggregateRefusalFixture,
  traceAggregateRefusalReason,
  traceAggregateUnexplainedRefusalFixture,
} from './fixtures/trace-aggregate';
import { renderInMetrics, serveTraceAggregate } from './metrics-msw';
import { SessionExpired } from '@/domains/auth/components/session-expired';

const timeRange = { from: '2026-10-19T12:00:00.000Z', to: '2026-10-20T12:00:00.000Z' };

/** A card body as the trace-aggregate cards render it; `sessionExpired` is the host's way back in after a 401. */
function ProbeCard({ sessionExpired }: { sessionExpired?: ReactNode }) {
  const { isSuccess, error, refetch } = useMetricsTraceAggregate({ timeRange, measures: ['count'] });
  if (error) return <ChartCardError error={error} onRetry={() => void refetch()} sessionExpired={sessionExpired} />;
  return isSuccess ? <span>Loaded</span> : null;
}

/**
 * Fails with `status` until `recover()` is called, then succeeds. Failing by state, not by a count of
 * requests, keeps the test independent of how often the client retries a failure on its own.
 */
function failUntilRecovered(status: number) {
  let failing = true;
  serveTraceAggregate(() =>
    failing ? HttpResponse.json(traceAggregateErrorFixture, { status }) : emptyTraceAggregateFixture,
  );
  return {
    recover: () => {
      failing = false;
    },
  };
}

describe('ChartCardError', () => {
  describe('when a trace aggregate fails', () => {
    it('loads the card when Retry succeeds', async () => {
      const outage = failUntilRecovered(500);
      renderInMetrics(<ProbeCard />);

      expect(
        await screen.findByText("Couldn't load this data. Try again in a moment.", {}, { timeout: 5000 }),
      ).toBeDefined();
      outage.recover();
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

      expect(await screen.findByText('Loaded')).toBeDefined();
    });
  });

  describe('when the server refuses the query as asked', () => {
    it('says why, in its own words, instead of offering a retry that would be refused again', async () => {
      serveTraceAggregate(() => HttpResponse.json(traceAggregateRefusalFixture, { status: 422 }));
      renderInMetrics(<ProbeCard />);

      expect(await screen.findByText(traceAggregateRefusalReason, {}, { timeout: 5000 })).toBeDefined();
      expect(screen.queryByText("Couldn't load this data. Try again in a moment.")).toBeNull();
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    });

    it('keeps the generic message and Retry when the refusal gives no reason', async () => {
      serveTraceAggregate(() => HttpResponse.json(traceAggregateUnexplainedRefusalFixture, { status: 422 }));
      renderInMetrics(<ProbeCard />);

      expect(
        await screen.findByText("Couldn't load this data. Try again in a moment.", {}, { timeout: 5000 }),
      ).toBeDefined();
      expect(screen.getByRole('button', { name: 'Retry' })).toBeDefined();
    });
  });

  describe('when the session expired', () => {
    it('says so instead of offering a retry', async () => {
      failUntilRecovered(401);
      renderInMetrics(<ProbeCard sessionExpired={<SessionExpired />} />);

      expect(await screen.findByText('Session Expired', {}, { timeout: 5000 })).toBeDefined();
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    });

    it('reads as any other failure when the host has no way back in', async () => {
      failUntilRecovered(401);
      renderInMetrics(<ProbeCard />);

      expect(
        await screen.findByText("Couldn't load this data. Try again in a moment.", {}, { timeout: 5000 }),
      ).toBeDefined();
      expect(screen.queryByText('Session Expired')).toBeNull();
    });
  });

  describe('when the user may not read traces', () => {
    it('says permission was denied', async () => {
      failUntilRecovered(403);
      renderInMetrics(<ProbeCard />);

      expect(await screen.findByText('Permission Denied', {}, { timeout: 5000 })).toBeDefined();
    });
  });
});
