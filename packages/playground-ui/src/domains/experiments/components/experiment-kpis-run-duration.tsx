import type { DatasetExperiment } from '@mastra/client-js';
import { KpiCard, KpiCardSkeleton } from '@/domains/metrics/components';
import { IconStopwatch } from '@/ds/icons/central/IconStopwatch';
import { formatDate } from '@/utils/date-format';
import { formatDuration } from '@/utils/duration';

export interface ExperimentKpisRunDurationProps {
  experiment: Pick<DatasetExperiment, 'startedAt' | 'completedAt' | 'createdAt'>;
  /** The average time an item took, when the host has the run's metrics. */
  avgItemDurationMs?: number;
}

/** How long the run took, with the average per item when known (else when it started). */
export function ExperimentKpisRunDuration({ experiment, avgItemDurationMs }: ExperimentKpisRunDurationProps) {
  const startedAt = experiment.startedAt ?? experiment.createdAt;
  const durationMs =
    experiment.startedAt && experiment.completedAt
      ? new Date(experiment.completedAt).getTime() - new Date(experiment.startedAt).getTime()
      : undefined;
  const formattedAvg = avgItemDurationMs === undefined ? undefined : formatDuration(Math.round(avgItemDurationMs));
  const startedDetail = startedAt ? `started ${formatDate(new Date(startedAt), 'date-time')}` : 'not started';

  return (
    <KpiCard
      label="Run duration"
      icon={IconStopwatch}
      value={durationMs === undefined ? '—' : (formatDuration(durationMs) ?? '—')}
      detail={formattedAvg ? `${formattedAvg} avg per item` : startedDetail}
    />
  );
}

/** The card while the host loads the experiment. */
export const ExperimentKpisRunDurationSkeleton = () => <KpiCardSkeleton label="Run duration" icon={IconStopwatch} />;
