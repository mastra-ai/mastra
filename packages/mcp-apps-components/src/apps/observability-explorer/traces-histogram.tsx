import { TracesExplorer } from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import { useTracesHistogramRequest } from '@mastra/playground-ui/domains/traces/hooks/use-traces-histogram-request';
import { useTracesHistogram } from '@mastra/react/hooks/traces';
import { FEATURES } from './explorer-features';
import type { TracesQueryProps } from './traces-query-props';

/** The traces histogram: it loads its counts, so it picks its skeleton or error until they arrive. */
export function TracesHistogram({ filters, capabilities }: TracesQueryProps) {
  const { data, isLoading, isUpdating, error } = useTracesHistogram(
    useTracesHistogramRequest({ filters, capabilities, features: FEATURES }),
  );
  if (isLoading) return <TracesExplorer.HistogramSkeleton />;
  if (error) return <TracesExplorer.HistogramError />;
  // The store can't count these filters: no chart.
  if (!data) return null;
  const chart = <TracesExplorer.Histogram data={data} />;
  // A new selection is loading: the previous counts stay, dimmed.
  if (isUpdating) return <TracesExplorer.HistogramUpdating>{chart}</TracesExplorer.HistogramUpdating>;
  return chart;
}
