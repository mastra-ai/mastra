import { SpansExplorer } from '@mastra/playground-ui/domains/spans/components/spans-explorer';
import { useSpansHistogramRequest } from '@mastra/playground-ui/domains/spans/hooks/use-spans-histogram-request';
import type { UseSpansHistogramRequestArgs } from '@mastra/playground-ui/domains/spans/hooks/use-spans-histogram-request';
import { useSpansHistogram } from '@mastra/react/hooks/traces';

/** The spans histogram with the store's counts: its skeleton while they load, its error when they failed. */
export function SpansHistogram({ timeRange, where }: UseSpansHistogramRequestArgs) {
  const { data, isLoading, isUpdating, error } = useSpansHistogram(useSpansHistogramRequest({ timeRange, where }));
  if (isLoading) return <SpansExplorer.HistogramSkeleton />;
  if (error) return <SpansExplorer.HistogramError />;
  // The store can't count this window: no chart.
  if (!data) return null;
  const chart = <SpansExplorer.Histogram data={data} />;
  // A new selection is loading: the previous counts stay, dimmed.
  if (isUpdating) return <SpansExplorer.HistogramUpdating>{chart}</SpansExplorer.HistogramUpdating>;
  return chart;
}
