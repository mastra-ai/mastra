import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import { TracesExplorer } from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import type { TracesFilters } from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import { useTracesHistogramQuery } from '@mastra/playground-ui/domains/traces/hooks/use-traces-histogram-query';
import { memo } from 'react';
import { STUDIO_TRACES_FEATURES } from './features';

type TracesChartProps = { filters: TracesFilters; capabilities: GetObservabilityCapabilitiesResponse };

/** The traces histogram, with Studio's counts: its skeleton while they load, its error when they failed. */
export const TracesChart = memo(function TracesChart({ filters, capabilities }: TracesChartProps) {
  const { data, isLoading, error } = useTracesHistogramQuery({
    filters,
    capabilities,
    features: STUDIO_TRACES_FEATURES,
  });
  if (isLoading) return <TracesExplorer.HistogramSkeleton />;
  if (error) return <TracesExplorer.HistogramError />;
  // The store can't count these filters: no chart.
  if (!data) return null;
  return <TracesExplorer.Histogram data={data} />;
});
