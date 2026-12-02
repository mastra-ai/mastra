import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import { TracesExplorer } from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import type { TracesFilters } from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import { useTracesHistogramQuery } from '@mastra/playground-ui/domains/traces/hooks/use-traces-histogram-query';
import { memo } from 'react';
import { STUDIO_TRACES_FEATURES } from './features';

type TracesChartProps = { filters: TracesFilters; capabilities: GetObservabilityCapabilitiesResponse };

/** The traces histogram, with Studio's counts; its skeleton while they load, its error when they failed. */
export const TracesChart = memo(function TracesChart({ filters, capabilities }: TracesChartProps) {
  const histogram = useTracesHistogramQuery({ filters, capabilities, features: STUDIO_TRACES_FEATURES });
  // No histogram for these filters (e.g. the store cannot count them).
  if (!histogram) return null;
  if (histogram.error) return <TracesExplorer.HistogramError />;
  if (!histogram.data) return <TracesExplorer.HistogramSkeleton />;
  return <TracesExplorer.Histogram data={histogram.data} />;
});
