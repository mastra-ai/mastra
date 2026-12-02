import { SpansExplorer } from '@mastra/playground-ui/domains/spans/components/spans-explorer';
import { useSpansHistogramQuery } from '@mastra/playground-ui/domains/spans/hooks/use-spans-histogram-query';
import type { UseSpansHistogramQueryArgs } from '@mastra/playground-ui/domains/spans/hooks/use-spans-histogram-query';

/** The spans histogram with the store's counts: its skeleton while they load, its error when they failed. */
export function SpansHistogram({ timeRange, where }: UseSpansHistogramQueryArgs) {
  const { data, isLoading, error } = useSpansHistogramQuery({ timeRange, where });
  if (isLoading) return <SpansExplorer.HistogramSkeleton />;
  if (error) return <SpansExplorer.HistogramError />;
  // The store can't count this window: no chart.
  if (!data) return null;
  return <SpansExplorer.Histogram data={data} />;
}
