// @vitest-environment jsdom
import type { AggregateTracesArgs } from '@mastra/client-js';
import { useObservabilityCapabilities } from '@mastra/react/hooks/capabilities';
import { useMetricsTraceAggregate } from '@mastra/react/hooks/metrics';
import { fireEvent, screen } from '@testing-library/react';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { useMetricsFilters } from '../../hooks/use-metrics-filters';
import { traceAggregateGate } from '../../lib/aggregate-gates';
import { emptyTraceAggregateFixture, traceAggregateCapabilities } from './fixtures/trace-aggregate';
import { renderInMetrics, serveCapabilities, serveTraceAggregate } from './metrics-msw';

function WindowProbe({ name, scope }: { name: string; scope: Pick<AggregateTracesArgs, 'timeRange'> }) {
  const { isSuccess } = useMetricsTraceAggregate({ timeRange: scope.timeRange, measures: ['count'] });
  return isSuccess ? <span>{`${name} loaded`}</span> : null;
}

/** A card's host: nothing while the capabilities load, then the card once its gate is ready. */
function GatedProbe({ name }: { name: string }) {
  const capabilities = useObservabilityCapabilities();
  const gate = traceAggregateGate(capabilities.data, useMetricsFilters());
  if (capabilities.isPending) return null;
  return gate.status === 'ready' ? <WindowProbe name={name} scope={gate.scope} /> : null;
}

/** Adds its card when asked, so the test decides when it mounts. */
function AddLater({ children }: { children: ReactNode }) {
  const [shown, setShown] = useState(false);
  if (shown) return children;
  return (
    <button type="button" onClick={() => setShown(true)}>
      Add a card
    </button>
  );
}

describe('the page window', () => {
  describe('when a card mounts after another sent the same request', () => {
    it('is the same for a card that mounts later, so its identical request is not sent again', async () => {
      serveCapabilities(traceAggregateCapabilities);
      const windows: string[] = [];
      serveTraceAggregate(request => {
        windows.push(`${request.timeRange.from}|${request.timeRange.to}`);
        return emptyTraceAggregateFixture;
      });

      renderInMetrics(
        <>
          <GatedProbe name="first" />
          <AddLater>
            <GatedProbe name="second" />
          </AddLater>
        </>,
      );

      expect(await screen.findByText('first loaded')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Add a card' }));

      expect(await screen.findByText('second loaded')).toBeTruthy();
      expect(windows).toHaveLength(1);
    });
  });
});
