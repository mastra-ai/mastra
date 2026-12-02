import { TracesExplorer } from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import { useTracesHistogramQuery } from '@mastra/playground-ui/domains/traces/hooks/use-traces-histogram-query';
import { FEATURES } from './explorer-features';
import type { TracesQueryProps } from './traces-query-props';

/** The traces histogram: it loads its counts, so it picks its skeleton or error until they arrive. */
export function TracesHistogram({ filters, capabilities }: TracesQueryProps) {
  const { data, isLoading, error } = useTracesHistogramQuery({ filters, capabilities, features: FEATURES });
  if (isLoading) return <TracesExplorer.HistogramSkeleton />;
  if (error) return <TracesExplorer.HistogramError />;
  // The store can't count these filters: no chart.
  if (!data) return null;
  return <TracesExplorer.Histogram data={data} />;
}
