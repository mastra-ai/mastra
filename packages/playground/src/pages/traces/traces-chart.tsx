import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import { TracesExplorer } from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import type { TracesFilters } from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import { useTracesHistogramRequest } from '@mastra/playground-ui/domains/traces/hooks/use-traces-histogram-request';
import { useTracesHistogram } from '@mastra/react/hooks/traces';
import { memo } from 'react';
import { STUDIO_TRACES_FEATURES } from './features';

type TracesChartProps = { filters: TracesFilters; capabilities: GetObservabilityCapabilitiesResponse };

/** The traces histogram, with Studio's counts: its skeleton while they load, its error when they failed. */
export const TracesChart = memo(function TracesChart({ filters, capabilities }: TracesChartProps) {
  const { data, isLoading, isUpdating, error } = useTracesHistogram(
    useTracesHistogramRequest({ filters, capabilities, features: STUDIO_TRACES_FEATURES }),
  );
  if (isLoading) return <TracesExplorer.HistogramSkeleton />;
  if (error) return <TracesExplorer.HistogramError />;
  // The store can't count these filters: no chart.
  if (!data) return null;
  const chart = <TracesExplorer.Histogram data={data} />;
  // A new selection is loading: the previous counts stay, dimmed.
  if (isUpdating) return <TracesExplorer.HistogramUpdating>{chart}</TracesExplorer.HistogramUpdating>;
  return chart;
});
