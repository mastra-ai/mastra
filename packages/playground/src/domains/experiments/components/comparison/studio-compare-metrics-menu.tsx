import { CompareMetricsMenu } from '@mastra/playground-ui/domains/experiments';
import {
  useCompareExperiments,
  useDatasetExperimentsQueries,
  useScoresByExperimentIdsQueries,
} from '@mastra/react/hooks/datasets';
import { useMemo } from 'react';
import { useObservabilityStorageCapabilities } from '@/domains/configuration/hooks/use-observability-storage-capabilities';

interface StudioCompareMetricsMenuProps {
  datasetId: string;
  baselineId: string;
  contenderIds: string[];
}

/** The compare page's metrics picker, offering the scorers of the comparison shown. */
export function StudioCompareMetricsMenu({ datasetId, baselineId, contenderIds }: StudioCompareMetricsMenuProps) {
  const experimentIds = useMemo(() => [baselineId, ...contenderIds], [baselineId, contenderIds]);
  // Same queries as the grid, so React Query serves them from cache.
  const { data: comparison } = useCompareExperiments({ datasetId, experimentIds, baselineId });
  const { data: experimentsById } = useDatasetExperimentsQueries({ datasetId, experimentIds });
  const experimentRefs = useMemo(
    () => experimentIds.map(id => ({ id, status: experimentsById[id]?.status })),
    [experimentIds, experimentsById],
  );
  const { data: scoresById } = useScoresByExperimentIdsQueries({ experiments: experimentRefs });
  const { supportsMetrics } = useObservabilityStorageCapabilities();
  return <CompareMetricsMenu comparison={comparison} scoresById={scoresById} supportsMetrics={supportsMetrics} />;
}
