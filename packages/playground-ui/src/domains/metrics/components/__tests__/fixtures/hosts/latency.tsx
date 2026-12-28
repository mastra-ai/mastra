import type { EntityType } from '@mastra/core/observability';
import { useMetricsLatency } from '@mastra/react/hooks/metrics';
import type { LatencyEntity, MetricsLatencyData } from '@mastra/react/hooks/metrics';
import type { UseQueryResult } from '@tanstack/react-query';
import { useState } from 'react';
import { CardUpdating } from '../../../../components/card-updating';
import { ChartCardTotalSkeleton } from '../../../../components/chart-card';
import { ChartCardError } from '../../../../components/chart-card-error';
import { LatencyCard, LatencyCardBody, LatencyCardBodySkeleton } from '../../../../components/latency-card';
import type { LatencyCardProps } from '../../../../components/latency-card';
import type { TimeRange } from '../../../../drilldown';
import { useMetricsFilters } from '../../../../hooks/use-metrics-filters';
import { latencyTotal } from '../../../../lib/card-totals';

export type LatencyProps = {
  /** Called from the "View in Traces" button with the entity type of the open tab. */
  onViewTraces?: (entityType: EntityType) => void;
  onTimeRangeClick?: (range: TimeRange) => void;
};

/** P50, P95 and P99 durations of agent runs, workflow runs or tool calls. */
export function Latency({ onViewTraces, onTimeRangeClick }: LatencyProps) {
  const [entity, setEntity] = useState<LatencyEntity>('agents');
  const latency = useMetricsLatency(useMetricsFilters(), entity);
  return (
    <CardUpdating updating={latency.isPlaceholderData}>
      <LatencyState
        entity={entity}
        onEntityChange={setEntity}
        onViewTraces={onViewTraces}
        latency={latency}
        onTimeRangeClick={onTimeRangeClick}
      />
    </CardUpdating>
  );
}

type StateProps = Omit<LatencyCardProps, 'total' | 'children'> &
  Pick<LatencyProps, 'onTimeRangeClick'> & { latency: UseQueryResult<MetricsLatencyData> };

/** The one card in every state of the latency, so its entity menu stays open while it loads. */
function LatencyState({ latency, onTimeRangeClick, ...card }: StateProps) {
  if (latency.isPending) {
    return (
      <LatencyCard {...card} total={<ChartCardTotalSkeleton />}>
        <LatencyCardBodySkeleton />
      </LatencyCard>
    );
  }
  if (latency.isError) {
    return (
      <LatencyCard {...card}>
        <ChartCardError />
      </LatencyCard>
    );
  }
  return (
    <LatencyCard {...card} total={latencyTotal(latency.data)}>
      <LatencyCardBody latency={latency.data} onTimeRangeClick={onTimeRangeClick} />
    </LatencyCard>
  );
}
