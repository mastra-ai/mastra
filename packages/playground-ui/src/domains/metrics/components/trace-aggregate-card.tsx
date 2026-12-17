import { ChartCard } from './chart-card';
import type { ChartCardProps } from './chart-card';
import { MetricsCard } from '@/ds/components/MetricsCard';

const FILTER_NAMES: Record<string, string> = {
  serviceName: 'service',
  requestId: 'request ID',
  experimentId: 'experiment',
};

/** A card built on `aggregateTraces()`, before it can load: its title, and where it sits. */
export type TraceAggregateCardStateProps = Pick<ChartCardProps, 'title' | 'className'>;

/**
 * A card built on `aggregateTraces()` while the host loads the server's capabilities
 * (`traceAggregateGate`). A server without the aggregate gets no card at all.
 */
export function TraceAggregateCardSkeleton(layout: TraceAggregateCardStateProps) {
  return (
    // Keeps the legend row its loaded chart will have, so the card doesn't shift when it loads.
    <ChartCard {...layout} toolbar={null}>
      <MetricsCard.Loading />
    </ChartCard>
  );
}

export type TraceAggregateCardUnsupportedFilterProps = TraceAggregateCardStateProps & {
  /** The page filters with no trace equivalent, from `traceAggregateGate`. */
  unsupportedFields: string[];
};

/** A card built on `aggregateTraces()` when a page filter has no trace equivalent: a note, rather than numbers that ignore it. */
export function TraceAggregateCardUnsupportedFilter({
  unsupportedFields,
  ...layout
}: TraceAggregateCardUnsupportedFilterProps) {
  return (
    <ChartCard {...layout} toolbar={null}>
      <MetricsCard.NoData
        message={`Not available with a ${unsupportedFields.map(f => FILTER_NAMES[f] ?? f).join(' or ')} filter.`}
      />
    </ChartCard>
  );
}
