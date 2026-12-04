import type { EntityType } from '@mastra/core/observability';
import { CardUpdating } from '@mastra/playground-ui/domains/metrics/components/card-updating';
import { ChartCardTotalSkeleton } from '@mastra/playground-ui/domains/metrics/components/chart-card';
import { ChartCardError } from '@mastra/playground-ui/domains/metrics/components/chart-card-error';
import {
  TraceVolumeCard,
  TraceVolumeCardBody,
  TraceVolumeCardBodySkeleton,
} from '@mastra/playground-ui/domains/metrics/components/trace-volume-card';
import type {
  TraceVolumeCardProps,
  TraceVolumeEntity,
} from '@mastra/playground-ui/domains/metrics/components/trace-volume-card';
import { useMetricsFilters } from '@mastra/playground-ui/domains/metrics/hooks/use-metrics-filters';
import { traceVolumeTotal } from '@mastra/playground-ui/domains/metrics/lib/card-totals';
import { useTraceVolumeMetrics } from '@mastra/react/hooks/metrics';
import type { TraceVolumeData } from '@mastra/react/hooks/metrics';
import { keepPreviousData } from '@tanstack/react-query';
import type { UseQueryResult } from '@tanstack/react-query';
import { useState } from 'react';

export type TraceVolumeProps = {
  /** Called from the "View in Traces" button with the entity type of the open tab. */
  onViewTraces: (entityType: EntityType) => void;
  /** Called from the "View errors in logs" button with the entity type of the open tab. */
  onViewErrors?: (entityType: EntityType) => void;
  /** Called with the entity type of the open tab and the clicked row's name. */
  onEntityClick: (entityType: EntityType, name: string) => void;
};

const KEEP = { placeholderData: keepPreviousData };

/** Runs and error rate per agent, workflow or tool. */
export function TraceVolume({ onViewTraces, onViewErrors, onEntityClick }: TraceVolumeProps) {
  const [entity, setEntity] = useState<TraceVolumeEntity>('agents');
  const volume = useTraceVolumeMetrics({ ...useMetricsFilters(), queryOptions: KEEP });
  return (
    <CardUpdating updating={volume.isPlaceholderData}>
      <TraceVolumeState
        entity={entity}
        onEntityChange={setEntity}
        onViewTraces={onViewTraces}
        onViewErrors={onViewErrors}
        volume={volume}
        onEntityClick={onEntityClick}
      />
    </CardUpdating>
  );
}

type StateProps = Omit<TraceVolumeCardProps, 'total' | 'children'> &
  Pick<TraceVolumeProps, 'onEntityClick'> & { volume: UseQueryResult<TraceVolumeData> };

/** The one card in every state of the runs, so its entity menu stays open while they load. */
function TraceVolumeState({ volume, onEntityClick, ...card }: StateProps) {
  if (volume.isPending) {
    return (
      <TraceVolumeCard {...card} total={<ChartCardTotalSkeleton />}>
        <TraceVolumeCardBodySkeleton entity={card.entity} />
      </TraceVolumeCard>
    );
  }
  if (volume.isError) {
    return (
      <TraceVolumeCard {...card}>
        <ChartCardError />
      </TraceVolumeCard>
    );
  }
  return (
    <TraceVolumeCard {...card} total={traceVolumeTotal(volume.data, card.entity)}>
      <TraceVolumeCardBody volume={volume.data} entity={card.entity} onEntityClick={onEntityClick} />
    </TraceVolumeCard>
  );
}
