import type { DatasetExperiment } from '@mastra/client-js';
import { KpiCard } from '@/ds/components/KpiCard';
import { IconStopwatch } from '@/ds/icons/central/IconStopwatch';
import { formatDuration } from '@/utils/duration';

export interface ExperimentKpisRunDurationProps {
  experiment: Pick<DatasetExperiment, 'startedAt' | 'completedAt' | 'createdAt'>;
}

/** How long the run took. */
export function ExperimentKpisRunDuration({ experiment }: ExperimentKpisRunDurationProps) {
  const durationMs =
    experiment.startedAt && experiment.completedAt
      ? new Date(experiment.completedAt).getTime() - new Date(experiment.startedAt).getTime()
      : undefined;

  return (
    <KpiCard
      label="Run duration"
      icon={<IconStopwatch />}
      value={durationMs === undefined ? '—' : (formatDuration(durationMs) ?? '—')}
    />
  );
}
